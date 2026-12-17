import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { ParsedResource, CloudProvider } from "../types/index.js";
import { parseHclToJson } from "./hcl-parser.js";
import { resolveVariables, substituteVariables } from "./variable-resolver.js";
import {
  aliasRegions,
  detectRegionFromProviders,
  extractResources,
  providerRegion,
} from "./resource-extractor.js";
import { noteAlias, noteConfiguration, regionEvidence, type RegionEvidence } from "./region.js";
import { logger } from "../logger.js";
import { resolveWithinBoundary } from "./path-safety.js";
import { safeJsonParse } from "./safe-json.js";
import { sanitizeForMessage } from "../util/sanitize.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const MAX_MODULE_DEPTH = 10;

// Keys that must never be copied during HCL JSON merge — they enable
// prototype-pollution when a malicious HCL source feeds the deep-merge.
const FORBIDDEN_MERGE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Collect all .tf files from a directory (non-recursive — Terraform module
 * directories are flat by convention; submodules have their own source paths).
 */
function readTfFiles(
  dirPath: string,
  warnings: string[],
  rootBoundary: string,
): Array<{ path: string; content: string }> {
  if (!existsSync(dirPath)) return [];

  let entries: string[];
  try {
    entries = readdirSync(dirPath);
  } catch (err) {
    logger.warn("Cannot list module directory; skipping", {
      dirPath: sanitizeForMessage(dirPath),
      error: sanitizeForMessage(err instanceof Error ? err.message : String(err), 512),
    });
    return [];
  }

  const files: Array<{ path: string; content: string }> = [];
  for (const entry of entries) {
    if (!entry.endsWith(".tf")) continue;
    const fullPath = join(dirPath, entry);
    try {
      const content = readFileSync(fullPath, "utf-8");
      files.push({ path: fullPath, content });
    } catch (err) {
      // Skipping an unreadable .tf file changes the cost estimate — log it
      // rather than silently under-counting the module's resources.
      warnings.push(
        `Cannot read module file "${shownPath(fullPath, rootBoundary)}". Its resources are not in the estimate.`,
      );
      logger.warn("Cannot read module file; skipping", {
        path: sanitizeForMessage(fullPath),
        error: sanitizeForMessage(err instanceof Error ? err.message : String(err), 512),
      });
    }
  }

  return files;
}

/**
 * Merge multiple HCL JSON objects into one so that variable and provider
 * blocks from separate .tf files are combined. Duplicate keys at the top level
 * are merged recursively; arrays are concatenated.
 *
 * This is the single shared implementation (also used by `parseTerraform` in
 * ./index.ts). It strips FORBIDDEN_MERGE_KEYS at every level because the
 * inputs can originate from attacker-controlled HCL, where `__proto__` /
 * `constructor` / `prototype` keys would otherwise enable prototype pollution
 * through the deep merge.
 */
export function mergeHclJsons(jsons: Record<string, unknown>[]): Record<string, unknown> {
  const merged: Record<string, unknown> = {};

  for (const json of jsons) {
    for (const [key, value] of Object.entries(json)) {
      if (FORBIDDEN_MERGE_KEYS.has(key)) continue;
      if (!(key in merged)) {
        merged[key] = JSON.parse(JSON.stringify(value)) as unknown;
        continue;
      }

      const existing = merged[key];
      if (
        value !== null &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        existing !== null &&
        typeof existing === "object" &&
        !Array.isArray(existing)
      ) {
        merged[key] = mergeObjects(
          existing as Record<string, unknown>,
          value as Record<string, unknown>,
        );
      } else if (Array.isArray(existing) && Array.isArray(value)) {
        merged[key] = [...(existing as unknown[]), ...(value as unknown[])];
      } else {
        merged[key] = JSON.parse(JSON.stringify(value));
      }
    }
  }

  return merged;
}

function mergeObjects(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, aVal] of Object.entries(a)) {
    if (FORBIDDEN_MERGE_KEYS.has(key)) continue;
    result[key] = aVal;
  }
  for (const [key, bVal] of Object.entries(b)) {
    if (FORBIDDEN_MERGE_KEYS.has(key)) continue;
    const aVal = result[key];
    if (
      aVal !== null &&
      typeof aVal === "object" &&
      !Array.isArray(aVal) &&
      bVal !== null &&
      typeof bVal === "object" &&
      !Array.isArray(bVal)
    ) {
      result[key] = mergeObjects(aVal as Record<string, unknown>, bVal as Record<string, unknown>);
    } else if (Array.isArray(aVal) && Array.isArray(bVal)) {
      result[key] = [...(aVal as unknown[]), ...(bVal as unknown[])];
    } else {
      result[key] = JSON.parse(JSON.stringify(bVal)) as unknown;
    }
  }
  return result;
}

/**
 * Extract the first string value from a HCL JSON block array for an attribute.
 * HCL JSON wraps block attributes as arrays of objects; the source attribute
 * lives inside `module.<name>[0].source`.
 */
function getSourceAttr(moduleDeclaration: unknown): string | undefined {
  if (!Array.isArray(moduleDeclaration) || moduleDeclaration.length === 0) {
    return undefined;
  }
  const block: unknown = moduleDeclaration[0];
  if (!block || typeof block !== "object") return undefined;
  const source = (block as Record<string, unknown>)["source"];
  return typeof source === "string" ? source : undefined;
}

/**
 * Extract all scalar/non-source attributes from the first block of a module
 * declaration to use as input variable overrides for the child module.
 */
function extractModuleInputs(moduleDeclaration: unknown): Record<string, unknown> {
  if (!Array.isArray(moduleDeclaration) || moduleDeclaration.length === 0) {
    return {};
  }
  const block: unknown = moduleDeclaration[0];
  if (!block || typeof block !== "object") return {};

  const inputs: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(block as Record<string, unknown>)) {
    // Skip meta-attributes that are not variable inputs
    if (
      key === "source" ||
      key === "version" ||
      key === "providers" ||
      key === "depends_on" ||
      key === "count" ||
      key === "for_each"
    ) {
      continue;
    }
    inputs[key] = value;
  }
  return inputs;
}

/** The provider configurations a module block hands to its module. */
function moduleProviders(moduleDeclaration: unknown): [CloudProvider, unknown][] {
  const block: unknown = Array.isArray(moduleDeclaration) ? moduleDeclaration[0] : undefined;
  const providers =
    block && typeof block === "object"
      ? (block as Record<string, unknown>)["providers"]
      : undefined;
  if (!providers || typeof providers !== "object") return [];
  return Object.entries(providers).map(([name, configuration]) => [
    name.startsWith("aws") ? "aws" : name.startsWith("azurerm") ? "azure" : "gcp",
    configuration,
  ]);
}

/** A path as warnings show it: from the project root, not the host's. */
function shownPath(path: string, rootBoundary: string): string {
  return sanitizeForMessage(relative(rootBoundary, path) || ".");
}

/** True when a module block's count or for_each can make it more or less than one. */
function isRepeated(moduleDeclaration: unknown): boolean {
  if (!Array.isArray(moduleDeclaration) || moduleDeclaration.length === 0) return false;
  const block: unknown = moduleDeclaration[0];
  if (!block || typeof block !== "object") return false;
  return ("count" in block && block.count !== 1) || "for_each" in block;
}

/**
 * Prefix every resource id in the list with `module.<moduleName>.` so that
 * module resources are distinguishable from root resources in the inventory.
 */
function prefixResources(resources: ParsedResource[], moduleName: string): ParsedResource[] {
  return resources.map((r) => ({
    ...r,
    id: `module.${moduleName}.${r.id}`,
  }));
}

// ---------------------------------------------------------------------------
// Core resolver
// ---------------------------------------------------------------------------

/**
 * Parse all .tf files in a directory, expand any nested module blocks found
 * within them (up to maxDepth), and return the collected ParsedResource array.
 *
 * @param dirPath      Absolute filesystem path to the module directory.
 * @param parentVars   Variables resolved in the parent scope (used to resolve
 *                     variable references passed into this module).
 * @param moduleInputs Attribute values passed from the parent module block
 *                     (act as variable overrides for the child module).
 * @param warnings     Shared warnings array written to by every level.
 * @param depth        Current recursion depth; aborted when >= MAX_MODULE_DEPTH.
 */
async function parseModuleDirectory(
  dirPath: string,
  parentVars: Record<string, unknown>,
  moduleInputs: Record<string, unknown>,
  warnings: string[],
  depth: number,
  rootBoundary: string,
  regions: RegionEvidence = regionEvidence(),
): Promise<ParsedResource[]> {
  if (depth >= MAX_MODULE_DEPTH) {
    warnings.push(
      `Module nesting depth limit (${MAX_MODULE_DEPTH}) reached at "${shownPath(dirPath, rootBoundary)}". Skipping further expansion.`,
    );
    return [];
  }

  const tfFiles = readTfFiles(dirPath, warnings, rootBoundary);
  if (tfFiles.length === 0) {
    // An empty result would read as a module that costs nothing.
    warnings.push(
      `No readable .tf files in module directory "${shownPath(dirPath, rootBoundary)}". Its resources are not in the estimate.`,
    );
    return [];
  }

  const parsedJsons: Array<{ path: string; json: Record<string, unknown> }> = [];

  for (const file of tfFiles) {
    try {
      const json = await parseHclToJson(file.content, file.path);
      parsedJsons.push({ path: file.path, json });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const safePath = shownPath(file.path, rootBoundary);
      const safeMsg = sanitizeForMessage(msg, 512);
      warnings.push(`Parse error in module file ${safePath}: ${safeMsg}`);
      logger.warn("Skipping module file due to parse error", {
        path: safePath,
        error: safeMsg,
      });
    }
  }

  if (parsedJsons.length === 0) return [];

  const combined = mergeHclJsons(parsedJsons.map((p) => p.json));

  // Resolve variables: child defaults first, then parent inputs override them.
  const childDefaults = resolveVariables(combined);
  const variables: Record<string, unknown> = {
    ...childDefaults,
    ...moduleInputs,
  };

  const providers: CloudProvider[] = ["aws", "azure", "gcp"];
  const defaultRegions: Partial<Record<CloudProvider, string>> = {};
  for (const p of providers) {
    defaultRegions[p] = detectRegionFromProviders(combined, p, variables);
  }

  const allResources: ParsedResource[] = [];
  // The module's own provider blocks join those handed to it by its caller.
  const evidence: RegionEvidence = {
    ...regions,
    aliases: new Map([...regions.aliases, ...aliasRegions(combined, variables)]),
  };

  for (const { path, json } of parsedJsons) {
    try {
      const resources = extractResources(json, variables, path, defaultRegions, warnings, evidence);
      allResources.push(...resources);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const safePath = shownPath(path, rootBoundary);
      const safeMsg = sanitizeForMessage(msg, 512);
      warnings.push(`Extraction error in module file ${safePath}: ${safeMsg}`);
      logger.warn("Resource extraction failed in module", { path: safePath, error: safeMsg });
    }
  }

  // Recursively expand any nested module blocks found in this module directory.
  const nestedResources = await resolveModules(
    combined,
    dirPath,
    variables,
    warnings,
    depth + 1,
    rootBoundary,
    evidence,
  );
  allResources.push(...nestedResources);

  for (const p of providers)
    if (allResources.some((resource) => resource.provider === p))
      noteConfiguration(p, providerRegion(combined, p, variables), evidence);

  return allResources;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Walk the `module` blocks in the provided HCL JSON and attempt to resolve
 * each one's resources.
 *
 * - **Local modules** (source starts with `./` or `../`): resolved relative
 *   to `basePath` by reading and parsing all .tf files in that directory.
 * - **Registry modules** (source like `terraform-aws-modules/vpc/aws`):
 *   looked up under `<basePath>/.terraform/modules/<moduleName>/`. Requires
 *   `terraform init` to have been run. A warning is emitted and the module is
 *   skipped when the directory does not exist.
 * - **Git modules** (source starts with `git::` or contains `github.com`):
 *   not supported; a warning is emitted and the module is skipped.
 *
 * Resources returned from child modules have their IDs prefixed with
 * `module.<name>.` (nested modules accumulate multiple prefixes).
 *
 * @param hclJson    Parsed HCL JSON that may contain a top-level `module` block.
 * @param basePath   Absolute path to the directory containing the root .tf files.
 * @param variables  Already-resolved variables from the current scope.
 * @param warnings   Mutable array to which diagnostic messages are appended.
 * @param depth      Internal recursion counter; callers should omit this.
 */
export async function resolveModules(
  hclJson: Record<string, unknown>,
  basePath: string,
  variables: Record<string, unknown>,
  warnings: string[],
  depth = 0,
  rootBoundary?: string,
  regions: RegionEvidence = regionEvidence(),
): Promise<ParsedResource[]> {
  const moduleBlock = hclJson["module"];
  if (!moduleBlock || typeof moduleBlock !== "object" || Array.isArray(moduleBlock)) {
    return [];
  }

  // The root boundary constrains every resolved module path. At the top level
  // it defaults to the process working directory — the project root where the
  // MCP server was launched — which lets sibling-directory modules
  // (`source = "../shared"`) work within the project while rejecting any
  // source that escapes to the wider host filesystem. Child recursion reuses
  // the top-level boundary so deeply nested modules cannot escape via
  // cumulative "../" segments.
  const boundary = resolve(rootBoundary ?? process.cwd());

  const allResources: ParsedResource[] = [];

  for (const [moduleName, moduleDeclaration] of Object.entries(
    moduleBlock as Record<string, unknown>,
  )) {
    const safeModuleName = sanitizeForMessage(moduleName, 128);
    const source = getSourceAttr(moduleDeclaration);
    if (!source) {
      warnings.push(`Module "${safeModuleName}" has no source attribute and will be skipped.`);
      continue;
    }
    const safeSource = sanitizeForMessage(source, 256);

    // ------------------------------------------------------------------
    // Classify the source
    // ------------------------------------------------------------------

    const isLocal = source.startsWith("./") || source.startsWith("../");
    const isGit =
      source.startsWith("git::") ||
      source.includes("github.com") ||
      source.includes("bitbucket.org") ||
      source.startsWith("hg::");

    if (isGit) {
      warnings.push(
        `Module "${safeModuleName}" uses a git source ("${safeSource}") which is not supported. Skipping.`,
      );
      logger.debug("Skipping git module", { moduleName: safeModuleName, source: safeSource });
      continue;
    }

    // Extract module inputs and substitute parent-scope variables so that
    // expressions like `instance_type = var.child_instance_type` are resolved
    // before being passed as overrides into the child module.
    for (const [provider, configuration] of moduleProviders(moduleDeclaration))
      noteAlias(provider, configuration, regions);
    if (isRepeated(moduleDeclaration))
      warnings.push(
        `Module "${safeModuleName}" uses count or for_each, which is not applied. Its resources are counted once.`,
      );

    const rawInputs = extractModuleInputs(moduleDeclaration);
    const moduleInputs = substituteVariables(rawInputs, variables) as Record<string, unknown>;

    let moduleDir: string | null;

    if (isLocal) {
      // Local path: resolve relative to basePath but confine to the root
      // boundary. A malicious HCL source like "../../../etc" is rejected.
      moduleDir = resolveWithinBoundary(source, basePath, boundary);
      if (!moduleDir) {
        warnings.push(
          `Module "${safeModuleName}" source "${safeSource}" resolves outside the allowed root and was rejected.`,
        );
        logger.warn("Rejected local module path escaping boundary", {
          moduleName: safeModuleName,
          source: safeSource,
        });
        continue;
      }
    } else {
      // Registry module: look for the pre-downloaded copy under .terraform/modules/
      // Terraform populates this after `terraform init`. Every candidate path
      // must stay within the Terraform modules directory for this project.
      const terraformModulesDir = resolve(basePath, ".terraform", "modules");
      const candidateDirect = resolveWithinBoundary(
        moduleName,
        terraformModulesDir,
        terraformModulesDir,
      );
      if (candidateDirect && existsSync(candidateDirect)) {
        moduleDir = candidateDirect;
      } else {
        // Terraform sometimes nests registry modules further. Check modules.json
        // for the exact path mapping if it exists.
        const modulesJsonPath = join(terraformModulesDir, "modules.json");
        let resolvedFromJson: string | null = null;
        if (existsSync(modulesJsonPath)) {
          try {
            const rawJson = readFileSync(modulesJsonPath, "utf-8");
            const modulesJson = safeJsonParse<{
              Modules?: Array<{ Key: string; Dir: string }>;
            }>(rawJson);
            const entry = modulesJson.Modules?.find(
              (m) => m.Key === moduleName || m.Key.startsWith(`${moduleName}.`),
            );
            if (entry?.Dir && typeof entry.Dir === "string") {
              // Terraform writes Dir as a path relative to basePath. Confine
              // to basePath so a tampered modules.json cannot point outside.
              resolvedFromJson = resolveWithinBoundary(entry.Dir, basePath, boundary);
            }
          } catch {
            resolvedFromJson = null;
          }
        }

        if (resolvedFromJson) {
          moduleDir = resolvedFromJson;
        } else {
          warnings.push(
            `Registry module "${safeModuleName}" (source: "${safeSource}") not found in .terraform/modules/. ` +
              `Run "terraform init" to download modules before estimating costs.`,
          );
          logger.debug("Registry module not initialised", {
            moduleName: safeModuleName,
            source: safeSource,
          });
          continue;
        }
      }
    }

    logger.debug("Resolving module", {
      moduleName: safeModuleName,
      source: safeSource,
      moduleDir,
      depth,
    });

    const childResources = await parseModuleDirectory(
      moduleDir,
      variables,
      moduleInputs,
      warnings,
      depth,
      boundary,
      {
        ...regions,
        module: {
          path: `${regions.module?.path ?? ""}/${moduleName}`,
          inputs: rawInputs,
          caller: regions.module,
        },
      },
    );

    allResources.push(...prefixResources(childResources, moduleName));
  }

  return allResources;
}
