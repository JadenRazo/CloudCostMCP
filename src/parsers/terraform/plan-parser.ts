import type {
  ResourceInventory,
  ParsedResource,
  ResourceAttributes,
  CloudProvider,
} from "../../types/resources.js";
import type { TerraformPlan, ResourceChange } from "./plan-types.js";
import { logger } from "../../logger.js";
import { safeJsonParse } from "../safe-json.js";
import { sanitizeForMessage } from "../../util/sanitize.js";
import { typedAttributes } from "../resource-extractor.js";
import {
  REGION_DEFAULTS,
  chooseRegion,
  noteAlias,
  noteRegion,
  regionEvidence,
  regionOf,
  type ProviderRegion,
} from "../region.js";
import { settleGkeNodes } from "../gke.js";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface PlanAnalysis {
  before: ResourceInventory;
  after: ResourceInventory;
  changes: PlanResourceChange[];
  summary: {
    creates: number;
    updates: number;
    deletes: number;
    no_ops: number;
    replaces: number;
  };
}

export interface PlanResourceChange {
  address: string;
  type: string;
  action: "create" | "update" | "delete" | "replace" | "no-op";
  before_attributes: Record<string, unknown> | null;
  after_attributes: Record<string, unknown> | null;
}

// ---------------------------------------------------------------------------
// Provider detection from provider_name
// ---------------------------------------------------------------------------

const PROVIDER_MAP: Record<string, CloudProvider> = {
  aws: "aws",
  azurerm: "azure",
  google: "gcp",
  "google-beta": "gcp",
};

function detectProviderFromName(providerName: string): CloudProvider {
  // provider_name looks like "registry.terraform.io/hashicorp/aws"
  const segments = providerName.split("/");
  const shortName = segments[segments.length - 1];
  return PROVIDER_MAP[shortName] ?? "aws";
}

// ---------------------------------------------------------------------------
// Provider regions from the plan's configuration
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>;
const object = (value: unknown): Json =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};

/**
 * The region in one provider_config entry: a constant, or one root variable. A
 * variable in a module's own entry is the module's, and its value is not here.
 */
function configuredRegion(plan: TerraformPlan, entry: Json, provider: CloudProvider) {
  const written = object(entry.expressions).region;
  if (written === undefined) return { unreadable: false };
  const { constant_value: constant, references } = object(written);
  const variable =
    entry.module_address === undefined &&
    Array.isArray(references) &&
    references.length === 1 &&
    typeof references[0] === "string"
      ? /^var\.([\w-]+)$/.exec(references[0])?.[1]
      : undefined;
  const value = constant ?? (variable ? object(object(plan.variables)[variable]).value : undefined);
  const region = typeof value === "string" ? regionOf(provider, "region", value) : undefined;
  return region ? { declared: region, unreadable: false } : { unreadable: true };
}

/** The default provider region, and those of other configurations resources use. */
function planRegions(plan: TerraformPlan, provider: CloudProvider) {
  const configuration = object(plan.configuration);
  let main: ProviderRegion = { unreadable: false };
  const others = new Map<string, ProviderRegion>();
  for (const [key, value] of Object.entries(object(configuration.provider_config))) {
    const entry = object(value);
    if (PROVIDER_MAP[String(entry.name)] !== provider) continue;
    const region = configuredRegion(plan, entry, provider);
    // Resources have to name google-beta, as they do an alias.
    const named = entry.alias !== undefined || entry.name === "google-beta";
    if (!named && entry.module_address === undefined) {
      if (region.declared || region.unreadable) main = region;
    } else others.set(key, region);
  }

  const evidence = regionEvidence(others);
  const visit = (module: Json, depth: number): void => {
    for (const entry of Array.isArray(module.resources) ? module.resources : []) {
      const resource = object(entry);
      if (resource.mode !== "data") noteAlias(provider, resource.provider_config_key, evidence);
    }
    if (depth < 10)
      for (const call of Object.values(object(module.module_calls)))
        visit(object(object(call).module), depth + 1);
  };
  visit(object(configuration.root_module), 0);
  return { main, evidence };
}

// ---------------------------------------------------------------------------
// Attribute extraction
// ---------------------------------------------------------------------------

/** Keys that map directly to ResourceAttributes from plan JSON values. */
const ATTRIBUTE_KEYS: readonly string[] = [
  "instance_type",
  "vm_size",
  "machine_type",
  "engine",
  "engine_version",
  "storage_type",
  "iops",
  "throughput_mbps",
  "multi_az",
  "replicas",
  "node_count",
  "min_node_count",
  "max_node_count",
  "os",
  "tier",
  "sku",
] as const;

/** Alternate keys for storage size that vary across providers. */
const STORAGE_SIZE_KEYS = ["size", "storage_size_gb", "disk_size_gb", "max_size_gb"];

function extractAttributes(attrs: Record<string, unknown>): ResourceAttributes {
  const result: ResourceAttributes = {};

  for (const key of ATTRIBUTE_KEYS) {
    // Scalars only: a nested block is read by the resource type's extractor.
    if (attrs[key] !== undefined && typeof attrs[key] !== "object") {
      (result as Record<string, unknown>)[key] = attrs[key];
    }
  }

  // Normalise storage size into storage_size_gb
  for (const key of STORAGE_SIZE_KEYS) {
    const val = attrs[key];
    if (typeof val === "number" && val > 0) {
      result.storage_size_gb = val;
      break;
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// Tag extraction
// ---------------------------------------------------------------------------

function extractTags(attrs: Record<string, unknown>): Record<string, string> {
  const tags = attrs["tags"];
  if (!tags || typeof tags !== "object" || Array.isArray(tags)) return {};

  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(tags as Record<string, unknown>)) {
    result[k] = String(v);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Build ParsedResource from plan attributes
// ---------------------------------------------------------------------------

function buildResource(
  rc: ResourceChange,
  attrs: Record<string, unknown>,
  provider: CloudProvider,
): ParsedResource {
  return {
    id: rc.address,
    type: rc.type,
    name: rc.name,
    provider,
    // Settled with the rest of the inventory, once the whole plan is read.
    region: REGION_DEFAULTS[provider],
    // The resource type's own extractor reads what a configuration would give.
    attributes: { ...extractAttributes(attrs), ...typedAttributes(rc.type, attrs) },
    tags: extractTags(attrs),
    source_file: "plan.json",
  };
}

// ---------------------------------------------------------------------------
// Classify the action for a resource change
// ---------------------------------------------------------------------------

function classifyAction(actions: string[]): "create" | "update" | "delete" | "replace" | "no-op" {
  if (actions.length === 2) {
    // ["create","delete"] or ["delete","create"] both mean replace
    if (actions.includes("create") && actions.includes("delete")) {
      return "replace";
    }
  }
  if (actions.length === 1) {
    const a = actions[0];
    if (a === "create") return "create";
    if (a === "delete") return "delete";
    if (a === "update") return "update";
    if (a === "no-op") return "no-op";
    if (a === "read") return "no-op";
  }
  return "no-op";
}

// ---------------------------------------------------------------------------
// Build inventory helper
// ---------------------------------------------------------------------------

interface PlanResource {
  resource: ParsedResource;
  values: Json;
}

/**
 * One side of a plan. Both sides are priced in one region, so the provider and
 * region come from the whole plan. A plan that only deletes has an empty after.
 */
function buildInventory(
  plan: TerraformPlan,
  built: PlanResource[],
  other: PlanResource[],
): ResourceInventory {
  const resources = built.map((entry) => entry.resource);
  const warnings: string[] = [];
  const byType: Record<string, number> = {};
  for (const r of resources) {
    byType[r.type] = (byType[r.type] ?? 0) + 1;
  }

  // Infer dominant provider
  const providerCounts: Partial<Record<CloudProvider, number>> = {};
  for (const { resource } of built.length > 0 ? built : other) {
    providerCounts[resource.provider] = (providerCounts[resource.provider] ?? 0) + 1;
  }
  let dominant: CloudProvider = "aws";
  let max = 0;
  for (const [p, c] of Object.entries(providerCounts) as [CloudProvider, number][]) {
    if (c > max) {
      max = c;
      dominant = p;
    }
  }

  const { main, evidence } = planRegions(plan, dominant);
  for (const { resource, values } of built) {
    if (resource.provider === dominant)
      resource.region =
        noteRegion(dominant, values, evidence) ?? main.declared ?? REGION_DEFAULTS[dominant];
    else
      resource.region =
        noteRegion(resource.provider, values, evidence) ?? REGION_DEFAULTS[resource.provider];
  }
  for (const { resource, values } of other)
    if (resource.provider === dominant) noteRegion(dominant, values, evidence);
  // With no resources on this side there is nothing here to warn about.
  const region = chooseRegion(dominant, main, evidence, resources.length > 0 ? warnings : []);
  settleGkeNodes(resources, true);

  return {
    provider: dominant,
    region,
    resources,
    total_count: resources.length,
    by_type: byType,
    parse_warnings: warnings,
  };
}

// ---------------------------------------------------------------------------
// Main parser
// ---------------------------------------------------------------------------

/**
 * Parse the JSON output of `terraform show -json <planfile>` (or
 * `terraform plan -json`) into a PlanAnalysis with before/after
 * ResourceInventory values and a change summary.
 */
export function parseTerraformPlan(planJson: string): PlanAnalysis {
  let plan: TerraformPlan;
  try {
    plan = safeJsonParse<TerraformPlan>(planJson);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid plan JSON: ${sanitizeForMessage(msg, 512)}`);
  }

  if (!Array.isArray(plan.resource_changes)) {
    throw new Error("Invalid plan JSON: missing or non-array resource_changes field");
  }

  const before: PlanResource[] = [];
  const after: PlanResource[] = [];
  const changes: PlanResourceChange[] = [];

  const summary = {
    creates: 0,
    updates: 0,
    deletes: 0,
    no_ops: 0,
    replaces: 0,
  };

  for (const rc of plan.resource_changes) {
    const provider = detectProviderFromName(rc.provider_name);
    const action = classifyAction(rc.change.actions);

    // Build before resource if there are before attributes (existing infra)
    if (rc.change.before) {
      const values = rc.change.before;
      before.push({ resource: buildResource(rc, values, provider), values });
    }

    // Build after resource if there are after attributes (planned infra)
    if (rc.change.after) {
      const values = rc.change.after;
      after.push({ resource: buildResource(rc, values, provider), values });
    }

    changes.push({
      address: rc.address,
      type: rc.type,
      action,
      before_attributes: rc.change.before,
      after_attributes: rc.change.after,
    });

    switch (action) {
      case "create":
        summary.creates++;
        break;
      case "update":
        summary.updates++;
        break;
      case "delete":
        summary.deletes++;
        break;
      case "replace":
        summary.replaces++;
        break;
      case "no-op":
        summary.no_ops++;
        break;
    }
  }

  logger.debug("parseTerraformPlan complete", {
    resourceChanges: plan.resource_changes.length,
    summary,
  });

  return {
    before: buildInventory(plan, before, after),
    after: buildInventory(plan, after, before),
    changes,
    summary,
  };
}
