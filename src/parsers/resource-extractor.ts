import type { ParsedResource, ResourceAttributes, CloudProvider } from "../types/index.js";
import { detectProvider } from "./provider-detector.js";
import { substituteVariables } from "./variable-resolver.js";
import { coerceToString } from "./extractors/helpers.js";
import { logger } from "../logger.js";
import { num, withoutNulls, unreadableKeys, noteUnreadable } from "./extractors/helpers.js";
import type { AttributeExtractor } from "./extractors/helpers.js";
import { awsExtractors } from "./extractors/aws-extractor.js";
import { azureExtractors } from "./extractors/azure-extractor.js";
import { gcpExtractors } from "./extractors/gcp-extractor.js";
import {
  REGION_DEFAULTS,
  noteAlias,
  noteRegion,
  regionEvidence,
  type ProviderRegion,
  type RegionEvidence,
} from "./region.js";

// ---------------------------------------------------------------------------
// Region detection helpers
// ---------------------------------------------------------------------------

/** The provider a resource uses unless it names another, then any others. */
const PROVIDER_BLOCKS: Record<CloudProvider, readonly [string, ...string[]]> = {
  aws: ["aws"],
  azure: ["azurerm"],
  gcp: ["google", "google-beta"],
};

/**
 * Detect the default region for a given provider by inspecting the top-level
 * `provider` block in the parsed HCL JSON. Falls back to a sensible default
 * when no region can be found.
 */
export function detectRegionFromProviders(
  hclJson: Record<string, unknown>,
  provider: CloudProvider,
  variables: Record<string, unknown>,
): string {
  return providerRegion(hclJson, provider, variables).declared ?? REGION_DEFAULTS[provider];
}

function providerBlocks(hclJson: Record<string, unknown>, name: string): Record<string, unknown>[] {
  const blocks = hclJson["provider"];
  if (!blocks || typeof blocks !== "object") return [];
  const declarations = (blocks as Record<string, unknown>)[name];
  return Array.isArray(declarations) ? (declarations as Record<string, unknown>[]) : [];
}

function blockRegion(
  block: Record<string, unknown> | undefined,
  provider: CloudProvider,
  variables: Record<string, unknown>,
): ProviderRegion {
  // Region attribute name varies per provider
  const rawRegion = block?.[provider === "azure" ? "location" : "region"];
  if (!rawRegion) return { unreadable: false };

  const resolved = substituteVariables(rawRegion, variables);
  if (typeof resolved === "string" && resolved && !resolved.includes("${")) {
    return { declared: resolved, unreadable: false };
  }

  return { unreadable: true, ...(typeof resolved === "string" ? { written: resolved } : {}) };
}

/**
 * The region the default provider block declares. An aliased block applies only
 * to the resources that name it.
 */
export function providerRegion(
  hclJson: Record<string, unknown>,
  provider: CloudProvider,
  variables: Record<string, unknown>,
): ProviderRegion {
  const block = providerBlocks(hclJson, PROVIDER_BLOCKS[provider][0]).find(
    (b) => b["alias"] === undefined,
  );
  return blockRegion(block, provider, variables);
}

/**
 * The regions of provider blocks a resource has to name, keyed as it names them:
 * "aws.west", or "google-beta" for that provider's own block.
 */
export function aliasRegions(
  hclJson: Record<string, unknown>,
  variables: Record<string, unknown>,
): Map<string, ProviderRegion> {
  const aliases = new Map<string, ProviderRegion>();
  for (const provider of Object.keys(PROVIDER_BLOCKS) as CloudProvider[])
    for (const name of PROVIDER_BLOCKS[provider])
      for (const block of providerBlocks(hclJson, name)) {
        const alias = block["alias"];
        if (typeof alias === "string")
          aliases.set(`${name}.${alias}`, blockRegion(block, provider, variables));
        else if (name !== PROVIDER_BLOCKS[provider][0])
          aliases.set(name, blockRegion(block, provider, variables));
      }
  return aliases;
}

// ---------------------------------------------------------------------------
// Per-resource-type attribute extraction
// ---------------------------------------------------------------------------

/**
 * What a resource type's own extractor reads from resolved values, as a plan
 * or state file holds them. Empty when the type has no extractor.
 */
export function typedAttributes(
  resourceType: string,
  values: Record<string, unknown>,
): ResourceAttributes {
  const extractor = extractors[resourceType];
  if (!extractor) return {};
  const read = extractor(withoutNulls(values) as Record<string, unknown>);
  return Object.fromEntries(Object.entries(read).filter(([, value]) => value !== undefined));
}

const extractors: Record<string, AttributeExtractor> = {
  ...awsExtractors,
  ...azureExtractors,
  ...gcpExtractors,
};

// ---------------------------------------------------------------------------
// Tag extraction
// ---------------------------------------------------------------------------

function extractTags(block: Record<string, unknown>): Record<string, string> {
  const tags = block["tags"];
  if (!tags || typeof tags !== "object" || Array.isArray(tags)) return {};

  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(tags as Record<string, unknown>)) {
    if (typeof v === "string") result[k] = v;
    else if (v !== null && v !== undefined) result[k] = coerceToString(v);
  }
  return result;
}

// ---------------------------------------------------------------------------
// count / for_each expansion helpers
// ---------------------------------------------------------------------------

/**
 * Resolve a `count` attribute to a concrete integer. Returns the count and
 * pushes a warning into the provided array when the value cannot be resolved.
 */
function resolveCount(rawCount: unknown, resourceId: string, warnings: string[]): number {
  const n = num(rawCount);
  if (n !== undefined && Number.isInteger(n) && n >= 0) return n;

  // Could be a variable reference or expression that wasn't resolved
  warnings.push(
    `Resource "${resourceId}" has a count that could not be resolved to a number. Defaulting to 1.`,
  );
  return 1;
}

/**
 * Resolve a `for_each` attribute to an array of keys. When the value is an
 * object, the object's keys are used. When it is an array, each element
 * (coerced to string) becomes a key. When neither can be determined a warning
 * is pushed and a single-element array `["0"]` is returned (equivalent to
 * count = 1).
 */
function resolveForEachKeys(rawForEach: unknown, resourceId: string, warnings: string[]): string[] {
  if (rawForEach && typeof rawForEach === "object" && !Array.isArray(rawForEach)) {
    const keys = Object.keys(rawForEach);
    if (keys.length > 0) return keys;
  }

  if (Array.isArray(rawForEach) && rawForEach.length > 0) {
    return rawForEach.map((v, i) =>
      typeof v === "string" ? v : typeof v === "number" ? String(v) : String(i),
    );
  }

  // Unresolvable (e.g. still a variable reference string)
  warnings.push(
    `Resource "${resourceId}" has a for_each that could not be resolved. Defaulting to 1 instance.`,
  );
  return ["0"];
}

// ---------------------------------------------------------------------------
// Main extractor
// ---------------------------------------------------------------------------

/**
 * Walk the `resource` map in parsed HCL JSON and produce a flat array of
 * ParsedResource objects. Variable substitution is applied to all attribute
 * values before extraction so that downstream consumers always see resolved
 * strings/numbers wherever possible.
 *
 * count and for_each meta-arguments are expanded into multiple resources.
 * Data source blocks are silently skipped. Module blocks generate informational
 * warnings without being expanded.
 */
export function extractResources(
  hclJson: Record<string, unknown>,
  variables: Record<string, unknown>,
  sourceFile: string,
  defaultRegions: Partial<Record<CloudProvider, string>> = {},
  warnings: string[] = [],
  regions: RegionEvidence = regionEvidence(),
): ParsedResource[] {
  const resources: ParsedResource[] = [];

  const resourceBlock = hclJson["resource"];

  if (!resourceBlock || typeof resourceBlock !== "object") {
    return resources;
  }

  for (const [resourceType, instances] of Object.entries(
    resourceBlock as Record<string, unknown>,
  )) {
    let provider: CloudProvider;
    try {
      provider = detectProvider(resourceType);
    } catch {
      warnings.push("Unknown provider. Resource skipped: " + resourceType);
      logger.warn("Skipping resource with unknown provider prefix", {
        resourceType,
      });
      continue;
    }

    if (!instances || typeof instances !== "object" || Array.isArray(instances)) {
      warnings.push("Malformed resource declaration skipped.");
      continue;
    }

    for (const [resourceName, blockList] of Object.entries(instances as Record<string, unknown>)) {
      if (!Array.isArray(blockList) || blockList.length === 0) {
        warnings.push("Missing resource body. Resource skipped.");
        continue;
      }

      const rawBlock = blockList[0] as Record<string, unknown>;
      // Substitute variables throughout the entire block before extraction
      const block = substituteVariables(rawBlock, variables) as Record<string, unknown>;

      // Determine region: resource-level > provider default > hard default
      noteAlias(provider, block["provider"], regions);
      const region =
        noteRegion(provider, block, regions, rawBlock) ??
        defaultRegions[provider] ??
        REGION_DEFAULTS[provider];

      // Extract cost-relevant attributes using per-type extractor or generic
      const extractor = extractors[resourceType];
      const attributes: ResourceAttributes = extractor
        ? extractor(withoutNulls(block) as Record<string, unknown>)
        : {};

      const tags = extractTags(block);
      const baseId = `${resourceType}.${resourceName}`;
      noteUnreadable(attributes, unreadableKeys(attributes), baseId, warnings);

      // ------------------------------------------------------------------
      // Expand count / for_each
      // ------------------------------------------------------------------

      const rawCount = block["count"];
      const rawForEach = block["for_each"];

      if (rawCount !== undefined) {
        // count expansion
        const count = resolveCount(rawCount, baseId, warnings);
        for (let i = 0; i < count; i++) {
          resources.push({
            id: `${baseId}[${i}]`,
            type: resourceType,
            name: resourceName,
            provider,
            region,
            attributes,
            tags,
            source_file: sourceFile,
          });
        }
      } else if (rawForEach !== undefined) {
        // for_each expansion
        const keys = resolveForEachKeys(rawForEach, baseId, warnings);
        for (const key of keys) {
          resources.push({
            id: `${baseId}["${key}"]`,
            type: resourceType,
            name: resourceName,
            provider,
            region,
            attributes,
            tags,
            source_file: sourceFile,
          });
        }
      } else {
        // No expansion – single resource
        resources.push({
          id: baseId,
          type: resourceType,
          name: resourceName,
          provider,
          region,
          attributes,
          tags,
          source_file: sourceFile,
        });
      }

      logger.debug("Extracted resource", {
        id: baseId,
        region,
        provider,
      });
    }
  }

  return resources;
}
