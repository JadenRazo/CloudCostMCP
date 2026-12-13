#!/usr/bin/env tsx
/**
 * refresh-pricing.ts — Fetches current pricing from cloud provider public APIs
 * and updates bundled pricing data plus provider metadata files.
 *
 * Usage:
 *   npx tsx scripts/refresh-pricing.ts            # report-only (legacy)
 *   npx tsx scripts/refresh-pricing.ts --write    # rewrite fallback tables
 *
 * Data sources:
 *   - AWS:   Bulk Pricing CSV per-region (streamed, filtered to fallback SKUs)
 *   - Azure: Retail Prices REST API (per-SKU filtered queries)
 *   - GCP:   official Cloud Billing Catalog API (owned generator)
 *
 * On any fetch failure for a given SKU, the existing fallback value is
 * preserved. The script never blanks out entries. Per-SKU misses degrade
 * gracefully, but a provider-level fetch failure (endpoint gone, network
 * down) is reported at the end and makes the script exit non-zero so stale
 * data is never silently kept — successful providers are still written.
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import { spawnSync } from "child_process";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { createHash } from "node:crypto";
import { generateCatalog, type MachineDefinition } from "../src/pricing/gcp/catalog.js";

import { parseCsvLine } from "../src/pricing/aws/csv-parser.js";
import { fetchWithRetry } from "../src/pricing/fetch-utils.js";
import { GCP_PRICING_SOURCE_URL } from "../src/data/pricing-sources.js";
import { GATE_MAX_AGE_DAYS, MS_PER_DAY } from "../src/data/freshness.js";
import {
  EC2_BASE_PRICES,
  RDS_BASE_PRICES,
  EBS_BASE_PRICES,
} from "../src/pricing/aws/fallback-data.js";
import {
  VM_BASE_PRICES,
  DISK_BASE_PRICES,
  DB_BASE_PRICES,
} from "../src/pricing/azure/fallback-data.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, "..");
const GCP_DATA_DIR = resolve(PROJECT_ROOT, "data/gcp-pricing");
const AWS_DATA_DIR = resolve(PROJECT_ROOT, "data/aws-pricing");
const AZURE_DATA_DIR = resolve(PROJECT_ROOT, "data/azure-pricing");
const AWS_FALLBACK_PATH = resolve(PROJECT_ROOT, "src/pricing/aws/fallback-data.ts");
const AZURE_FALLBACK_PATH = resolve(PROJECT_ROOT, "src/pricing/azure/fallback-data.ts");

const WRITE_MODE = process.argv.includes("--write");
const REFRESH_SCRIPT_VERSION = "4.0.0";

interface SourceReceipt {
  url: string;
  retrieved_at: string;
  sha256: string;
  // Publication/generation/effective date belongs to the source, not our clock.
  source_vintage?: string;
}
const sourceReceipts = new Map<string, SourceReceipt>();

/**
 * Provider-level refresh failures collected during the run. A non-empty list
 * makes the script exit non-zero after all providers have been attempted, so
 * a broken upstream is loud in CI instead of silently leaving stale data —
 * while still letting the other providers' refreshes complete and be
 * committed.
 */
const refreshFailures: string[] = [];

// ---------------------------------------------------------------------------
// Diff-summary helpers
// ---------------------------------------------------------------------------

type DiffAction = "ADD" | "CHG" | "KEEP";
interface DiffEntry {
  action: DiffAction;
  sku: string;
  before?: number;
  after: number;
  reason?: string;
}

/**
 * Prices kept because the provider returned nothing for that SKU.
 *
 * The coverage floor lets a refresh succeed with up to a fifth of a table in
 * this state, and the metadata is still stamped as verified today. A person
 * reading the pull request can see the "no live data" lines and judge them.
 * The merge controller cannot, so the count travels with the delivery
 * (REFRESH_RECEIPT below) and the controller merges only at zero.
 */
const unconfirmedPrices: string[] = [];

/**
 * Prices this run added or changed, across all three providers. The merge
 * controller infers "no price moved" from the pull request touching only
 * metadata; this is the generator saying so itself, so a table that changed
 * here but never reached the pull request cannot pass for an unchanged one.
 */
let changedPrices = 0;

function printDiff(label: string, entries: DiffEntry[]): void {
  for (const e of entries) {
    if (e.action === "KEEP" && e.reason === "no live data") {
      unconfirmedPrices.push(`${label}: ${e.sku}`);
    }
    if (e.action === "ADD" || e.action === "CHG") changedPrices++;
  }
  const add = entries.filter((e) => e.action === "ADD").length;
  const chg = entries.filter((e) => e.action === "CHG").length;
  const keep = entries.filter((e) => e.action === "KEEP").length;
  console.log(`\n  ${label}: ${add} ADD, ${chg} CHG, ${keep} KEEP`);
  for (const e of entries) {
    if (e.action === "ADD") {
      console.log(`    [ADD]        ${e.sku} = ${e.after}`);
    } else if (e.action === "CHG") {
      const delta = e.before !== undefined ? ((e.after - e.before) / e.before) * 100 : 0;
      console.log(
        `    [CHG price]  ${e.sku} ${e.before} -> ${e.after}  (${delta >= 0 ? "+" : ""}${delta.toFixed(1)}%)`,
      );
    } else if (e.action === "KEEP") {
      console.log(`    [KEEP stale] ${e.sku} = ${e.after}${e.reason ? `  (${e.reason})` : ""}`);
    }
  }
}

/**
 * Refuse to certify a provider whose upstream returned (almost) nothing.
 *
 * AWS and Azure used to log a WARNING and carry on: their fetch helpers return
 * an empty map on failure, every SKU then falls through to "no live data", and
 * the metadata was stamped with today's date regardless. A dead AWS upstream
 * would have rotted exactly the way GCP's did — except silently, with no failed
 * run and no issue filed. GCP was only ever loud because its fetcher happened
 * to return early, before the stamp.
 *
 * Returns true when coverage is good enough to write.
 */
function assertLiveCoverage(label: string, live: number, total: number, source: string): boolean {
  const floor = Math.ceil(total * 0.8);
  if (total === 0 || live >= floor) return true;
  const message =
    `only ${live} of ${total} SKUs returned live data (floor ${floor}) — the upstream is ` +
    `unreachable or its response shape changed`;
  console.error(`  ERROR: ${label} refresh failed — ${message}`);
  refreshFailures.push(`${label}: ${message} (URL: ${source})`);
  return false;
}

// ---------------------------------------------------------------------------
// GCP pricing — owned generation from the official Cloud Billing Catalog.
// Pinned Apache-2.0 mappings preserve the established assembled-price schema.
// Credentials are available only on refresh/health runners, not to consumers.
// Source effective time, completed retrieval, generation and verification are
// separate operations; failed generation never advances provider metadata.
// ---------------------------------------------------------------------------

const GCP_PRICING_URL = GCP_PRICING_SOURCE_URL;

const GCP_SOURCE_LABEL = "Google Cloud Billing Catalog API, generated by CloudCostMCP";

/** Bundled persistent-disk type -> gcosts `compute.storage` key. */
const GCP_DISK_TYPES: Record<string, string> = {
  "pd-standard": "hdd",
  "pd-ssd": "ssd",
  "pd-balanced": "balanced",
  "pd-extreme": "extreme",
};

/** Bundled Cloud Storage class -> gcosts `storage.bucket` key. */
const GCP_STORAGE_CLASSES: Record<string, string> = {
  STANDARD: "standard",
  NEARLINE: "nearline",
  COLDLINE: "coldline",
  ARCHIVE: "archiv",
};

/**
 * Datasets under data/gcp-pricing/ that gcosts does not cover and that no
 * automation refreshes. Declared here so they are reported rather than silently
 * re-certified as fresh by the automated stamp — which is what used to happen.
 */
const GCP_CURATED_DATASETS = ["cloud-sql.json"] as const;

const MACHINE_TYPES: Record<string, Record<string, [number, number]>> = {
  e2: {
    "e2-micro": [0.25, 1],
    "e2-small": [0.5, 2],
    "e2-medium": [1, 4],
    "e2-standard-2": [2, 8],
    "e2-standard-4": [4, 16],
    "e2-standard-8": [8, 32],
    "e2-standard-16": [16, 64],
    "e2-highcpu-2": [2, 2],
    "e2-highcpu-4": [4, 4],
    "e2-highcpu-8": [8, 8],
    "e2-highmem-2": [2, 16],
    "e2-highmem-4": [4, 32],
    "e2-highmem-8": [8, 64],
  },
  n2: {
    "n2-standard-2": [2, 8],
    "n2-standard-4": [4, 16],
    "n2-standard-8": [8, 32],
    "n2-standard-16": [16, 64],
    "n2-standard-32": [32, 128],
    "n2-highcpu-2": [2, 2],
    "n2-highcpu-4": [4, 4],
    "n2-highcpu-8": [8, 8],
    "n2-highmem-2": [2, 16],
    "n2-highmem-4": [4, 32],
    "n2-highmem-8": [8, 64],
  },
  n2d: {
    "n2d-standard-2": [2, 8],
    "n2d-standard-4": [4, 16],
    "n2d-standard-8": [8, 32],
    "n2d-standard-16": [16, 64],
    "n2d-highcpu-2": [2, 2],
    "n2d-highcpu-4": [4, 4],
    "n2d-highmem-2": [2, 16],
    "n2d-highmem-4": [4, 32],
  },
  c2: {
    "c2-standard-4": [4, 16],
    "c2-standard-8": [8, 32],
    "c2-standard-16": [16, 64],
    "c2-standard-30": [30, 120],
    "c2-standard-60": [60, 240],
  },
  c2d: {
    "c2d-standard-4": [4, 16],
    "c2d-standard-8": [8, 32],
  },
  // GPU instances. The source prices these whole (accelerator included), which
  // is why they can be listed here at all: the old per-core/per-GB
  // reconstruction had no way to express an attached A100.
  a2: {
    "a2-highgpu-1g": [12, 85],
    "a2-highgpu-2g": [24, 170],
    "a2-highgpu-4g": [48, 340],
    "a2-highgpu-8g": [96, 680],
    "a2-megagpu-16g": [96, 1360],
    "a2-ultragpu-1g": [12, 170],
    "a2-ultragpu-2g": [24, 340],
    "a2-ultragpu-4g": [48, 680],
    "a2-ultragpu-8g": [96, 1360],
  },
  c3: {
    "c3-standard-4": [4, 16],
    "c3-standard-8": [8, 32],
    "c3-standard-22": [22, 88],
    "c3-highcpu-4": [4, 4],
    "c3-highcpu-8": [8, 8],
    "c3-highcpu-22": [22, 22],
    "c3-highmem-4": [4, 32],
    "c3-highmem-8": [8, 64],
    "c3-highmem-22": [22, 176],
  },
  c4: {
    "c4-standard-4": [4, 16],
    "c4-standard-8": [8, 32],
    "c4-standard-16": [16, 64],
    "c4-highcpu-4": [4, 4],
    "c4-highcpu-8": [8, 8],
    "c4-highmem-4": [4, 32],
    "c4-highmem-8": [8, 64],
  },
  n4: {
    "n4-standard-2": [2, 8],
    "n4-standard-4": [4, 16],
    "n4-standard-8": [8, 32],
    "n4-standard-16": [16, 64],
    "n4-standard-32": [32, 128],
    "n4-highcpu-2": [2, 2],
    "n4-highcpu-4": [4, 4],
    "n4-highcpu-8": [8, 8],
    "n4-highmem-2": [2, 16],
    "n4-highmem-4": [4, 32],
    "n4-highmem-8": [8, 64],
  },
  t2d: {
    "t2d-standard-1": [1, 4],
    "t2d-standard-2": [2, 8],
    "t2d-standard-4": [4, 16],
    "t2d-standard-8": [8, 32],
    "t2d-standard-16": [16, 64],
  },
};

interface GcostsEntry {
  cost?: Record<string, { hour?: number; month?: number }>;
}

interface GcostsDoc {
  about?: { generated?: string; timestamp?: number };
  compute?: {
    instance?: Record<string, GcostsEntry>;
    storage?: Record<string, GcostsEntry>;
  };
  storage?: { bucket?: Record<string, GcostsEntry> };
}

/**
 * The regions the product already knows about. Using this list rather than a
 * hardcoded one means real prices replace the estimated multipliers in
 * data/region-price-multipliers.json wherever gcosts has them.
 */
function gcpRegions(): string[] {
  const raw = readFileSync(resolve(PROJECT_ROOT, "data/region-price-multipliers.json"), "utf-8");
  const parsed = JSON.parse(raw) as { gcp?: Record<string, number> };
  return Object.keys(parsed.gcp ?? {});
}

function gcostsPrice(
  entry: GcostsEntry | undefined,
  region: string,
  field: "hour" | "month",
): number | null {
  const value = entry?.cost?.[region]?.[field];
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/** Bundled files carry 4dp. Rounding here keeps existing regions byte-identical. */
function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

/**
 * The dataset's own generation date as YYYY-MM-DD. Returns null when the stamp
 * is missing or unparseable — an unknown vintage is never silently replaced
 * with today's date, because that is precisely the lie that hid this outage.
 */
export function gcostsVintage(doc: GcostsDoc): string | null {
  const ts = doc.about?.timestamp;
  if (typeof ts === "number" && Number.isFinite(ts) && ts > 0) {
    const date = new Date(ts * 1000);
    if (!Number.isNaN(date.getTime())) return date.toISOString().split("T")[0];
  }
  const generated = doc.about?.generated;
  if (typeof generated === "string") {
    const parsed = new Date(generated);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString().split("T")[0];
  }
  return null;
}

export function assertSourceVintage(vintage: string | null, now = Date.now()): void {
  const time = vintage === null ? NaN : Date.parse(vintage);
  if (!Number.isFinite(time)) throw new Error("source has no usable generation timestamp");
  if (time > now) throw new Error("source generation timestamp is in the future");
  if (Math.floor((now - time) / MS_PER_DAY) > GATE_MAX_AGE_DAYS) {
    throw new Error(`source vintage ${vintage} exceeds the ${GATE_MAX_AGE_DAYS}-day gate`);
  }
}

/**
 * Rebuild one `{region: {sku: price}}` file from a gcosts section.
 *
 * Existing values are preserved for any region/SKU the source does not cover,
 * so a partial upstream never blanks out a table.
 */
function buildGcpTable(
  fileName: string,
  regions: string[],
  skuMap: Record<string, string>,
  section: Record<string, GcostsEntry> | undefined,
  field: "hour" | "month",
): {
  table: Record<string, Record<string, number>>;
  matched: number;
  added: number;
  changed: number;
  missing: string[];
} {
  const filePath = resolve(GCP_DATA_DIR, fileName);
  const existing = JSON.parse(readFileSync(filePath, "utf-8")) as Record<
    string,
    Record<string, number>
  >;

  const table: Record<string, Record<string, number>> = {};
  let matched = 0;
  let added = 0;
  let changed = 0;
  const missing: string[] = [];

  // Everything already in the file has to be something this function checks.
  // A region or name outside the mapping would be copied forward untouched,
  // refresh after refresh, and still sit under a fresh verification date.
  for (const [region, row] of Object.entries(existing)) {
    for (const bundledName of Object.keys(row)) {
      if (!regions.includes(region) || !Object.hasOwn(skuMap, bundledName)) {
        missing.push(`${region}/${bundledName} (not in the generator mapping)`);
      }
    }
  }

  for (const region of regions) {
    const row: Record<string, number> = { ...(existing[region] ?? {}) };
    for (const [bundledName, sourceKey] of Object.entries(skuMap)) {
      const price = gcostsPrice(section?.[sourceKey], region, field);
      if (price === null) {
        if (row[bundledName] !== undefined) missing.push(`${region}/${bundledName}`);
        continue;
      }
      const rounded = round4(price);
      const before = row[bundledName];
      if (before === undefined) added++;
      else if (before !== rounded) changed++;
      row[bundledName] = rounded;
      matched++;
    }
    if (Object.keys(row).length > 0) table[region] = row;
  }

  return { table, matched, added, changed, missing };
}

async function refreshGcpPricing(): Promise<void> {
  console.log("Fetching GCP pricing from the official Cloud Billing Catalog API...");

  let doc: Awaited<ReturnType<typeof generateCatalog>>;
  const mappingPath = resolve(PROJECT_ROOT, "scripts/gcp/mapping.csv");
  const machinesPath = resolve(PROJECT_ROOT, "scripts/gcp/machines.json");
  try {
    doc = await generateCatalog(
      process.env.GCP_PRICING_API_KEY ?? "",
      readFileSync(mappingPath, "utf-8"),
      JSON.parse(readFileSync(machinesPath, "utf-8")) as Record<string, MachineDefinition>,
      gcpRegions(),
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`  ERROR: GCP pricing refresh failed: ${message}`);
    refreshFailures.push(`GCP: ${message} (URL: ${GCP_PRICING_URL})`);
    return;
  }

  const vintage = gcostsVintage(doc);
  try {
    assertSourceVintage(vintage);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`  ERROR: ${message}`);
    refreshFailures.push(`GCP: ${message} (URL: ${GCP_PRICING_URL})`);
    return;
  }

  const regions = gcpRegions();
  const machineTypes: Record<string, string> = {};
  for (const family of Object.values(MACHINE_TYPES)) {
    for (const mtype of Object.keys(family)) machineTypes[mtype] = mtype;
  }

  const compute = buildGcpTable(
    "compute-engine.json",
    regions,
    machineTypes,
    doc.compute?.instance,
    "hour",
  );
  const disk = buildGcpTable(
    "persistent-disk.json",
    regions,
    GCP_DISK_TYPES,
    doc.compute?.storage,
    "month",
  );
  const storage = buildGcpTable(
    "cloud-storage.json",
    regions,
    GCP_STORAGE_CLASSES,
    doc.storage?.bucket,
    "month",
  );

  const missing = [compute, disk, storage].flatMap((built) => built.missing);
  if (missing.length) {
    const message = `catalog did not verify ${missing.length} existing prices: ${missing.slice(0, 8).join(", ")}`;
    refreshFailures.push(`GCP: ${message}`);
    console.error(`  ERROR: ${message}; no GCP files or metadata written`);
    return;
  }

  // Sanity floors. A fetch that succeeds but parses to nothing is the failure
  // mode a liveness check cannot see: `last_verified` would stay fresh while the
  // data rotted. Refuse to write, and be loud, rather than certify an empty
  // parse as a successful refresh.
  const floors: Array<[string, number, number]> = [
    ["compute-engine.json", compute.matched, 500],
    ["persistent-disk.json", disk.matched, 40],
    ["cloud-storage.json", storage.matched, 40],
  ];
  const breached = floors.filter(([, matched, floor]) => matched < floor);
  if (breached.length > 0) {
    const detail = breached.map(([f, m, floor]) => `${f}: ${m} < ${floor}`).join("; ");
    const message = `catalog generation yielded too few prices (${detail}) — upstream shape likely changed`;
    console.error(`  ERROR: ${message}`);
    refreshFailures.push(`GCP: ${message} (URL: ${GCP_PRICING_URL})`);
    return;
  }

  changedPrices += [compute, disk, storage].reduce(
    (sum, built) => sum + built.added + built.changed,
    0,
  );
  console.log(`  GCP snapshot vintage: ${vintage} (${regions.length} regions requested)`);
  console.log(
    `  compute-engine.json:  ${compute.matched} prices, ${compute.added} new, ${compute.changed} changed, ` +
      `${Object.keys(compute.table).length} regions`,
  );
  console.log(
    `  persistent-disk.json: ${disk.matched} prices, ${disk.added} new, ${disk.changed} changed, ` +
      `${Object.keys(disk.table).length} regions`,
  );
  console.log(
    `  cloud-storage.json:   ${storage.matched} prices, ${storage.added} new, ${storage.changed} changed, ` +
      `${Object.keys(storage.table).length} regions`,
  );
  for (const curated of GCP_CURATED_DATASETS) {
    console.log(`  ${curated}: not covered by the source — hand-curated, left untouched`);
  }

  if (!WRITE_MODE) {
    console.log("  [report-only] Would write compute-engine, persistent-disk, cloud-storage.");
    return;
  }

  const skuCount =
    Object.values(compute.table).reduce((n, r) => n + Object.keys(r).length, 0) +
    Object.values(disk.table).reduce((n, r) => n + Object.keys(r).length, 0) +
    Object.values(storage.table).reduce((n, r) => n + Object.keys(r).length, 0);

  for (const [name, built] of [
    ["compute-engine.json", compute],
    ["persistent-disk.json", disk],
    ["cloud-storage.json", storage],
  ] as const) {
    writeFileSync(resolve(GCP_DATA_DIR, name), JSON.stringify(built.table, null, 2) + "\n");
  }

  writeProviderMetadata(GCP_DATA_DIR, {
    source: GCP_SOURCE_LABEL,
    sku_count: skuCount,
    last_updated: vintage!,
    sources: doc.catalog.sources,
    generated_at: doc.about.generated,
    generator: doc.catalog.generator,
    generator_inputs: {
      mapping_sha256: createHash("sha256").update(readFileSync(mappingPath)).digest("hex"),
      machines_sha256: createHash("sha256").update(readFileSync(machinesPath)).digest("hex"),
      upstream_revision: "ac8edd2734343d1f43a759694c7a3569cea6931f",
    },
    curated_datasets: [...GCP_CURATED_DATASETS],
  });
  console.log(`  Wrote 3 GCP data files and data/gcp-pricing/metadata.json`);
}

// ---------------------------------------------------------------------------
// AWS pricing — stream the per-region EC2 CSV, collecting only the SKUs
// already in the fallback table. A hard timeout ensures the script never
// stalls CI.
// ---------------------------------------------------------------------------

const AWS_BULK_BASE = "https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws";
const AWS_REFRESH_REGION = "us-east-1";
const AWS_CSV_TIMEOUT_MS = 180_000;
// A price field that is a decimal number and nothing else.
const PLAIN_PRICE = /^\d+(\.\d+)?$/;

/**
 * Stream the EC2 CSV for a region and return a map of instanceType -> Linux
 * on-demand hourly price. Returns an empty map on any failure.
 */
async function fetchAwsEc2Prices(region: string): Promise<Map<string, number>> {
  const url = `${AWS_BULK_BASE}/AmazonEC2/current/${region}/index.csv`;
  const prices = new Map<string, number>();
  const hash = createHash("sha256");
  let publicationDate: string | undefined;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), AWS_CSV_TIMEOUT_MS);

  try {
    const res = await fetchWithRetry(
      url,
      { signal: controller.signal },
      { maxResponseBytes: Infinity },
    );
    if (!res.ok || !res.body) {
      console.log(`  WARNING: AWS EC2 CSV fetch returned ${res.status}`);
      return prices;
    }

    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let leftover = "";
    let headerFound = false;
    let colInstanceType = -1;
    let colOS = -1;
    let colTenancy = -1;
    let colTermType = -1;
    let colCapacityStatus = -1;
    let colProductFamily = -1;
    let colUnit = -1;
    let colCurrency = -1;
    let colPrice = -1;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      hash.update(value);
      const chunk = leftover + value;
      const lines = chunk.split("\n");
      leftover = lines.pop() ?? "";

      for (const rawLine of lines) {
        const line = rawLine.trimEnd();
        if (!line) continue;

        if (!headerFound) {
          const preamble = parseCsvLine(line);
          if (preamble[0] === "Publication Date") publicationDate = preamble[1];
          if (line.startsWith('"SKU"') || line.startsWith("SKU")) {
            const headers = parseCsvLine(line);
            for (let h = 0; h < headers.length; h++) {
              const n = headers[h]!.trim();
              if (n === "Instance Type") colInstanceType = h;
              else if (n === "Operating System") colOS = h;
              else if (n === "Tenancy") colTenancy = h;
              else if (n === "TermType") colTermType = h;
              // The column is "CapacityStatus". This looked for "Capacity
              // Status" and never found it, so until December 2026 the "Used"
              // filter below did not run and capacity-reservation rows were
              // candidates too. The first refresh with the filter applied
              // returned the same 107 prices. Both spellings are accepted.
              else if (n === "CapacityStatus" || n === "Capacity Status") colCapacityStatus = h;
              else if (n === "Product Family") colProductFamily = h;
              else if (n === "Unit") colUnit = h;
              else if (n === "Currency") colCurrency = h;
              else if (n === "PricePerUnit" || n === "Price Per Unit") colPrice = h;
            }
            if (colInstanceType === -1 || colOS === -1 || colPrice === -1) return prices;
            // Each filter below used to apply only if its column was found, so
            // a renamed header silently widened the selection to rows that are
            // not the price being verified (dedicated tenancy, reservations).
            if (
              [
                colTenancy,
                colTermType,
                colCapacityStatus,
                colProductFamily,
                colUnit,
                colCurrency,
              ].includes(-1)
            ) {
              throw new Error("AWS EC2 CSV is missing a column the price selection needs");
            }
            headerFound = true;
          }
          continue;
        }

        if (!line.includes("OnDemand") || !line.includes("Compute Instance")) continue;
        const fields = parseCsvLine(line);
        if (colProductFamily !== -1 && fields[colProductFamily] !== "Compute Instance") continue;
        if (colTenancy !== -1 && fields[colTenancy] !== "Shared") continue;
        if (colTermType !== -1 && fields[colTermType] !== "OnDemand") continue;
        if (colCapacityStatus !== -1 && fields[colCapacityStatus] !== "Used") continue;
        if ((fields[colOS] ?? "") !== "Linux") continue;
        if (fields[colUnit] !== "Hrs" || fields[colCurrency] !== "USD") continue;

        const instanceType = fields[colInstanceType] ?? "";
        const rawPrice = fields[colPrice] ?? "";
        // parseFloat reads the leading digits of anything, so "0.0116 per GB"
        // would have matched a bundled 0.0116. The field has to be a number
        // and nothing else.
        if (!instanceType || !PLAIN_PRICE.test(rawPrice)) continue;
        const p = parseFloat(rawPrice);
        if (!isFinite(p) || p <= 0) continue;

        // AWS publishes multiple Linux rows per instance type that differ by
        // "License Model" and "Pre Installed S/W" (SQL, etc.). The base
        // Linux/no-license row is always the cheapest, so min() extracts it
        // without needing to parse those extra columns.
        const existing = prices.get(instanceType);
        if (existing === undefined || p < existing) prices.set(instanceType, p);
      }
    }
    if (!headerFound) throw new Error("AWS EC2 CSV has no usable header");
    sourceReceipts.set("aws-ec2", {
      url,
      retrieved_at: new Date().toISOString(),
      sha256: hash.digest("hex"),
      source_vintage: publicationDate,
    });
  } catch (err) {
    // A stream can fail after the coverage floor has been met. Those rows are
    // not a completed retrieval and must never certify the provider as fresh.
    prices.clear();
    console.log(
      `  WARNING: AWS EC2 CSV stream failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    clearTimeout(timeoutId);
  }

  return prices;
}

/**
 * Stream the per-region RDS CSV and return instance_type -> hourly price for
 * PostgreSQL Single-AZ. Returns empty map on failure.
 */
async function fetchAwsRdsPrices(region: string): Promise<Map<string, number>> {
  const url = `${AWS_BULK_BASE}/AmazonRDS/current/${region}/index.csv`;
  const prices = new Map<string, number>();
  const hash = createHash("sha256");
  let publicationDate: string | undefined;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), AWS_CSV_TIMEOUT_MS);

  try {
    const res = await fetchWithRetry(
      url,
      { signal: controller.signal },
      { maxResponseBytes: Infinity },
    );
    if (!res.ok || !res.body) return prices;

    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let leftover = "";
    let headerFound = false;
    let colInstanceType = -1;
    let colEngine = -1;
    let colDeployment = -1;
    let colTermType = -1;
    let colUnit = -1;
    let colCurrency = -1;
    let colPrice = -1;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      hash.update(value);
      const chunk = leftover + value;
      const lines = chunk.split("\n");
      leftover = lines.pop() ?? "";

      for (const rawLine of lines) {
        const line = rawLine.trimEnd();
        if (!line) continue;
        if (!headerFound) {
          const preamble = parseCsvLine(line);
          if (preamble[0] === "Publication Date") publicationDate = preamble[1];
          if (line.startsWith('"SKU"') || line.startsWith("SKU")) {
            const headers = parseCsvLine(line);
            for (let h = 0; h < headers.length; h++) {
              const n = headers[h]!.trim();
              if (n === "Instance Type") colInstanceType = h;
              else if (n === "Database Engine") colEngine = h;
              else if (n === "Deployment Option") colDeployment = h;
              else if (n === "TermType") colTermType = h;
              else if (n === "Unit") colUnit = h;
              else if (n === "Currency") colCurrency = h;
              else if (n === "PricePerUnit" || n === "Price Per Unit") colPrice = h;
            }
            if (colInstanceType === -1 || colPrice === -1) return prices;
            // Without these the cheapest row of any engine or deployment
            // would stand in for PostgreSQL Single-AZ.
            if ([colEngine, colDeployment, colTermType, colUnit, colCurrency].includes(-1)) {
              throw new Error("AWS RDS CSV is missing a column the price selection needs");
            }
            headerFound = true;
          }
          continue;
        }

        if (!line.includes("OnDemand")) continue;
        const fields = parseCsvLine(line);
        if (colTermType !== -1 && fields[colTermType] !== "OnDemand") continue;
        if (colEngine !== -1 && fields[colEngine] !== "PostgreSQL") continue;
        if (colDeployment !== -1 && fields[colDeployment] !== "Single-AZ") continue;

        // The RDS file also prices storage, IOPS and serverless capacity, per
        // GB-month and other units. Only an hourly USD row is an instance price.
        if (fields[colUnit] !== "Hrs" || fields[colCurrency] !== "USD") continue;

        const instanceType = fields[colInstanceType] ?? "";
        const rawPrice = fields[colPrice] ?? "";
        if (!instanceType || !PLAIN_PRICE.test(rawPrice)) continue;
        const p = parseFloat(rawPrice);
        if (!isFinite(p) || p <= 0) continue;
        // Same min-reduction as EC2: pick the cheapest matching row to avoid
        // license/storage variants inflating the fallback table.
        const existing = prices.get(instanceType);
        if (existing === undefined || p < existing) prices.set(instanceType, p);
      }
    }
    if (!headerFound) throw new Error("AWS RDS CSV has no usable header");
    sourceReceipts.set("aws-rds", {
      url,
      retrieved_at: new Date().toISOString(),
      sha256: hash.digest("hex"),
      source_vintage: publicationDate,
    });
  } catch (err) {
    prices.clear();
    console.log(
      `  WARNING: AWS RDS CSV stream failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    clearTimeout(timeoutId);
  }

  return prices;
}

function roundPrice(n: number): number {
  return Math.round(n * 10000) / 10000;
}

/**
 * Build a fresh set of fallback maps for AWS by overlaying live prices on
 * existing values. Any SKU we cannot refresh is preserved as-is.
 */
async function refreshAwsFallback(): Promise<void> {
  console.log("\nRefreshing AWS fallback table from Bulk Pricing API...");
  const ec2Live = await fetchAwsEc2Prices(AWS_REFRESH_REGION);
  const rdsLive = await fetchAwsRdsPrices(AWS_REFRESH_REGION);

  const ec2Diff: DiffEntry[] = [];
  const rdsDiff: DiffEntry[] = [];

  const nextEc2: Record<string, number> = {};
  for (const [sku, oldPrice] of Object.entries(EC2_BASE_PRICES)) {
    const live = ec2Live.get(sku);
    if (live === undefined) {
      nextEc2[sku] = oldPrice;
      ec2Diff.push({ action: "KEEP", sku, after: oldPrice, reason: "no live data" });
    } else {
      const rounded = roundPrice(live);
      nextEc2[sku] = rounded;
      if (Math.abs(rounded - oldPrice) > 1e-6) {
        ec2Diff.push({ action: "CHG", sku, before: oldPrice, after: rounded });
      } else {
        ec2Diff.push({ action: "KEEP", sku, after: rounded, reason: "unchanged" });
      }
    }
  }

  const nextRds: Record<string, number> = {};
  for (const [sku, oldPrice] of Object.entries(RDS_BASE_PRICES)) {
    // RDS fallback uses "db." prefix; CSV uses same prefix in Instance Type column
    const live = rdsLive.get(sku);
    if (live === undefined) {
      nextRds[sku] = oldPrice;
      rdsDiff.push({ action: "KEEP", sku, after: oldPrice, reason: "no live data" });
    } else {
      const rounded = roundPrice(live);
      nextRds[sku] = rounded;
      if (Math.abs(rounded - oldPrice) > 1e-6) {
        rdsDiff.push({ action: "CHG", sku, before: oldPrice, after: rounded });
      } else {
        rdsDiff.push({ action: "KEEP", sku, after: rounded, reason: "unchanged" });
      }
    }
  }

  // EBS: we do not refresh automatically because pricing is fixed per volume
  // type and the CSV parsing shape differs. Preserved as-is.
  const nextEbs: Record<string, number> = { ...EBS_BASE_PRICES };

  printDiff("AWS EC2", ec2Diff);
  printDiff("AWS RDS", rdsDiff);

  const ec2Ok = assertLiveCoverage(
    "AWS EC2",
    ec2Diff.filter((e) => e.reason !== "no live data").length,
    ec2Diff.length,
    `${AWS_BULK_BASE}/AmazonEC2`,
  );
  const rdsOk = assertLiveCoverage(
    "AWS RDS",
    rdsDiff.filter((e) => e.reason !== "no live data").length,
    rdsDiff.length,
    `${AWS_BULK_BASE}/AmazonRDS`,
  );
  if (!ec2Ok || !rdsOk) {
    console.error("  AWS metadata not stamped — refusing to certify unverified data as fresh.");
    return;
  }

  if (!WRITE_MODE) {
    console.log("  [report-only] AWS fallback table not written (pass --write to persist).");
    return;
  }

  rewriteAwsFallbackFile(nextEc2, nextRds, nextEbs);
  writeProviderMetadata(AWS_DATA_DIR, {
    source: AWS_BULK_BASE,
    sku_count:
      Object.keys(nextEc2).length + Object.keys(nextRds).length + Object.keys(nextEbs).length,
    curated_datasets: ["EBS_BASE_PRICES (src/pricing/aws/fallback-data.ts)"],
    sources: [sourceReceipts.get("aws-ec2")!, sourceReceipts.get("aws-rds")!],
  });
  console.log("  Wrote src/pricing/aws/fallback-data.ts and data/aws-pricing/metadata.json");
}

/**
 * Rewrite the EC2/RDS/EBS price maps in src/pricing/aws/fallback-data.ts in
 * place. Only the three exported const objects are replaced; the rest of the
 * file (ALB/NAT/EKS constants, region multiplier helper, size order array)
 * is preserved by surgical string splicing between anchor comments.
 */
function rewriteAwsFallbackFile(
  ec2: Record<string, number>,
  rds: Record<string, number>,
  ebs: Record<string, number>,
): void {
  const original = readFileSync(AWS_FALLBACK_PATH, "utf-8");
  const nextSrc = original
    .replace(
      /export const EC2_BASE_PRICES: Record<string, number> = \{[\s\S]*?\n\};\n/,
      formatConstBlock("EC2_BASE_PRICES", ec2),
    )
    .replace(
      /export const RDS_BASE_PRICES: Record<string, number> = \{[\s\S]*?\n\};\n/,
      formatConstBlock("RDS_BASE_PRICES", rds),
    )
    .replace(
      /export const EBS_BASE_PRICES: Record<string, number> = \{[\s\S]*?\n\};\n/,
      formatConstBlock("EBS_BASE_PRICES", ebs),
    );
  writeFileSync(AWS_FALLBACK_PATH, nextSrc);

  // Validate: re-import the rewritten module in a fresh subprocess to confirm
  // it still parses and exports the expected named bindings. If the regex
  // rewrite produced malformed TypeScript, restore the original and exit
  // non-zero so a bad refresh never gets committed.
  validateRewrittenModule(AWS_FALLBACK_PATH, original, [
    "EC2_BASE_PRICES",
    "RDS_BASE_PRICES",
    "EBS_BASE_PRICES",
  ]);
}

function formatConstBlock(name: string, map: Record<string, number>): string {
  // Identifier-safe keys emit unquoted; everything else is JSON-quoted. This
  // keeps diffs minimal against the original hand-edited files.
  const lines = Object.entries(map).map(([k, v]) => {
    const safe = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k);
    const key = safe ? k : JSON.stringify(k);
    return `  ${key}: ${v},`;
  });
  return `export const ${name}: Record<string, number> = {\n${lines.join("\n")}\n};\n`;
}

// ---------------------------------------------------------------------------
// Azure pricing — filtered Retail Prices API
// ---------------------------------------------------------------------------

interface AzurePriceItem {
  armSkuName: string;
  armRegionName: string;
  currencyCode: string;
  type: string;
  unitOfMeasure: string;
  retailPrice: number;
  unitPrice: number;
  productName: string;
  skuName: string;
  meterName: string;
  serviceName: string;
  effectiveStartDate?: string;
}

const AZURE_API = "https://prices.azure.com/api/retail/prices";
const AZURE_REGION = "eastus";

// Azure throttles this API from CI runners (HTTP 429, and requests that hang
// until the timeout). Failed requests are asked again after the first pass.
const AZURE_RETRY_ROUNDS = 2;
const AZURE_RETRY_PAUSE_MS = 30_000;
// The build, the tests and the upload of whatever did refresh still have to
// run after Azure, inside the job's time limit. A provider that hangs must not
// take the other two providers' delivery down with it, so all Azure requests
// share one budget, and a size still unanswered when it runs out is kept as
// unconfirmed. The budget stops new requests; one already under way can run
// to its own timeout and its retry waits (a few seconds) past the deadline.
const AZURE_BUDGET_MS = 8 * 60_000;
const AZURE_REQUEST_TIMEOUT_MS = 30_000;

function pause(ms: number): Promise<void> {
  // Same rule as fetchWithRetry: no real waiting under the test runner.
  if (process.env.NODE_ENV === "test" || process.env.VITEST) return Promise.resolve();
  return new Promise((done) => setTimeout(done, ms));
}

/** Null means the request failed; an empty list means Azure answered with nothing. */
async function azureQuery(filter: string, retries: number): Promise<AzurePriceItem[] | null> {
  try {
    const url = `${AZURE_API}?$filter=${encodeURIComponent(filter)}`;
    const resp = await fetchWithRetry(url, undefined, {
      maxRetries: retries,
      defaultTimeoutMs: AZURE_REQUEST_TIMEOUT_MS,
    });
    if (!resp.ok) return null;
    const body = await resp.text();
    const data = JSON.parse(body) as { Items: AzurePriceItem[]; NextPageLink?: string };
    // Do not certify a truncated result set without fetching its other pages.
    if (data.NextPageLink) throw new Error("Azure SKU query unexpectedly requires pagination");
    sourceReceipts.set(url, {
      url,
      retrieved_at: new Date().toISOString(),
      sha256: createHash("sha256").update(body).digest("hex"),
    });
    return data.Items ?? [];
  } catch {
    return null;
  }
}

/**
 * Convert a fallback table key (e.g. standard_d2s_v5) to the ARM SKU name
 * Azure's API expects (Standard_D2s_v5). The API filters armSkuName as an
 * exact, case-sensitive string: a name in the wrong case is not an error, it
 * is an empty result.
 *
 * That is what happened to the two GPU sizes. This function used to produce
 * Standard_Nc4as_t4_v3, Azure answered with zero items every week from October
 * 2026, and because 46 of 48 sizes still cleared the coverage floor the two
 * prices were kept and stamped as verified without ever being compared. The
 * canonical names are Standard_NC4as_T4_v3 and Standard_NC8as_T4_v3.
 */
export function vmKeyToArmSku(key: string): string {
  // standard_d2s_v5      -> Standard_D2s_v5
  // standard_nc4as_t4_v3 -> Standard_NC4as_T4_v3
  return key
    .split("_")
    .map((part, i) => {
      if (i === 0) return "Standard";
      if (/^v\d+$/.test(part)) return part; // version suffix: v3, v5, v6
      // Accelerator segment between the size and the version: T4, A10.
      if (/^[a-z]\d+$/.test(part)) return part.toUpperCase();
      // GPU families are two capitals (NC, ND, NG, NP, NV). Other families
      // capitalise the first letter only, and a second letter there is a
      // lower-case sub-family (Eb8as), so this cannot be applied to all.
      if (/^n[cdgpv]\d/.test(part)) return part.slice(0, 2).toUpperCase() + part.slice(2);
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join("_");
}

async function refreshAzureFallback(): Promise<void> {
  console.log("\nRefreshing Azure fallback table from Retail Prices API...");

  const vmDiff: DiffEntry[] = [];
  const nextVm: Record<string, number> = {};

  const vmFilter = (armSku: string) =>
    `serviceName eq 'Virtual Machines' and armRegionName eq '${AZURE_REGION}' and priceType eq 'Consumption' and armSkuName eq '${armSku}'`;
  const sourceUrl = (key: string) =>
    `${AZURE_API}?$filter=${encodeURIComponent(vmFilter(vmKeyToArmSku(key)))}`;
  const deadline = Date.now() + AZURE_BUDGET_MS;
  // Past the deadline nothing more is asked; the size stays unanswered.
  const ask = (key: string, retries: number) =>
    Date.now() < deadline
      ? azureQuery(vmFilter(vmKeyToArmSku(key)), retries)
      : Promise.resolve(null);
  const answers = new Map<string, AzurePriceItem[] | null>();
  for (const key of Object.keys(VM_BASE_PRICES)) {
    answers.set(key, await ask(key, 3));
  }
  // A request that failed says nothing about the price. Before settling for
  // the bundled value, wait for the throttle to clear and ask again. A size
  // Azure answered with no items is not retried: that answer will not change.
  for (let round = 0; round < AZURE_RETRY_ROUNDS; round++) {
    const failed = [...answers].filter(([, items]) => items === null).map(([key]) => key);
    if (failed.length === 0) break;
    if (Date.now() + AZURE_RETRY_PAUSE_MS >= deadline) {
      console.log(`  ${failed.length} Azure request(s) failed and no time is left to ask again`);
      break;
    }
    console.log(`  ${failed.length} Azure request(s) failed; asking again after a pause`);
    await pause(AZURE_RETRY_PAUSE_MS);
    // One attempt each: the pause was the backoff.
    for (const key of failed) answers.set(key, await ask(key, 0));
  }

  for (const [key, oldPrice] of Object.entries(VM_BASE_PRICES)) {
    const armSku = vmKeyToArmSku(key);
    // Linux (non-Windows) consumption price for exactly this size. The filter
    // asks for the size by name, but the answer is checked rather than
    // assumed, and it has to be one price: two sizes that happen to cost the
    // same (D2s_v4 and D2s_v5 both do) would otherwise confirm each other.
    const linux = (answers.get(key) ?? []).filter(
      (i) =>
        i.armSkuName === armSku &&
        // The query filters on these as well. They are read back because a
        // price for another region, in another currency or per another unit
        // can be the same number, and would confirm nothing about this entry.
        i.armRegionName === AZURE_REGION &&
        i.serviceName === "Virtual Machines" &&
        i.type === "Consumption" &&
        i.currencyCode === "USD" &&
        i.unitOfMeasure === "1 Hour" &&
        Number.isFinite(i.unitPrice) &&
        !i.productName.includes("Windows") &&
        !i.skuName.includes("Windows") &&
        !i.meterName.includes("Low Priority") &&
        !i.meterName.includes("Spot") &&
        i.unitPrice > 0,
    );
    // Compared as Azure sent them. Rounding first would let 0.09600 and
    // 0.09601 pass for one price.
    const offered = new Set(linux.map((i) => i.unitPrice));
    if (offered.size !== 1) {
      if (offered.size > 1) {
        console.log(`  ${armSku}: ${offered.size} different Linux prices returned; not confirmed`);
      }
      nextVm[key] = oldPrice;
      vmDiff.push({ action: "KEEP", sku: key, after: oldPrice, reason: "no live data" });
      continue;
    }
    const rounded = roundPrice(linux[0].unitPrice);
    const receipt = sourceReceipts.get(sourceUrl(key));
    if (receipt) receipt.source_vintage = linux[0].effectiveStartDate;
    nextVm[key] = rounded;
    if (Math.abs(rounded - oldPrice) > 1e-6) {
      vmDiff.push({ action: "CHG", sku: key, before: oldPrice, after: rounded });
    } else {
      vmDiff.push({ action: "KEEP", sku: key, after: rounded, reason: "unchanged" });
    }
  }

  // Disk & DB maps: preserved as-is (meter shape differs from VM consumption
  // rows and would require separate mappings per SKU). Kept stable for now.
  const nextDisk: Record<string, number> = { ...DISK_BASE_PRICES };
  const nextDb: Record<string, number> = { ...DB_BASE_PRICES };

  printDiff("Azure VMs", vmDiff);

  if (
    !assertLiveCoverage(
      "Azure VMs",
      vmDiff.filter((e) => e.reason !== "no live data").length,
      vmDiff.length,
      AZURE_API,
    )
  ) {
    console.error("  Azure metadata not stamped — refusing to certify unverified data as fresh.");
    return;
  }

  if (!WRITE_MODE) {
    console.log("  [report-only] Azure fallback table not written (pass --write to persist).");
    return;
  }

  rewriteAzureFallbackFile(nextVm, nextDisk, nextDb);
  writeProviderMetadata(AZURE_DATA_DIR, {
    source: AZURE_API,
    sku_count:
      Object.keys(nextVm).length + Object.keys(nextDisk).length + Object.keys(nextDb).length,
    curated_datasets: [
      "DISK_BASE_PRICES (src/pricing/azure/fallback-data.ts)",
      "DB_BASE_PRICES (src/pricing/azure/fallback-data.ts)",
    ],
    // In table order, not the order the answers arrived in. A size that was
    // throttled and answered on a later pass would otherwise move to the end
    // of the list, and a reordered source list reads as a changed one.
    sources: Object.keys(VM_BASE_PRICES)
      .map((key) => sourceReceipts.get(sourceUrl(key)))
      .filter((receipt) => receipt !== undefined),
  });
  console.log("  Wrote src/pricing/azure/fallback-data.ts and data/azure-pricing/metadata.json");
}

function rewriteAzureFallbackFile(
  vm: Record<string, number>,
  disk: Record<string, number>,
  db: Record<string, number>,
): void {
  const original = readFileSync(AZURE_FALLBACK_PATH, "utf-8");
  const nextSrc = original
    .replace(
      /export const VM_BASE_PRICES: Record<string, number> = \{[\s\S]*?\n\};\n/,
      formatConstBlock("VM_BASE_PRICES", vm),
    )
    .replace(
      /export const DISK_BASE_PRICES: Record<string, number> = \{[\s\S]*?\n\};\n/,
      formatConstBlock("DISK_BASE_PRICES", disk),
    )
    .replace(
      /export const DB_BASE_PRICES: Record<string, number> = \{[\s\S]*?\n\};\n/,
      formatConstBlock("DB_BASE_PRICES", db),
    );
  writeFileSync(AZURE_FALLBACK_PATH, nextSrc);

  validateRewrittenModule(AZURE_FALLBACK_PATH, original, [
    "VM_BASE_PRICES",
    "DISK_BASE_PRICES",
    "DB_BASE_PRICES",
  ]);
}

/**
 * Validate that a freshly-rewritten fallback-data module still compiles and
 * exports the expected named bindings by `import()`-ing it through a tsx
 * subprocess. If the import fails (parse error, missing export, etc.) the
 * original content is restored on disk and the script exits non-zero so the
 * bad refresh is never committed.
 */
function validateRewrittenModule(
  modulePath: string,
  originalContent: string,
  expectedExports: string[],
): void {
  const probe = `
    import(${JSON.stringify(modulePath)}).then((m) => {
      const missing = ${JSON.stringify(expectedExports)}.filter((k) => m[k] === undefined);
      if (missing.length > 0) {
        console.error("MISSING_EXPORTS:" + missing.join(","));
        process.exit(2);
      }
      process.exit(0);
    }).catch((err) => {
      console.error("IMPORT_FAILED:" + (err && err.stack ? err.stack : String(err)));
      process.exit(3);
    });
  `;

  const result = spawnSync("npx", ["--yes", "tsx", "--eval", probe], {
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  });

  if (result.status !== 0) {
    // Restore the pre-write content so the working tree is left clean.
    writeFileSync(modulePath, originalContent);
    console.error(
      `\nERROR: rewritten ${modulePath} failed to import; restoring original.\n` +
        `  stderr: ${result.stderr ?? ""}\n` +
        `  stdout: ${result.stdout ?? ""}`,
    );
    throw new Error("Rewritten fallback module failed validation");
  }
}

// ---------------------------------------------------------------------------
// Provider metadata writer
// ---------------------------------------------------------------------------

/**
 * Write a provider's metadata.json.
 *
 * Two dates, because one was doing the work of two and doing it badly:
 *
 *   last_updated  — the vintage of the numbers. For AWS and Azure the refresh
 *                   re-reads every SKU from the live API, so "today" genuinely
 *                   means "confirmed against upstream today". For GCP the source
 *                   is a weekly snapshot that carries its own generation stamp,
 *                   so we record that stamp instead of pretending we checked.
 *   last_verified — the last time the refresh loop completed for this provider.
 *
 * `curated_datasets` names files in the directory that no automation touches.
 * They used to be silently re-certified as fresh by this stamp; naming them
 * makes the gap visible to check-freshness.ts instead.
 */
function writeProviderMetadata(
  dir: string,
  extra: {
    source: string;
    sku_count: number;
    last_updated?: string;
    curated_datasets?: string[];
    sources: SourceReceipt[];
    generated_at?: string;
    generator?: string;
    generator_inputs?: Record<string, string>;
  },
): void {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const today = new Date().toISOString().split("T")[0];
  if (extra.sources.some((receipt) => !receipt)) {
    throw new Error("Cannot verify pricing without completed source retrievals");
  }
  const curated = extra.curated_datasets ?? [];
  const meta = {
    last_updated: extra.last_updated ?? today,
    last_verified: today,
    verified_at: new Date().toISOString(),
    sources: extra.sources,
    refresh_policy: "automated",
    source: extra.source,
    sku_count: extra.sku_count,
    refresh_script_version: REFRESH_SCRIPT_VERSION,
    currency: "USD",
    ...(extra.generated_at ? { generated_at: extra.generated_at } : {}),
    ...(extra.generator ? { generator: extra.generator } : {}),
    ...(extra.generator_inputs ? { generator_inputs: extra.generator_inputs } : {}),
    ...(curated.length > 0 ? { curated_datasets: curated } : {}),
    notes: "Written by scripts/refresh-pricing.ts --write",
  };
  writeFileSync(resolve(dir, "metadata.json"), JSON.stringify(meta, null, 2) + "\n");
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export async function main() {
  refreshFailures.length = 0;
  unconfirmedPrices.length = 0;
  changedPrices = 0;
  sourceReceipts.clear();
  console.log(`=== CloudCostMCP Pricing Refresh — ${new Date().toISOString().split("T")[0]} ===`);
  console.log(`Mode: ${WRITE_MODE ? "WRITE" : "report-only"}\n`);

  await refreshGcpPricing();
  await refreshAwsFallback();
  await refreshAzureFallback();

  console.log("\n=== Done ===");
  if (!WRITE_MODE) {
    console.log("Re-run with --write to persist changes.");
  }
  console.log(`Prices kept without live confirmation: ${unconfirmedPrices.length}`);
  console.log(`Prices added or changed: ${changedPrices}`);
  if (process.env.REFRESH_RECEIPT) {
    writeFileSync(
      process.env.REFRESH_RECEIPT,
      JSON.stringify(
        {
          failures: refreshFailures.length,
          unverified: unconfirmedPrices.length,
          changed: changedPrices,
          unverified_skus: unconfirmedPrices,
        },
        null,
        2,
      ) + "\n",
    );
  }

  if (refreshFailures.length > 0) {
    console.error("\n=== REFRESH FAILURES ===");
    for (const failure of refreshFailures) {
      console.error(`  - ${failure}`);
    }
    console.error(
      "One or more providers could not be refreshed; their bundled data is stale. " +
        "Successful providers were still written.",
    );
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error("Fatal error:", err);
    process.exitCode = 1;
  });
}
