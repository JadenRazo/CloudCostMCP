import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ResourceEquivalent,
  RegionMapping,
  StorageMapping,
  InstanceSpec,
} from "../types/index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

// Resolve the project root by walking up from the current file until we find
// package.json. This works both during development (src/data/loader.ts) and
// after bundling (dist/chunk-*.js) regardless of directory depth.
function findProjectRoot(startDir: string): string {
  let dir = startDir;
  while (true) {
    try {
      readFileSync(join(dir, "package.json"), "utf-8");
      return dir;
    } catch {
      const parent = dirname(dir);
      if (parent === dir) return startDir; // filesystem root, give up
      dir = parent;
    }
  }
}

const DATA_DIR = join(findProjectRoot(__dirname), "data");

// ---------------------------------------------------------------------------
// Internal types for structured JSON shapes that don't directly map to
// exported domain types (e.g. nested maps or objects with mixed fields).
// ---------------------------------------------------------------------------

export interface InstanceMapData {
  aws_to_azure: Record<string, string>;
  aws_to_gcp: Record<string, string>;
  azure_to_aws: Record<string, string>;
  azure_to_gcp: Record<string, string>;
  gcp_to_aws: Record<string, string>;
  gcp_to_azure: Record<string, string>;
}

export interface StorageMapData {
  block_storage: StorageMapping[];
  object_storage: Array<{
    category: string;
    aws: string;
    azure: string;
    gcp: string;
  }>;
}

// ---------------------------------------------------------------------------
// Generic file loader – reads and parses a JSON file relative to DATA_DIR.
// Throws with the file path in the message if anything goes wrong so callers
// always know which file caused a problem.
// ---------------------------------------------------------------------------

function loadJsonFile<T>(relativePath: string): T {
  const fullPath = join(DATA_DIR, relativePath);
  try {
    return JSON.parse(readFileSync(fullPath, "utf-8")) as T;
  } catch (err) {
    throw new Error(
      `Failed to load data file "${fullPath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Lazy-loaded module-level singletons. Each is initialised exactly once on
// first access and then cached for the lifetime of the process.
// ---------------------------------------------------------------------------

let _resourceEquivalents: ResourceEquivalent[] | null = null;
let _instanceMap: InstanceMapData | null = null;
let _regionMappings: RegionMapping[] | null = null;
let _storageMap: StorageMapData | null = null;
let _awsInstances: InstanceSpec[] | null = null;
let _azureVmSizes: InstanceSpec[] | null = null;
let _gcpMachineTypes: InstanceSpec[] | null = null;
// ---------------------------------------------------------------------------
// Public accessor functions
// ---------------------------------------------------------------------------

/**
 * Returns all cross-provider resource equivalents (e.g. aws_instance <-> azurerm_linux_virtual_machine).
 */
export function getResourceEquivalents(): ResourceEquivalent[] {
  if (_resourceEquivalents === null) {
    _resourceEquivalents = loadJsonFile<ResourceEquivalent[]>("resource-equivalents.json");
  }
  return _resourceEquivalents;
}

/**
 * Returns the pre-computed bidirectional instance type mapping table
 * covering all six provider-pair directions.
 */
export function getInstanceMap(): InstanceMapData {
  if (_instanceMap === null) {
    _instanceMap = loadJsonFile<InstanceMapData>("instance-map.json");
  }
  return _instanceMap;
}

/**
 * Returns the list of geographically equivalent regions across AWS, Azure, and GCP.
 */
export function getRegionMappings(): RegionMapping[] {
  if (_regionMappings === null) {
    _regionMappings = loadJsonFile<RegionMapping[]>("region-mappings.json");
  }
  return _regionMappings;
}

/**
 * Returns the storage tier mapping data covering both block and object storage
 * across all three providers.
 */
export function getStorageMap(): StorageMapData {
  if (_storageMap === null) {
    _storageMap = loadJsonFile<StorageMapData>("storage-map.json");
  }
  return _storageMap;
}

/**
 * Returns the catalogue of AWS EC2 and RDS instance specifications.
 */
export function getAwsInstances(): InstanceSpec[] {
  if (_awsInstances === null) {
    _awsInstances = loadJsonFile<InstanceSpec[]>("instance-types/aws-instances.json");
  }
  return _awsInstances;
}

/**
 * Returns the catalogue of Azure VM size specifications.
 */
export function getAzureVmSizes(): InstanceSpec[] {
  if (_azureVmSizes === null) {
    _azureVmSizes = loadJsonFile<InstanceSpec[]>("instance-types/azure-vm-sizes.json");
  }
  return _azureVmSizes;
}

/**
 * Returns the catalogue of GCP Compute Engine and Cloud SQL machine type specifications.
 */
export function getGcpMachineTypes(): InstanceSpec[] {
  if (_gcpMachineTypes === null) {
    _gcpMachineTypes = loadJsonFile<InstanceSpec[]>("instance-types/gcp-machine-types.json");
  }
  return _gcpMachineTypes;
}

export type PricingStaleness = "fresh" | "aging" | "stale";

/**
 * Compact freshness block surfaced in cost-tool responses so consumers know
 * what data vintage produced a number. `staleness` buckets:
 *   fresh: < 14 days, aging: < 45 days, stale: >= 45 days (or unknown age).
 *
 * Age is counted from a different date for each kind of evidence. For operator
 * rates it is the file's `as_of`: the day someone last vouched for them. For a
 * live lookup it is the retrieval time, because the provider answered with its
 * current price; `as_of` is then the day that price took effect, which can be
 * years back for a price that has not changed. The block reports the oldest
 * `as_of` either way, and `retrieved_at` when any evidence was live.
 */
export interface PricingMetadataBlock {
  source: string;
  as_of: string | null;
  age_days: number | null;
  staleness: PricingStaleness;
  retrieved_at?: string;
}

import { FRESH_MAX_AGE_DAYS, AGING_MAX_AGE_DAYS, MS_PER_DAY } from "./freshness.js";

import type { CostBreakdown } from "../types/pricing.js";
export function getPricingMetadata(...parts: (CostBreakdown | null)[]): PricingMetadataBlock {
  const evidence = parts.flatMap((b) => b?.by_resource.flatMap((r) => r.provenance ?? []) ?? []);
  const source = [...new Set(evidence.map((e) => e.source))].join("+") || "unavailable";
  const effective = evidence.map((e) => Date.parse(e.as_of ?? ""));
  const live = evidence.filter((e) => e.source !== "local").map((e) => Date.parse(e.retrieved_at));
  const retrieved_at =
    live.length && live.every(Number.isFinite)
      ? { retrieved_at: new Date(Math.min(...live)).toISOString() }
      : {};
  // Undated evidence has no vintage to vouch for, wherever it came from.
  if (!effective.length || [...effective, ...live].some((n) => !Number.isFinite(n)))
    return { source, as_of: null, age_days: null, staleness: "stale", ...retrieved_at };
  const vouched = evidence.map((e, index) =>
    e.source === "local" ? effective[index] : Date.parse(e.retrieved_at),
  );
  const age_days = Math.max(0, Math.floor((Date.now() - Math.min(...vouched)) / MS_PER_DAY));
  return {
    source,
    as_of: new Date(Math.min(...effective)).toISOString(),
    age_days,
    staleness:
      age_days < FRESH_MAX_AGE_DAYS ? "fresh" : age_days < AGING_MAX_AGE_DAYS ? "aging" : "stale",
    ...retrieved_at,
  };
}

export function readMapping(file: "machines.json" | "mapping.csv") {
  return readFileSync(join(DATA_DIR, "gcp", file), "utf8");
}

/** @internal */
export function _resetLoaderCache(): void {
  _resourceEquivalents = null;
  _instanceMap = null;
  _regionMappings = null;
  _storageMap = null;
  _awsInstances = null;
  _azureVmSizes = null;
  _gcpMachineTypes = null;
}
