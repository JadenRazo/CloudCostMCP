import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import {
  MAX_COMMITS,
  METADATA_FILES,
  PRICING_INPUT_PREFIXES,
  apply,
  confirmAndApply,
  deliveryStamp,
  evaluate,
  mergeDecision,
  metadataChangeProblems,
} from "../../../scripts/refresh-merge.mjs";
import { REFRESH_BRANCH } from "../../../scripts/refresh-delivery.mjs";

type Json = Record<string, unknown>;
type Metadata = Json & { sources: Json[] };
type Step = {
  id?: string;
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
};
type Job = {
  name?: string;
  if?: string;
  uses?: string;
  permissions?: Record<string, string>;
  outputs?: Record<string, string>;
  steps?: Step[];
};

const REPOSITORY = "JadenRazo/CloudCostMCP";
// The refresh commit the deliver job pushed. Until a catch-up merge, it is the head.
const HEAD_SHA = "4c1d9e7a2b8f3605d1e4a7c9b2f8e3d6a5c0b917";
// Main when the refresh checked it out, and still main unless a test moves it.
const BASE_SHA = "9a3f6c2e8b1d4709e5c2a8f1b6d3e9c4a7f0d251";
const OTHER_SHA = "0b7e2d9c4a1f8e3b6d5c2a9f0e7b4d1c8a3f6e52";
// The branch head before this week's delivery replaced it.
const PREVIOUS_SHA = "e9c4a1f6d3b8072c5e9a4f1d6b3c8e2a7f5d0b16";
// Catch-up merges of main into the branch, and main after each one.
const MERGE1_SHA = "5e8a1c3f7b2d9046e1a8c5f3b7d2e9a4c6f1b083";
const MERGE2_SHA = "a7c2e9f4b1d8360e5a2c9f7b4d1e8a3c6f0b2d75";
const MERGE3_SHA = "c3f8b5e2a9d6147f0c3b8e5a2d9f6c1b4e7a0d58";
const MAIN1_SHA = "1f6b3d8a5c2e9047b6d3a8f1c5e2b9d4a7c0e369";
const MAIN2_SHA = "d2a9c6f3b8e1504a7c2f9b6d3e8a1c5f4b7e0a92";
const MAIN3_SHA = "7d4a1e8b5c2f9063d7a4e1b8c5f2a9d6e3b0c147";
const MERGED_SHA = "6b3e8d1a4f7c2095e8b1d4a7f3c6e9b2d5a8c041";
const APP_SLUG = "cloudcost-pricing";
const APP_LOGIN = `${APP_SLUG}[bot]`;
const REFRESH_WORKFLOW_ID = 261469346;
const RUN_ID = 49199999999;

// One coherent refresh: the run is created, the providers are read and
// verified (the metadata fixtures below), the deliver job commits and pushes,
// the run finishes, pull-request CI starts, and the controller decides.
const RUN_CREATED = "2026-12-14T12:17:05Z";
const DELIVERED = "2026-12-14T12:41:30Z";
const PUSHED = "2026-12-14T12:41:33Z";
const RUN_UPDATED = "2026-12-14T12:41:52Z";
const CI_CREATED = "2026-12-14T12:42:10Z";
const NOW = Date.parse("2026-12-14T13:00:00Z");
const scope = { repository: REPOSITORY, defaultBranch: "main", now: NOW };

const AWS = "data/aws-pricing/metadata.json";
const AZURE = "data/azure-pricing/metadata.json";
const GCP = "data/gcp-pricing/metadata.json";

// Shapes copied from the committed data/*-pricing/metadata.json files (the
// December 8 refresh) and the values a refresh one week later would write.
const awsBase: Metadata = {
  last_updated: "2026-12-08",
  last_verified: "2026-12-08",
  verified_at: "2026-12-08T02:08:32.235Z",
  sources: [
    {
      url: "https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonEC2/current/us-east-1/index.csv",
      retrieved_at: "2026-12-08T02:08:31.612Z",
      sha256: "234b46144dd89e11b78933d2f6b0eff22c1908b1d338efb80ceb05557ac141f3",
      source_vintage: "2026-12-07T19:42:34Z",
    },
    {
      url: "https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonRDS/current/us-east-1/index.csv",
      retrieved_at: "2026-12-08T02:08:31.915Z",
      sha256: "d0c815bce266e2a365ab5e42cb8462c71480c2888eb3bdd0102715df8adbef98",
      source_vintage: "2026-12-07T23:57:30Z",
    },
  ],
  refresh_policy: "automated",
  source: "https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws",
  sku_count: 142,
  refresh_script_version: "4.0.0",
  currency: "USD",
  curated_datasets: ["EBS_BASE_PRICES (src/pricing/aws/fallback-data.ts)"],
  notes: "Written by scripts/refresh-pricing.ts --write",
};

const awsHead: Metadata = {
  ...awsBase,
  last_updated: "2026-12-14",
  last_verified: "2026-12-14",
  verified_at: "2026-12-14T12:30:12.345Z",
  sources: [
    {
      ...awsBase.sources[0],
      retrieved_at: "2026-12-14T12:29:40.101Z",
      sha256: "7d0f1c55e2a94b3c8e61f4a2d9b07c3e5a18f62d4c9b0e7a3f15d82c6b4e9a01",
      source_vintage: "2026-12-13T18:11:02Z",
    },
    {
      ...awsBase.sources[1],
      retrieved_at: "2026-12-14T12:29:40.522Z",
      sha256: "e3b9a27c41d08f5e6c2b7a9d0f4e1c83b5a6d9f20e7c4b1a8d3f6e9c2b5a7d40",
      source_vintage: "2026-12-13T21:40:15Z",
    },
  ],
};

const azureSource = (sku: string) =>
  "https://prices.azure.com/api/retail/prices?$filter=serviceName%20eq%20'Virtual%20Machines'" +
  `%20and%20armRegionName%20eq%20'eastus'%20and%20priceType%20eq%20'Consumption'%20and%20armSkuName%20eq%20'${sku}'`;

// What the Retail Prices API returns for a size it does not know. It compares
// armSkuName as an exact string, so a size named in the wrong case gets this
// too. Its digest is the one the refresh recorded for the two GPU sizes from
// October 2026, while it asked for them as Standard_Nc4as_t4_v3 and
// Standard_Nc8as_t4_v3.
const AZURE_EMPTY =
  '{"BillingCurrency":"USD","CustomerEntityId":"Default","CustomerEntityType":"Retail","Items":[],"NextPageLink":null,"Count":0}';
const AZURE_EMPTY_SHA = createHash("sha256").update(AZURE_EMPTY).digest("hex");

// On a clean run every Azure size answers with a price, and the refresh
// records that price's effective date as source_vintage. Only an empty answer
// leaves a source without one.
const azureBase: Metadata = {
  last_updated: "2026-12-08",
  last_verified: "2026-12-08",
  verified_at: "2026-12-08T02:11:04.818Z",
  sources: [
    {
      url: azureSource("Standard_B1s"),
      retrieved_at: "2026-12-08T02:08:35.449Z",
      sha256: "0fe1d6c788b545e54c20ef048a80fca62faeb02454b0f2a5db08efa32edd8a5c",
      source_vintage: "2025-10-01T00:00:00Z",
    },
    {
      url: azureSource("Standard_NC4as_T4_v3"),
      retrieved_at: "2026-12-08T02:10:22.909Z",
      sha256: "4e7a1c9d3b6f02e85a1d7c4b9e3f6a0d2c8b5e1f7a4d9c3b6e0f2a8d5c1b7e94",
      source_vintage: "2024-11-01T00:00:00Z",
    },
  ],
  refresh_policy: "automated",
  source: "https://prices.azure.com/api/retail/prices",
  sku_count: 70,
  refresh_script_version: "4.0.0",
  currency: "USD",
  curated_datasets: [
    "DISK_BASE_PRICES (src/pricing/azure/fallback-data.ts)",
    "DB_BASE_PRICES (src/pricing/azure/fallback-data.ts)",
  ],
  notes: "Written by scripts/refresh-pricing.ts --write",
};

const azureHead: Metadata = {
  ...azureBase,
  last_updated: "2026-12-14",
  last_verified: "2026-12-14",
  verified_at: "2026-12-14T12:33:51.204Z",
  sources: [
    { ...azureBase.sources[0], retrieved_at: "2026-12-14T12:30:58.316Z" },
    { ...azureBase.sources[1], retrieved_at: "2026-12-14T12:32:47.090Z" },
  ],
};

const gcpBase: Metadata = {
  last_updated: "2026-12-08",
  last_verified: "2026-12-08",
  verified_at: "2026-12-08T02:08:28.415Z",
  sources: [
    {
      url: "https://cloudbilling.googleapis.com/v1/services/6F81-5844-456A/skus",
      retrieved_at: "2026-12-08T02:08:28.177Z",
      sha256: "602e06cc8c26c85098ae4b16f8370e7416f1f214f6a9cfe029c78abde5649864",
      source_vintage: "2026-12-07T08:00:00.000Z",
      pages: 34,
      sku_count: 33721,
    },
    {
      url: "https://cloudbilling.googleapis.com/v1/services/95FF-2EF5-5EA1/skus",
      retrieved_at: "2026-12-08T02:08:28.392Z",
      sha256: "31f9bd500f0f644327f552891b1f79763a2358ff72c3fc0a4bc0301b77b38f12",
      source_vintage: "2026-12-07T08:00:00.000Z",
      pages: 2,
      sku_count: 1233,
    },
  ],
  refresh_policy: "automated",
  source: "Google Cloud Billing Catalog API, generated by CloudCostMCP",
  sku_count: 3251,
  refresh_script_version: "4.0.0",
  currency: "USD",
  generated_at: "2026-12-08T02:08:28.410Z",
  generator: "CloudCostMCP/gcp-catalog@1",
  generator_inputs: {
    mapping_sha256: "e07da5543ebde8e89dc6485494117425c68a02b12ab0c0409e8152ea7d6b3c51",
    machines_sha256: "1c93101b338e6bb577324181337b90d8da8034df67938e689f65e282b92c2a14",
    upstream_revision: "ac8edd2734343d1f43a759694c7a3569cea6931f",
  },
  curated_datasets: ["cloud-sql.json"],
  notes: "Written by scripts/refresh-pricing.ts --write",
};

const gcpHead: Metadata = {
  ...gcpBase,
  last_updated: "2026-12-14",
  last_verified: "2026-12-14",
  verified_at: "2026-12-14T12:28:51.031Z",
  generated_at: "2026-12-14T12:28:51.020Z",
  sources: [
    {
      ...gcpBase.sources[0],
      retrieved_at: "2026-12-14T12:28:50.402Z",
      sha256: "9f2c4e71a0b85d36e1c7f4a29b0d83e5c6a1f7b42d9e0c58a3b6f1d74e2c9a05",
      source_vintage: "2026-12-14T08:00:00.000Z",
      pages: 35,
      sku_count: 33790,
    },
    {
      ...gcpBase.sources[1],
      retrieved_at: "2026-12-14T12:28:50.977Z",
      sha256: "c84a1e6f3d9b207e5a1c8f4d6b3e90a2f7c5d18e4b6a3c9f0d2e7b15a8c4f36d",
      source_vintage: "2026-12-14T08:00:00.000Z",
      pages: 2,
      sku_count: 1236,
    },
  ],
};

function changed(meta: Metadata, change: (copy: Metadata) => void): Metadata {
  const copy = structuredClone(meta);
  change(copy);
  return copy;
}

describe("metadata re-verification rules", () => {
  it("allows exactly the three provider metadata files", () => {
    expect(METADATA_FILES).toEqual([AWS, AZURE, GCP]);
  });

  it.each([
    ["aws", awsBase, awsHead],
    ["azure", azureBase, azureHead],
    ["gcp", gcpBase, gcpHead],
  ])("accepts a genuine %s re-verification", (_label, base, head) => {
    expect(metadataChangeProblems(base, head, { now: NOW })).toEqual([]);
  });

  it("describes a clean Azure run: every size answered under its exact name", () => {
    expect(AZURE_EMPTY_SHA).toBe(
      "d05e6f94eecce83d548e0b39f3f76ef094c8653c0b9747f93828be4ad6134691",
    );
    for (const meta of [azureBase, azureHead]) {
      for (const source of meta.sources) {
        expect(source.sha256).not.toBe(AZURE_EMPTY_SHA);
        expect(source).toHaveProperty("source_vintage");
        expect(String(source.url)).toMatch(/armSkuName%20eq%20'Standard_(B1s|NC4as_T4_v3)'$/);
      }
    }
  });

  it("leaves the first refresh after the Azure size names were corrected for the owner", () => {
    // Main still records the miscased request and the empty answer it got.
    const before = changed(azureBase, (m) => {
      m.sources[1] = {
        url: azureSource("Standard_Nc4as_t4_v3"),
        retrieved_at: "2026-12-08T02:10:22.909Z",
        sha256: AZURE_EMPTY_SHA,
      };
    });
    expect(metadataChangeProblems(before, azureHead, { now: NOW })).toEqual([
      "sources[1] keys changed",
      "sources[1].url changed",
    ]);
  });

  it("accepts a source that carries no source_vintage at either commit", () => {
    const strip = (m: Metadata) => {
      delete m.sources[0].source_vintage;
    };
    expect(
      metadataChangeProblems(changed(awsBase, strip), changed(awsHead, strip), { now: NOW }),
    ).toEqual([]);
  });

  it("accepts GCP page and SKU counts that move while the bundled price count stays", () => {
    expect(gcpHead.sku_count).toBe(gcpBase.sku_count);
    expect(gcpHead.sources[0].pages).not.toBe(gcpBase.sources[0].pages);
    expect(gcpHead.sources[1].sku_count).not.toBe(gcpBase.sources[1].sku_count);
    expect(Date.parse(String(gcpHead.generated_at))).toBeGreaterThan(
      Date.parse(String(gcpBase.generated_at)),
    );
    expect(metadataChangeProblems(gcpBase, gcpHead, { now: NOW })).toEqual([]);
  });

  it.each<[string, Metadata, Metadata, (copy: Metadata) => void, string]>([
    ["the bundled sku_count", awsBase, awsHead, (m) => (m.sku_count = 143), "sku_count changed"],
    [
      "refresh_policy automated to curated",
      awsBase,
      awsHead,
      (m) => (m.refresh_policy = "curated"),
      "refresh_policy changed",
    ],
    [
      "curated_datasets",
      azureBase,
      azureHead,
      (m) => (m.curated_datasets = ["DISK_BASE_PRICES (src/pricing/azure/fallback-data.ts)"]),
      "curated_datasets changed",
    ],
    [
      "generator_inputs",
      gcpBase,
      gcpHead,
      (m) => ((m.generator_inputs as Json).upstream_revision = OTHER_SHA),
      "generator_inputs changed",
    ],
    ["source", awsBase, awsHead, (m) => (m.source = "https://example.com/aws"), "source changed"],
    ["currency", awsBase, awsHead, (m) => (m.currency = "EUR"), "currency changed"],
    ["notes", awsBase, awsHead, (m) => (m.notes = "edited by hand"), "notes changed"],
    [
      "refresh_script_version",
      awsBase,
      awsHead,
      (m) => (m.refresh_script_version = "4.0.1"),
      "refresh_script_version changed",
    ],
    ["generator", gcpBase, gcpHead, (m) => (m.generator = "other@2"), "generator changed"],
  ])("reports a changed %s", (_label, base, head, change, problem) => {
    expect(metadataChangeProblems(base, changed(head, change), { now: NOW })).toContain(problem);
  });

  it("reports an added, a removed and a reordered top-level key", () => {
    const keys = "top-level keys were added, removed or reordered";
    const added = changed(awsHead, (m) => (m.price_override = { "t3.micro": 0 }));
    const removed = changed(awsHead, (m) => delete m.curated_datasets);
    const reordered = Object.fromEntries(Object.entries(awsHead).reverse()) as Metadata;
    expect(metadataChangeProblems(awsBase, added, { now: NOW })).toEqual([keys]);
    expect(metadataChangeProblems(awsBase, removed, { now: NOW })).toEqual([
      keys,
      "curated_datasets changed",
    ]);
    expect(metadataChangeProblems(awsBase, reordered, { now: NOW })).toEqual([keys]);
  });

  it("reports a changed source URL, an added or removed source and an extra source key", () => {
    const url = changed(awsHead, (m) => (m.sources[1].url = "https://example.com/index.csv"));
    expect(metadataChangeProblems(awsBase, url, { now: NOW })).toEqual(["sources[1].url changed"]);

    const added = changed(awsHead, (m) =>
      m.sources.push({ ...m.sources[0], url: "https://example.com/extra.csv" }),
    );
    const removed = changed(awsHead, (m) => m.sources.pop());
    for (const head of [added, removed]) {
      expect(metadataChangeProblems(awsBase, head, { now: NOW })).toEqual([
        "the number of sources changed",
      ]);
    }

    const extra = changed(gcpHead, (m) => (m.sources[0].unit_price = 0.0104));
    expect(metadataChangeProblems(gcpBase, extra, { now: NOW })).toEqual([
      "sources[0] keys changed",
    ]);
  });

  it("reports a reordered source list as changed sources", () => {
    const swapped = changed(awsHead, (m) => m.sources.reverse());
    expect(metadataChangeProblems(awsBase, swapped, { now: NOW })).toEqual(
      expect.arrayContaining(["sources[0].url changed", "sources[1].url changed"]),
    );
  });

  it.each<[string, (copy: Metadata) => void, string, number?]>([
    [
      "last_verified equal to the base",
      (m) => (m.last_verified = "2026-12-08"),
      "last_verified does not advance",
    ],
    [
      "last_verified earlier than the base",
      (m) => (m.last_verified = "2026-12-01"),
      "last_verified does not advance",
    ],
    [
      "last_verified in the future",
      (m) => (m.last_verified = "2026-12-15"),
      "last_verified is in the future",
    ],
    [
      "an impossible last_verified",
      (m) => (m.last_verified = "2026-13-45"),
      "last_verified is not a calendar day",
    ],
    [
      "last_verified on February 30",
      (m) => (m.last_verified = "2026-02-30"),
      "last_verified is not a calendar day",
    ],
    [
      "a non-string last_verified",
      (m) => (m.last_verified = 20261214),
      "last_verified is not a calendar day",
    ],
    [
      "an impossible last_updated",
      (m) => (m.last_updated = "2026-13-45"),
      "last_updated is not a calendar day",
    ],
    [
      "last_updated moving backwards",
      (m) => (m.last_updated = "2026-12-01"),
      "last_updated moves backwards",
    ],
    [
      "last_updated later than last_verified",
      (m) => (m.last_updated = "2026-12-15"),
      "last_updated is later than last_verified",
      Date.parse("2026-12-16T00:00:00Z"),
    ],
    [
      "verified_at the day before last_verified",
      (m) => (m.verified_at = "2026-12-13T23:59:00.000Z"),
      "verified_at is not on the last_verified day",
    ],
    [
      "verified_at the day after last_verified",
      (m) => (m.verified_at = "2026-12-15T06:00:00.000Z"),
      "verified_at is not on the last_verified day",
      Date.parse("2026-12-16T00:00:00Z"),
    ],
    [
      "verified_at in the future",
      (m) => (m.verified_at = "2026-12-14T13:30:00.000Z"),
      "verified_at is in the future",
    ],
    [
      "verified_at with an offset instead of Z",
      (m) => (m.verified_at = "2026-12-14T12:30:12+00:00"),
      "verified_at is not a UTC timestamp",
    ],
    [
      "retrieved_at equal to the base",
      (m) => (m.sources[0].retrieved_at = awsBase.sources[0].retrieved_at),
      "sources[0].retrieved_at does not advance",
    ],
    [
      "retrieved_at earlier than the base",
      (m) => (m.sources[1].retrieved_at = "2026-12-01T00:00:00Z"),
      "sources[1].retrieved_at does not advance",
    ],
    [
      "retrieved_at in the future",
      (m) => (m.sources[0].retrieved_at = "2026-12-14T14:00:00Z"),
      "sources[0].retrieved_at is in the future",
    ],
    [
      "retrieved_at without a time",
      (m) => (m.sources[0].retrieved_at = "2026-12-14"),
      "sources[0].retrieved_at is not a UTC timestamp",
    ],
    [
      "an upper-case sha256",
      (m) => (m.sources[0].sha256 = String(m.sources[0].sha256).toUpperCase()),
      "sources[0].sha256 is not a SHA-256 digest",
    ],
    [
      "a 63-character sha256",
      (m) => (m.sources[0].sha256 = String(m.sources[0].sha256).slice(1)),
      "sources[0].sha256 is not a SHA-256 digest",
    ],
    [
      "a non-hex sha256",
      (m) => (m.sources[0].sha256 = "z".repeat(64)),
      "sources[0].sha256 is not a SHA-256 digest",
    ],
    [
      "source_vintage in the future",
      (m) => (m.sources[0].source_vintage = "2026-12-20T00:00:00Z"),
      "sources[0].source_vintage is in the future",
    ],
    [
      "an unparseable source_vintage",
      (m) => (m.sources[0].source_vintage = "last tuesday"),
      "sources[0].source_vintage is not a UTC timestamp",
    ],
    [
      "a non-string source_vintage",
      (m) => (m.sources[0].source_vintage = Date.parse("2026-12-13T00:00:00Z")),
      "sources[0].source_vintage is not a UTC timestamp",
    ],
  ])("reports %s", (_label, change, problem, now = NOW) => {
    expect(metadataChangeProblems(awsBase, changed(awsHead, change), { now })).toContain(problem);
  });

  it.each([0, -1, 34.5, "35", null])("reports GCP pages or sku_count of %s", (count) => {
    const pages = changed(gcpHead, (m) => (m.sources[0].pages = count));
    const skus = changed(gcpHead, (m) => (m.sources[1].sku_count = count));
    expect(metadataChangeProblems(gcpBase, pages, { now: NOW })).toEqual([
      "sources[0].pages is not a positive integer",
    ]);
    expect(metadataChangeProblems(gcpBase, skus, { now: NOW })).toEqual([
      "sources[1].sku_count is not a positive integer",
    ]);
  });

  it.each([
    ["generated_at moving backwards", "2026-12-01T00:00:00.000Z", "generated_at moves backwards"],
    ["generated_at in the future", "2026-12-14T14:00:00.000Z", "generated_at is in the future"],
    ["generated_at without Z", "2026-12-14T12:28:51", "generated_at is not a UTC timestamp"],
  ])("reports %s", (_label, generated, problem) => {
    const head = changed(gcpHead, (m) => (m.generated_at = generated));
    expect(metadataChangeProblems(gcpBase, head, { now: NOW })).toEqual([problem]);
  });

  it.each<[string, Metadata, Metadata, (copy: Metadata) => void, string]>([
    [
      "a verified_at on November 31",
      awsBase,
      awsHead,
      (m) => (m.verified_at = "2026-11-31T12:30:12.345Z"),
      "verified_at is not a UTC timestamp",
    ],
    [
      "a retrieved_at on February 30",
      awsBase,
      awsHead,
      (m) => (m.sources[0].retrieved_at = "2026-02-30T10:00:00Z"),
      "sources[0].retrieved_at is not a UTC timestamp",
    ],
    [
      "a retrieved_at at 24:00",
      awsBase,
      awsHead,
      (m) => (m.sources[0].retrieved_at = "2026-12-13T24:00:00Z"),
      "sources[0].retrieved_at is not a UTC timestamp",
    ],
    [
      "a generated_at on November 31",
      gcpBase,
      gcpHead,
      (m) => (m.generated_at = "2026-11-31T12:28:51.020Z"),
      "generated_at is not a UTC timestamp",
    ],
    [
      "a source_vintage on February 30",
      awsBase,
      awsHead,
      (m) => (m.sources[0].source_vintage = "2026-02-30T10:00:00Z"),
      "sources[0].source_vintage is not a UTC timestamp",
    ],
  ])(
    "rejects %s, which the date parser would roll into another day",
    (_label, base, head, change, problem) => {
      expect(metadataChangeProblems(base, changed(head, change), { now: NOW })).toContain(problem);
    },
  );

  it.each([
    "1",
    "December 1",
    "2026-12-07",
    "2026-12-07T19:42:34+00:00",
    "2026-12-07 19:42:34Z",
    "2026-12-07T19:42Z",
  ])("rejects the source_vintage %s as not a strict UTC timestamp", (vintage) => {
    const head = changed(awsHead, (m) => (m.sources[0].source_vintage = vintage));
    expect(metadataChangeProblems(awsBase, head, { now: NOW })).toEqual([
      "sources[0].source_vintage is not a UTC timestamp",
    ]);
  });

  it.each(["2025-10-01T00:00:00Z", "2026-12-07T08:00:00.000Z", "2026-12-13T19:42:34Z"])(
    "accepts the source_vintage %s in the form providers publish",
    (vintage) => {
      const head = changed(awsHead, (m) => (m.sources[0].source_vintage = vintage));
      expect(metadataChangeProblems(awsBase, head, { now: NOW })).toEqual([]);
    },
  );

  it.each<[string, Metadata, Metadata, string]>([
    [
      "base last_updated is null",
      { ...awsBase, last_updated: null },
      awsHead,
      "last_updated moves backwards",
    ],
    [
      "base last_updated is not a day",
      { ...awsBase, last_updated: "garbage" },
      awsHead,
      "last_updated moves backwards",
    ],
    [
      "base last_verified is not a day",
      { ...awsBase, last_verified: "garbage" },
      awsHead,
      "last_verified does not advance",
    ],
    [
      "base generated_at is not an instant",
      { ...gcpBase, generated_at: "garbage" },
      gcpHead,
      "generated_at moves backwards",
    ],
    [
      "base generated_at is a date only",
      { ...gcpBase, generated_at: "2026-12-08" },
      gcpHead,
      "generated_at moves backwards",
    ],
  ])("refuses when the %s, rather than skipping the comparison", (_label, base, head, problem) => {
    expect(metadataChangeProblems(base, head, { now: NOW })).toEqual([problem]);
  });

  it("refuses a generated_at more than 5 minutes after verified_at", () => {
    // gcpHead.verified_at is 2026-12-14T12:28:51.031Z.
    const edge = changed(gcpHead, (m) => (m.generated_at = "2026-12-14T12:33:51.031Z"));
    const late = changed(gcpHead, (m) => (m.generated_at = "2026-12-14T12:33:51.032Z"));
    expect(metadataChangeProblems(gcpBase, edge, { now: NOW })).toEqual([]);
    expect(metadataChangeProblems(gcpBase, late, { now: NOW })).toEqual([
      "generated_at is later than verified_at",
    ]);
  });

  it.each<[string, string, string[]]>([
    ["5 minutes after verified_at", "2026-12-14T12:35:12.345Z", []],
    [
      "just over 5 minutes after verified_at",
      "2026-12-14T12:35:12.346Z",
      ["sources[0].retrieved_at is not from the verified refresh"],
    ],
    ["one day before verified_at", "2026-12-13T12:30:12.345Z", []],
    [
      "just over one day before verified_at",
      "2026-12-13T12:30:12.344Z",
      ["sources[0].retrieved_at is not from the verified refresh"],
    ],
  ])("judges a retrieved_at %s", (_label, retrieved, problems) => {
    // awsHead.verified_at is 2026-12-14T12:30:12.345Z.
    const head = changed(awsHead, (m) => (m.sources[0].retrieved_at = retrieved));
    expect(metadataChangeProblems(awsBase, head, { now: NOW })).toEqual(problems);
  });

  it("keeps every fixture's retrieval inside the day before its verification", () => {
    for (const head of [awsHead, azureHead, gcpHead]) {
      const verifiedAt = Date.parse(String(head.verified_at));
      for (const source of head.sources) {
        const retrieved = Date.parse(String(source.retrieved_at));
        expect(retrieved).toBeLessThanOrEqual(verifiedAt);
        expect(retrieved).toBeGreaterThanOrEqual(verifiedAt - 86_400_000);
      }
    }
  });

  it("keeps the fixtures in the order a real run writes them", () => {
    const created = Date.parse(RUN_CREATED);
    for (const head of [awsHead, azureHead, gcpHead]) {
      const verified = Date.parse(String(head.verified_at));
      const retrieved = head.sources.map((source) => Date.parse(String(source.retrieved_at)));
      for (const at of retrieved) {
        expect(at).toBeGreaterThan(created);
        expect(at).toBeLessThanOrEqual(verified);
      }
      if ("generated_at" in head) {
        const generated = Date.parse(String(head.generated_at));
        expect(Math.max(...retrieved)).toBeLessThanOrEqual(generated);
        expect(generated).toBeLessThanOrEqual(verified);
      }
      expect(verified).toBeLessThan(Date.parse(DELIVERED));
    }
    const after = [DELIVERED, PUSHED, RUN_UPDATED, CI_CREATED].map((at) => Date.parse(at));
    expect([...after].sort((a, b) => a - b)).toEqual(after);
    expect(after.at(-1)).toBeLessThan(NOW);
  });

  it("gives calendar days no clock allowance", () => {
    // AWS verified 30 seconds after midnight UTC on December 15.
    const tomorrow = changed(awsHead, (m) => {
      m.last_verified = "2026-12-15";
      m.last_updated = "2026-12-15";
      m.verified_at = "2026-12-15T00:00:30.000Z";
    });
    const minuteBefore = Date.parse("2026-12-14T23:59:00Z");
    expect(metadataChangeProblems(awsBase, tomorrow, { now: minuteBefore })).toEqual([
      "last_verified is in the future",
      "last_updated is in the future",
    ]);
    const midnight = Date.parse("2026-12-15T00:00:00Z");
    expect(metadataChangeProblems(awsBase, tomorrow, { now: midnight })).toEqual([]);
    const updatedTomorrow = changed(awsHead, (m) => (m.last_updated = "2026-12-15"));
    expect(metadataChangeProblems(awsBase, updatedTomorrow, { now: minuteBefore })).toEqual([
      "last_updated is in the future",
      "last_updated is later than last_verified",
    ]);
  });

  describe("inside the refresh run", () => {
    // From 5 minutes before the run was created to 5 minutes after the
    // refresh commit (RUN_CREATED and DELIVERED).
    const window = {
      from: Date.parse("2026-12-14T12:12:05Z"),
      to: Date.parse("2026-12-14T12:46:30Z"),
    };
    const judge = (base: Metadata, head: Metadata) =>
      metadataChangeProblems(base, head, { now: NOW, window });

    it.each([
      ["aws", awsBase, awsHead],
      ["azure", azureBase, azureHead],
      ["gcp", gcpBase, gcpHead],
    ])("accepts the %s fixture as written during the run", (_label, base, head) => {
      expect(judge(base, head)).toEqual([]);
    });

    it.each<[string, Metadata, Metadata, (copy: Metadata) => void, string[]]>([
      [
        "a retrieved_at at the start of the window",
        awsBase,
        awsHead,
        (m) => (m.sources[0].retrieved_at = "2026-12-14T12:12:05.000Z"),
        [],
      ],
      [
        "a retrieved_at 1 ms before the window",
        awsBase,
        awsHead,
        (m) => (m.sources[0].retrieved_at = "2026-12-14T12:12:04.999Z"),
        ["sources[0].retrieved_at is outside the refresh run"],
      ],
      [
        "a retrieved_at 1 ms after the window",
        azureBase,
        azureHead,
        (m) => {
          m.verified_at = "2026-12-14T12:46:30.000Z";
          m.sources[1].retrieved_at = "2026-12-14T12:46:30.001Z";
        },
        ["sources[1].retrieved_at is outside the refresh run"],
      ],
      [
        "a verified_at at the end of the window",
        awsBase,
        awsHead,
        (m) => (m.verified_at = "2026-12-14T12:46:30.000Z"),
        [],
      ],
      [
        "a verified_at 1 ms after the window",
        awsBase,
        awsHead,
        (m) => (m.verified_at = "2026-12-14T12:46:30.001Z"),
        ["verified_at is outside the refresh run"],
      ],
      [
        "a generated_at at the start of the window",
        gcpBase,
        gcpHead,
        (m) => (m.generated_at = "2026-12-14T12:12:05.000Z"),
        [],
      ],
      [
        "a generated_at 1 ms before the window",
        gcpBase,
        gcpHead,
        (m) => (m.generated_at = "2026-12-14T12:12:04.999Z"),
        ["generated_at is outside the refresh run"],
      ],
      [
        "a generated_at 1 ms after the window",
        gcpBase,
        gcpHead,
        (m) => {
          m.verified_at = "2026-12-14T12:46:30.000Z";
          m.generated_at = "2026-12-14T12:46:30.001Z";
        },
        ["generated_at is outside the refresh run"],
      ],
    ])("judges %s", (_label, base, head, change, problems) => {
      expect(judge(base, changed(head, change))).toEqual(problems);
    });

    it("holds every time outside a run whose span is unknown", () => {
      const unknown = { from: NaN, to: NaN };
      expect(metadataChangeProblems(awsBase, awsHead, { now: NOW, window: unknown })).toEqual([
        "verified_at is outside the refresh run",
        "sources[0].retrieved_at is outside the refresh run",
        "sources[1].retrieved_at is outside the refresh run",
      ]);
    });
  });

  it("reports sources that are not objects or not a list", () => {
    expect(
      metadataChangeProblems(
        awsBase,
        changed(awsHead, (m) => (m.sources[0] = [] as unknown as Json)),
        {
          now: NOW,
        },
      ),
    ).toContain("sources[0] is not an object");
    expect(
      metadataChangeProblems(
        awsBase,
        changed(awsHead, (m) => (m.sources = {} as unknown as Json[])),
        { now: NOW },
      ),
    ).toContain("sources is not a list");
  });

  it.each<[string, unknown, unknown]>([
    ["a null base", null, awsHead],
    ["a null head", awsBase, null],
    ["arrays", [awsBase], [awsHead]],
    ["a JSON string", JSON.stringify(awsBase), awsHead],
    ["a number", awsBase, 42],
    ["undefined", undefined, undefined],
  ])("rejects %s as metadata", (_label, base, head) => {
    expect(metadataChangeProblems(base, head, { now: NOW })).toEqual([
      "metadata is not a JSON object",
    ]);
  });
});

const headAt = (sha: string) => ({ ref: REFRESH_BRANCH, sha, repo: { full_name: REPOSITORY } });

function pullRequest(change: Json = {}): Json {
  return {
    number: 64,
    state: "open",
    draft: false,
    html_url: `https://github.com/${REPOSITORY}/pull/64`,
    user: { login: APP_LOGIN, type: "Bot" },
    head: headAt(HEAD_SHA),
    base: { ref: "main", repo: { full_name: REPOSITORY } },
    commits: 1,
    changed_files: 3,
    ...change,
  };
}

// A pull request as an API response that leaves the draft field out.
function withoutDraft(): Json {
  const { draft: _draft, ...rest } = pullRequest();
  return rest;
}

function ciRun(change: Json = {}): Json {
  return {
    id: 49200000001,
    name: "CI",
    path: ".github/workflows/ci.yml",
    event: "pull_request",
    head_sha: HEAD_SHA,
    head_branch: REFRESH_BRANCH,
    head_repository: { full_name: REPOSITORY },
    pull_requests: [{ number: 64, head: { ref: REFRESH_BRANCH }, base: { ref: "main" } }],
    status: "completed",
    conclusion: "success",
    created_at: CI_CREATED,
    ...change,
  };
}

const modified = (filename: string) => ({ filename, status: "modified" });
const metadataFiles = () => [AWS, AZURE, GCP].map(modified);

function comparison(change: Json = {}): Json {
  return { status: "ahead", ahead_by: 1, behind_by: 0, files: metadataFiles(), ...change };
}

function contents(change: Json = {}): Json {
  return {
    [AWS]: { base: awsBase, head: awsHead },
    [AZURE]: { base: azureBase, head: azureHead },
    [GCP]: { base: gcpBase, head: gcpHead },
    ...change,
  };
}

// The trailers the deliver job writes into the refresh commit.
const trailers = (run = `${RUN_ID}/1`, exit = "0", unverified = "0", changed = "0") =>
  `Refresh-Run: ${run}\nRefresh-Exit: ${exit}\nRefresh-Unverified: ${unverified}\nRefresh-Changed: ${changed}`;
const refreshMessage = (lines = trailers()) =>
  `chore(pricing): weekly fallback refresh\n\n${lines}`;

// One entry of GET pulls/N/commits, which lists the branch oldest first.
function commit(sha: string, parents: string[], message: string, date: string): Json {
  return {
    sha,
    parents: parents.map((parent) => ({ sha: parent })),
    commit: { message, committer: { date } },
  };
}

// The refresh commit, made by the deliver job on the main commit the refresh read.
function deliveryCommit(
  change: { sha?: string; parents?: string[]; message?: string; date?: string } = {},
): Json {
  return commit(
    change.sha ?? HEAD_SHA,
    change.parents ?? [BASE_SHA],
    change.message ?? refreshMessage(),
    change.date ?? DELIVERED,
  );
}

// What update-branch makes: first parent the previous head, second parent main.
const catchUp = (sha: string, previous: string, main: string, date: string) =>
  commit(sha, [previous, main], "Merge branch 'main' into bot/pricing-refresh", date);

// One entry of GET activity for the refresh branch, which lists pushes newest first.
function push(after: string, before: string, change: Json = {}): Json {
  return {
    activity_type: "push",
    actor: { login: APP_LOGIN },
    after,
    before,
    ref: `refs/heads/${REFRESH_BRANCH}`,
    timestamp: PUSHED,
    ...change,
  };
}

// create-pull-request force-pushes the refresh commit over last week's branch.
const deliveryPush = (change: Json = {}) =>
  push(HEAD_SHA, PREVIOUS_SHA, { activity_type: "force_push", ...change });

function refreshRun(change: Json = {}): Json {
  return {
    databaseId: RUN_ID,
    createdAt: RUN_CREATED,
    conclusion: "success",
    headSha: BASE_SHA,
    runAttempt: 1,
    status: "completed",
    updatedAt: RUN_UPDATED,
    workflowId: REFRESH_WORKFLOW_ID,
    ...change,
  };
}

// The comparison from the main commit the refresh read to main now.
function drift(change: Json = {}): Json {
  return { status: "identical", ahead_by: 0, behind_by: 0, files: [], ...change };
}

function facts(change: Json = {}): Json {
  return {
    pulls: [pullRequest()],
    baseSha: BASE_SHA,
    comparison: comparison(),
    contents: contents(),
    commits: [deliveryCommit()],
    pushes: [deliveryPush()],
    inputDrift: drift(),
    ciRuns: [ciRun()],
    refreshRun: refreshRun(),
    ...change,
  };
}

const identity = {
  number: 64,
  url: `https://github.com/${REPOSITORY}/pull/64`,
  headSha: HEAD_SHA,
  baseSha: BASE_SHA,
  author: APP_LOGIN,
  refreshRunId: RUN_ID,
  refreshRunAttempt: 1,
};

const MERGES = [MERGE1_SHA, MERGE2_SHA, MERGE3_SHA];
const MAINS = [MAIN1_SHA, MAIN2_SHA, MAIN3_SHA];
const MERGED_AT = ["2026-12-14T12:48:10Z", "2026-12-14T12:53:40Z", "2026-12-14T12:58:20Z"];

// The same refresh after the controller brought the branch up to date with
// main \`updates\` times. Main moved on in between, but not in the files the
// refresh reads.
function updated(updates: number, change: Json = {}): Json {
  const shas = [HEAD_SHA, ...MERGES.slice(0, updates)];
  const merges = shas.slice(1);
  return facts({
    pulls: [pullRequest({ head: headAt(shas[updates]), commits: shas.length })],
    baseSha: MAINS[updates - 1],
    commits: [
      deliveryCommit(),
      ...merges.map((sha, i) => catchUp(sha, shas[i], MAINS[i], MERGED_AT[i])),
    ],
    pushes: [
      ...merges.map((sha, i) => push(sha, shas[i], { timestamp: MERGED_AT[i] })).reverse(),
      deliveryPush(),
    ],
    inputDrift: drift({
      status: "ahead",
      ahead_by: updates,
      files: [modified("docs/PRICING_HEALTH.md")],
    }),
    ciRuns: [ciRun({ head_sha: shas[updates], created_at: MERGED_AT[updates - 1] })],
    ...change,
  });
}

const identityAfter = (updates: number) => ({
  ...identity,
  headSha: [HEAD_SHA, ...MERGES][updates],
  baseSha: MAINS[updates - 1],
});

const SHAPE = "the branch is not one refresh commit followed only by catch-up merges";
const PUSHED_BY = "the branch was not pushed only by the App that opened the pull request";
const NO_STAMP = "the refresh commit does not name the run that produced it";
const DURING = "the refresh commit was not made during the latest production refresh";
const UNLISTED = "what changed on main since the refresh read it could not be listed completely";
const DISAGREE = "the pull request and the comparison disagree about which files changed";
const PUSH_TIME = "the refresh commit was not pushed during the latest production refresh";
const otherRun = (run: number, attempt: number) =>
  `the refresh commit is from run ${run} attempt ${attempt}, not the latest production refresh`;
const drifted = (count: number, first: string) =>
  `${count} pricing file(s) changed on main after the refresh read them (first: ${first})`;

describe("delivery stamp", () => {
  it("reads the run, attempt, exit code, unconfirmed count and changed count", () => {
    expect(deliveryStamp(refreshMessage())).toEqual({
      runId: RUN_ID,
      runAttempt: 1,
      exit: 0,
      unverified: 0,
      changed: 0,
    });
    expect(deliveryStamp(refreshMessage(trailers("37587843867/3", "1", "12", "7")))).toEqual({
      runId: 37587843867,
      runAttempt: 3,
      exit: 1,
      unverified: 12,
      changed: 7,
    });
  });

  it("reads a message with CRLF line endings and a trailing newline", () => {
    expect(deliveryStamp(refreshMessage().replace(/\n/g, "\r\n") + "\r\n")).toEqual({
      runId: RUN_ID,
      runAttempt: 1,
      exit: 0,
      unverified: 0,
      changed: 0,
    });
  });

  it("reads the trailers in any order among other lines", () => {
    const message = [
      "chore(pricing): weekly fallback refresh",
      "",
      "Refresh-Unverified: 0",
      "Co-authored-by: cloudcost-pricing[bot] <bot@example.com>",
      "Refresh-Changed: 0",
      "Refresh-Exit: 0",
      `Refresh-Run: ${RUN_ID}/1`,
    ].join("\n");
    expect(deliveryStamp(message)).toEqual({
      runId: RUN_ID,
      runAttempt: 1,
      exit: 0,
      unverified: 0,
      changed: 0,
    });
  });

  it.each<[string, unknown]>([
    ["no message", undefined],
    ["a number", 42],
    ["an empty message", ""],
    ["a message without trailers", "chore(pricing): weekly fallback refresh"],
    ["a missing Refresh-Run", trailers().replace(/^Refresh-Run: .*\n/, "")],
    ["a missing Refresh-Exit", trailers().replace(/\nRefresh-Exit: 0\n/, "\n")],
    ["a missing Refresh-Unverified", trailers().replace(/\nRefresh-Unverified: 0\n/, "\n")],
    ["a repeated Refresh-Run", refreshMessage() + `\nRefresh-Run: ${RUN_ID}/2`],
    ["a repeated Refresh-Exit with the same value", refreshMessage() + "\nRefresh-Exit: 0"],
    ["a repeated Refresh-Unverified", refreshMessage() + "\nRefresh-Unverified: 5"],
    ["an empty Refresh-Unverified", trailers(undefined, "0", "")],
    [
      "a Refresh-Unverified with no value or space",
      trailers(undefined, "0", "").replace("Refresh-Unverified: ", "Refresh-Unverified:"),
    ],
    ["a missing Refresh-Changed", trailers().replace(/\nRefresh-Changed: 0$/, "")],
    ["a repeated Refresh-Changed", refreshMessage() + "\nRefresh-Changed: 0"],
    ["an empty Refresh-Changed", trailers(undefined, "0", "0", "")],
    ["a negative changed count", trailers(undefined, "0", "0", "-1")],
    ["a fractional changed count", trailers(undefined, "0", "0", "0.5")],
    ["a seven-digit changed count", trailers(undefined, "0", "0", "1000000")],
    ["a changed count in words", trailers(undefined, "0", "0", "none")],
    ["an empty Refresh-Exit", trailers(undefined, "")],
    ["an empty Refresh-Run", trailers("")],
    ["a run id of zero", trailers("0/1")],
    ["a run id with a leading zero", trailers(`0${RUN_ID}/1`)],
    ["an attempt of zero", trailers(`${RUN_ID}/0`)],
    ["an attempt with a leading zero", trailers(`${RUN_ID}/01`)],
    ["a run without an attempt", trailers(`${RUN_ID}`)],
    ["a negative run id", trailers(`-${RUN_ID}/1`)],
    ["a negative exit code", trailers(undefined, "-1")],
    ["a negative unconfirmed count", trailers(undefined, "0", "-3")],
    ["a fractional unconfirmed count", trailers(undefined, "0", "1.5")],
    ["a four-digit exit code", trailers(undefined, "1000")],
    ["text after the run", trailers(`${RUN_ID}/1 (attempt 1)`)],
    ["text after the exit code", trailers(undefined, "0 ok")],
    ["a trailing space", trailers(undefined, "0", "0 ")],
    ["an indented trailer", trailers().replace("Refresh-Exit", "  Refresh-Exit")],
    ["lower-case names", trailers().toLowerCase()],
    ["lines ended by carriage returns alone", trailers().replace(/\n/g, "\r")],
  ])("returns null for %s", (_label, message) => {
    expect(deliveryStamp(message)).toBeNull();
  });

  it("needs every one of the four trailers", () => {
    const names = ["Refresh-Run", "Refresh-Exit", "Refresh-Unverified", "Refresh-Changed"];
    for (const name of names) {
      const lines = trailers().split("\n");
      expect(lines.filter((line) => line.startsWith(`${name}: `))).toHaveLength(1);
      const without = lines.filter((line) => !line.startsWith(`${name}: `)).join("\n");
      expect(deliveryStamp(refreshMessage(without))).toBeNull();
    }
  });
});

describe("refresh merge decision", () => {
  it("builds every fixture pull request as ready for review", () => {
    expect(pullRequest()).toMatchObject({ draft: false });
    expect(withoutDraft()).not.toHaveProperty("draft");
  });

  it("merges a metadata-only refresh with passing pull-request CI on the evaluated head", () => {
    expect(mergeDecision(facts(), scope)).toEqual({ action: "merge", reasons: [], ...identity });
  });

  it("does nothing when no refresh pull request is open", () => {
    for (const pulls of [[], [pullRequest({ state: "closed" })]]) {
      expect(mergeDecision(facts({ pulls }), scope)).toEqual({
        action: "none",
        reasons: ["no pricing refresh pull request is open"],
      });
    }
  });

  it("does nothing when two refresh pull requests are open", () => {
    expect(
      mergeDecision(facts({ pulls: [pullRequest(), pullRequest({ number: 65 })] }), scope),
    ).toEqual({ action: "none", reasons: ["more than one pricing refresh pull request is open"] });
  });

  it("throws on a pull request response that is not a list", () => {
    expect(() => mergeDecision(facts({ pulls: { message: "Not Found" } }), scope)).toThrow(
      "invalid pull request response",
    );
  });

  it.each<[string, Json, string]>([
    [
      "the head branch is in a fork",
      {
        pulls: [
          pullRequest({
            head: {
              ref: REFRESH_BRANCH,
              sha: HEAD_SHA,
              repo: { full_name: "someone/CloudCostMCP" },
            },
          }),
        ],
      },
      "the head branch is in another repository",
    ],
    [
      "the head repository was deleted",
      { pulls: [pullRequest({ head: { ref: REFRESH_BRANCH, sha: HEAD_SHA, repo: null } })] },
      "the head branch is in another repository",
    ],
    [
      "the base is not the default branch",
      { pulls: [pullRequest({ base: { ref: "release", repo: { full_name: REPOSITORY } } })] },
      "the base is not the default branch",
    ],
    [
      "the pull request is a draft",
      { pulls: [pullRequest({ draft: true })] },
      "the pull request is a draft",
    ],
    // Only an explicit false counts as ready for review.
    [
      "the pull request has no draft field",
      { pulls: [withoutDraft()] },
      "the pull request is a draft",
    ],
    [
      "the draft field is null",
      { pulls: [pullRequest({ draft: null })] },
      "the pull request is a draft",
    ],
    [
      "the draft field is the string false",
      { pulls: [pullRequest({ draft: "false" })] },
      "the pull request is a draft",
    ],
    [
      "a person opened the pull request",
      { pulls: [pullRequest({ user: { login: "JadenRazo", type: "User" } })] },
      "the pull request was not opened by the pricing App",
    ],
    [
      "the workflow token opened the pull request",
      { pulls: [pullRequest({ user: { login: "github-actions[bot]", type: "Bot" } })] },
      "the pull request was not opened by the pricing App",
    ],
    [
      "the head SHA is not a full commit SHA",
      { pulls: [pullRequest({ head: headAt("4c1d9e7") })] },
      "commit identities are missing",
    ],
    ["the base SHA is missing", { baseSha: undefined }, "commit identities are missing"],
    [
      "the latest refresh failed",
      { refreshRun: refreshRun({ conclusion: "failure" }) },
      "the latest production refresh did not succeed (failure)",
    ],
    [
      "the latest refresh is still running",
      { refreshRun: refreshRun({ status: "in_progress", conclusion: null }) },
      "the latest production refresh did not succeed (in_progress)",
    ],
    [
      "no refresh run was found",
      { refreshRun: undefined },
      "the latest production refresh did not succeed (none found)",
    ],
    [
      "the files list is empty",
      { comparison: comparison({ files: [] }) },
      "the changed files could not be listed completely",
    ],
    [
      "the files list is missing",
      { comparison: comparison({ files: undefined }) },
      "the changed files could not be listed completely",
    ],
    [
      "the files list holds 300 entries and may be truncated",
      {
        comparison: comparison({
          files: Array.from({ length: 300 }, (_, i) => modified([AWS, AZURE, GCP][i % 3])),
        }),
      },
      "the changed files could not be listed completely",
    ],
    [
      "a metadata file changes more than verification fields",
      { contents: contents({ [AWS]: { base: awsBase, head: { ...awsHead, sku_count: 143 } } }) },
      `${AWS}: sku_count changed`,
    ],
    [
      "a changed metadata file could not be read at the base",
      { contents: contents({ [AWS]: { base: null, head: awsHead } }) },
      `${AWS} could not be read as canonical JSON at both commits`,
    ],
    [
      "a changed metadata file could not be read at the head",
      { contents: contents({ [GCP]: { base: gcpBase, head: [] } }) },
      `${GCP} could not be read as canonical JSON at both commits`,
    ],
    [
      "no contents were read for a changed metadata file",
      { contents: { [AWS]: { base: awsBase, head: awsHead } } },
      `${AZURE} could not be read as canonical JSON at both commits`,
    ],
    [
      "behind_by is missing",
      { comparison: comparison({ behind_by: undefined }) },
      "the comparison with the default branch is incomplete",
    ],
    [
      "behind_by is negative",
      { comparison: comparison({ behind_by: -1 }) },
      "the comparison with the default branch is incomplete",
    ],
    [
      "behind_by is fractional",
      { comparison: comparison({ behind_by: 0.5 }) },
      "the comparison with the default branch is incomplete",
    ],
    [
      "behind_by is a string",
      { comparison: comparison({ behind_by: "0" }) },
      "the comparison with the default branch is incomplete",
    ],
  ])("does not merge when %s", (_label, change, reason) => {
    const decision = mergeDecision(facts(change), scope);
    expect(decision.action).toBe("none");
    expect(decision.reasons).toContain(reason);
  });

  it.each([
    "data/gcp-pricing/compute-engine.json",
    "src/pricing/aws/fallback-data.ts",
    ".github/workflows/ci.yml",
    "package.json",
    "data/aws-pricing/extra/metadata.json",
  ])("does not merge when %s is in the comparison", (filename) => {
    const decision = mergeDecision(
      facts({ comparison: comparison({ files: [...metadataFiles(), modified(filename)] }) }),
      scope,
    );
    expect(decision).toMatchObject({ action: "none", ...identity });
    expect(decision.reasons).toEqual([`${filename} is not verification metadata`, DISAGREE]);
  });

  it.each(["added", "removed", "renamed", "copied", "changed"])(
    "does not merge a metadata file whose status is %s",
    (status) => {
      const files = [{ filename: AWS, status }, modified(AZURE), modified(GCP)];
      const decision = mergeDecision(facts({ comparison: comparison({ files }) }), scope);
      expect(decision.action).toBe("none");
      expect(decision.reasons).toEqual([`${AWS} was ${status}, not modified`]);
    },
  );

  it("lists every reason rather than stopping at the first", () => {
    const decision = mergeDecision(
      facts({
        pulls: [pullRequest({ draft: true })],
        refreshRun: refreshRun({ conclusion: "failure" }),
        comparison: comparison({ files: [...metadataFiles(), modified("package.json")] }),
      }),
      scope,
    );
    expect(decision.reasons).toEqual([
      "the pull request is a draft",
      "the latest production refresh did not succeed (failure)",
      "package.json is not verification metadata",
      DISAGREE,
    ]);
  });

  it.each([
    [[AWS], [AZURE, GCP]],
    [[AZURE], [AWS, GCP]],
    [[AWS, GCP], [AZURE]],
    [[AZURE, GCP], [AWS]],
  ])("does not merge when only %j were re-verified", (present, missing) => {
    const decision = mergeDecision(
      facts({ comparison: comparison({ files: present.map(modified) }) }),
      scope,
    );
    expect(decision).toMatchObject({ action: "none", ...identity });
    expect(decision.reasons).toEqual([
      ...missing.map((path) => `${path} was not re-verified`),
      DISAGREE,
    ]);
  });

  it.each<[string, Json[] | undefined]>([
    ["no CI run exists", []],
    ["the CI response is missing", undefined],
    ["CI is still running", [ciRun({ status: "in_progress", conclusion: null })]],
    ["CI failed", [ciRun({ conclusion: "failure" })]],
    ["CI waits for approval", [ciRun({ conclusion: "action_required" })]],
    ["CI ran for another head", [ciRun({ head_sha: OTHER_SHA })]],
    ["only a dispatched CI run passed", [ciRun({ event: "workflow_dispatch" })]],
    ["the run came from another workflow", [ciRun({ path: ".github/workflows/health.yml" })]],
    [
      "a newer CI run failed after an older success",
      [
        ciRun(),
        ciRun({ id: 49200000002, conclusion: "failure", created_at: "2026-12-14T12:50:00Z" }),
      ],
    ],
    [
      "a newer CI run failed after an older success, listed newest first",
      [
        ciRun({ id: 49200000002, conclusion: "failure", created_at: "2026-12-14T12:50:00Z" }),
        ciRun(),
      ],
    ],
    ["the newest CI run was on another branch", [ciRun({ head_branch: "feature/x" })]],
    [
      "the newest CI run came from a fork",
      [ciRun({ head_repository: { full_name: "someone/CloudCostMCP" } })],
    ],
    ["the newest CI run names no head repository", [ciRun({ head_repository: undefined })]],
    [
      "the newest CI run belongs to another pull request",
      [ciRun({ pull_requests: [{ number: 65, base: { ref: "main" } }] })],
    ],
    [
      "the newest CI run belongs to this number against another base",
      [ciRun({ pull_requests: [{ number: 64, base: { ref: "release" } }] })],
    ],
    [
      "a newer passing run from another branch follows a failure on this one",
      [
        ciRun({ conclusion: "failure" }),
        ciRun({ id: 49200000002, head_branch: "feature/x", created_at: "2026-12-14T12:50:00Z" }),
      ],
    ],
  ])("does not merge when %s", (_label, ciRuns) => {
    expect(mergeDecision(facts({ ciRuns }), scope)).toEqual({
      action: "none",
      reasons: ["pull-request CI has not succeeded on this head"],
      ...identity,
    });
  });

  it.each<[string, Json[]]>([
    ["lists no pull requests", [ciRun({ pull_requests: [] })]],
    ["has no pull request list", [ciRun({ pull_requests: undefined })]],
    [
      "lists this pull request among others",
      [
        ciRun({
          pull_requests: [
            { number: 70, base: { ref: "main" } },
            { number: 64, base: { ref: "main" } },
          ],
        }),
      ],
    ],
    [
      "is this pull request's, after an older run from a fork",
      [
        ciRun({
          id: 49200000000,
          head_repository: { full_name: "someone/CloudCostMCP" },
          created_at: "2026-12-14T12:41:58Z",
        }),
        ciRun(),
      ],
    ],
  ])("merges when the newest pull-request CI run %s", (_label, ciRuns) => {
    expect(mergeDecision(facts({ ciRuns }), scope)).toEqual({
      action: "merge",
      reasons: [],
      ...identity,
    });
  });

  it("merges when the newest pull-request CI run passed after an older failure", () => {
    const ciRuns = [
      ciRun({ id: 49200000002, created_at: "2026-12-14T12:50:00Z" }),
      ciRun({ conclusion: "failure" }),
      ciRun({ id: 49200000003, event: "workflow_dispatch", conclusion: "failure" }),
    ];
    expect(mergeDecision(facts({ ciRuns }), scope).action).toBe("merge");
  });

  // GitHub is asked only for pull-request runs of the CI workflow on this head,
  // so every run it lists should carry those fields and a start time. A run
  // without them could be the newest one, with another result, so nothing is
  // decided from a list that holds one.
  describe("CI runs that cannot be placed", () => {
    const INCOMPLETE = "a CI run listed for this head is missing the fields that identify it";
    const refused = { action: "none", reasons: [INCOMPLETE], ...identity };
    const newerFailure = (change: Json) =>
      ciRun({
        id: 49200000002,
        conclusion: "failure",
        created_at: "2026-12-14T12:50:00Z",
        ...change,
      });

    it("does not merge an older success when a newer failed run has no path", () => {
      // Set aside as another workflow's run, the failure used to leave the
      // older success as the newest run, and the pull request merged.
      const ciRuns = [ciRun(), newerFailure({ path: undefined })];
      expect(mergeDecision(facts({ ciRuns }), scope)).toEqual(refused);
    });

    it.each<[string, Json]>([
      ["no head_sha", { head_sha: undefined }],
      ["a null head_sha", { head_sha: null }],
      ["a head_sha that is a number", { head_sha: 1 }],
      ["an empty head_sha", { head_sha: "" }],
      ["a head_sha that is not a commit id", { head_sha: "main" }],
      ["an empty event", { event: "" }],
      ["an empty path", { path: "" }],
      ["a created_at on a day that does not exist", { created_at: "2026-02-30T10:00:00Z" }],
      ["no event", { event: undefined }],
      ["a null event", { event: null }],
      ["an event that is a list", { event: ["pull_request"] }],
      ["no path", { path: undefined }],
      ["a null path", { path: null }],
      ["a path that is an object", { path: { name: "ci.yml" } }],
      ["no created_at", { created_at: undefined }],
      ["a null created_at", { created_at: null }],
      ["an empty created_at", { created_at: "" }],
      ["an unparseable created_at", { created_at: "yesterday" }],
      // Date.parse reads these as 2001 and as 2026-01-01, which would sort the
      // newer failure behind the older success.
      ["a created_at of 1", { created_at: "1" }],
      ["a created_at that is only a year", { created_at: "2026" }],
      ["a created_at with no time zone", { created_at: "2026-12-14T12:50:00" }],
      ["a created_at that is a number", { created_at: 1797166200000 }],
      // The run id breaks a tie between two runs started in the same second.
      ["no id", { id: undefined }],
      ["an id that is a string", { id: "49200000002" }],
      ["an id that is not a whole number", { id: 1.5 }],
    ])("does not merge an older success when a newer failed run has %s", (_label, change) => {
      const ciRuns = [ciRun(), newerFailure(change)];
      expect(mergeDecision(facts({ ciRuns }), scope)).toEqual(refused);
    });

    it.each<[string, unknown[]]>([
      [
        "is older than the success",
        [ciRun(), ciRun({ id: 49200000000, created_at: "2026-12-14T12:40:00Z", event: undefined })],
      ],
      ["is listed before the success", [newerFailure({ head_sha: undefined }), ciRun()]],
      ["is the only run", [ciRun({ created_at: undefined })]],
      [
        "passed, beside a complete run that failed",
        [
          ciRun({ conclusion: "failure" }),
          newerFailure({ conclusion: "success", path: undefined }),
        ],
      ],
      [
        "is a dispatched run with no usable created_at, beside this pull request's success",
        [ciRun(), ciRun({ id: 49200000003, event: "workflow_dispatch", created_at: "never" })],
      ],
      [
        "is an older candidate with an unparseable created_at",
        [
          ciRun({ id: 49200000002, created_at: "2026-12-14T12:50:00Z" }),
          ciRun({ conclusion: "failure", created_at: "yesterday" }),
        ],
      ],
      ["is null", [ciRun(), null]],
      ["is a string", [ciRun(), "49200000002"]],
    ])("does not merge when the run that cannot be placed %s", (_label, ciRuns) => {
      expect(mergeDecision(facts({ ciRuns }), scope)).toEqual(refused);
    });

    it.each<[string, unknown]>([
      ["missing", undefined],
      ["null", null],
      ["an object keyed like a list", { 0: ciRun() }],
      ["a string", "[]"],
      ["a single successful run instead of a list", ciRun()],
    ])("still refuses a CI list that is %s", (_label, ciRuns) => {
      expect(mergeDecision(facts({ ciRuns }), scope)).toEqual({
        action: "none",
        reasons: ["pull-request CI has not succeeded on this head"],
        ...identity,
      });
    });

    it("still merges when every listed run carries the identifying fields", () => {
      const ciRuns = [
        ciRun({ id: 49200000000, conclusion: "failure", created_at: "2026-12-14T12:41:58Z" }),
        ciRun(),
        ciRun({
          id: 49200000003,
          event: "workflow_dispatch",
          conclusion: "failure",
          created_at: "2026-12-14T12:55:00Z",
        }),
        // Fields other than those are not needed to set a run aside.
        ciRun({
          id: 49200000004,
          name: undefined,
          path: ".github/workflows/health.yml",
          conclusion: "failure",
          created_at: "2026-12-14T12:56:00Z",
        }),
      ];
      expect(mergeDecision(facts({ ciRuns }), scope)).toEqual({
        action: "merge",
        reasons: [],
        ...identity,
      });
    });

    it("refuses through the API when GitHub lists a run without a path", () => {
      const api = githubApi({
        [CI_PATH]: { total_count: 2, workflow_runs: [ciRun(), newerFailure({ path: undefined })] },
      });
      expect(evaluate({ ...scope, api })).toEqual(refused);
    });
  });
});

describe("refresh merge decision: branch shape", () => {
  it("merges the refresh commit alone, or after one or two catch-up merges", () => {
    expect(mergeDecision(facts(), scope)).toEqual({ action: "merge", reasons: [], ...identity });
    for (const updates of [1, 2]) {
      expect(mergeDecision(updated(updates), scope)).toEqual({
        action: "merge",
        reasons: [],
        ...identityAfter(updates),
      });
    }
  });

  it.each<[string, () => Json]>([
    [
      "a second ordinary commit follows the refresh commit",
      () =>
        facts({
          pulls: [pullRequest({ head: headAt(OTHER_SHA), commits: 2 })],
          commits: [deliveryCommit(), commit(OTHER_SHA, [HEAD_SHA], "tweak metadata", PUSHED)],
          pushes: [push(OTHER_SHA, HEAD_SHA), deliveryPush()],
          ciRuns: [ciRun({ head_sha: OTHER_SHA })],
        }),
    ],
    [
      "a merge has main as its first parent",
      () =>
        updated(1, {
          commits: [
            deliveryCommit(),
            commit(MERGE1_SHA, [MAIN1_SHA, HEAD_SHA], "Merge main", MERGED_AT[0]),
          ],
        }),
    ],
    [
      "a merge's first parent is not the previous commit",
      () =>
        updated(2, {
          commits: [
            deliveryCommit(),
            catchUp(MERGE1_SHA, HEAD_SHA, MAIN1_SHA, MERGED_AT[0]),
            catchUp(MERGE2_SHA, HEAD_SHA, MAIN2_SHA, MERGED_AT[1]),
          ],
        }),
    ],
    ["the first commit has no parent", () => facts({ commits: [deliveryCommit({ parents: [] })] })],
    [
      "the first commit is a merge",
      () => facts({ commits: [deliveryCommit({ parents: [BASE_SHA, OTHER_SHA] })] }),
    ],
    [
      "the list does not end at the head",
      () =>
        facts({
          pulls: [pullRequest({ commits: 2 })],
          commits: [deliveryCommit(), catchUp(MERGE1_SHA, HEAD_SHA, MAIN1_SHA, MERGED_AT[0])],
        }),
    ],
    [
      "the pull request counts two commits and the list one",
      () => facts({ pulls: [pullRequest({ commits: 2 })] }),
    ],
    [
      "the pull request reports no commit count",
      () => facts({ pulls: [pullRequest({ commits: undefined })] }),
    ],
    ["the branch has four commits", () => updated(3)],
  ])("refuses when %s", (_label, build) => {
    expect(mergeDecision(build(), scope).reasons).toEqual([SHAPE]);
  });

  it.each<[string, unknown]>([
    ["missing", undefined],
    ["an error object", { message: "Not Found" }],
    ["empty", []],
  ])("refuses when the commit list is %s", (_label, commits) => {
    const decision = mergeDecision(facts({ commits }), scope);
    expect(decision.action).toBe("none");
    expect(decision.reasons).toEqual(expect.arrayContaining([SHAPE, PUSHED_BY, NO_STAMP, DURING]));
  });
});

describe("refresh merge decision: push chain", () => {
  it.each(["push", "force_push", "branch_creation"])(
    "accepts a %s of the refresh commit by the App",
    (activity_type) => {
      const pushes = [deliveryPush({ activity_type })];
      expect(mergeDecision(facts({ pushes }), scope).action).toBe("merge");
    },
  );

  it("stops at the delivery push and ignores older history", () => {
    const pushes = [
      ...(updated(2).pushes as Json[]).slice(0, 2),
      deliveryPush(),
      push(PREVIOUS_SHA, OTHER_SHA, { actor: { login: "JadenRazo" } }),
      push("0".repeat(40), OTHER_SHA, { activity_type: "branch_deletion" }),
    ];
    expect(mergeDecision(updated(2, { pushes }), scope).action).toBe("merge");
  });

  it.each<[string, () => Json]>([
    [
      "a person pushed the refresh commit",
      () => facts({ pushes: [deliveryPush({ actor: { login: "JadenRazo" } })] }),
    ],
    [
      "the workflow token pushed the refresh commit",
      () => facts({ pushes: [deliveryPush({ actor: { login: "github-actions[bot]" } })] }),
    ],
    [
      "another App pushed the refresh commit",
      () => facts({ pushes: [deliveryPush({ actor: { login: "other-app[bot]" } })] }),
    ],
    [
      "a person used Update branch",
      () =>
        updated(1, {
          pushes: [push(MERGE1_SHA, HEAD_SHA, { actor: { login: "JadenRazo" } }), deliveryPush()],
        }),
    ],
    [
      "a person's push sits in the middle of the chain",
      () =>
        updated(2, {
          pushes: [
            push(MERGE2_SHA, MERGE1_SHA),
            push(MERGE1_SHA, HEAD_SHA, { actor: { login: "JadenRazo" } }),
            deliveryPush(),
          ],
        }),
    ],
    [
      "the chain has a gap",
      () =>
        updated(2, {
          pushes: [push(MERGE2_SHA, OTHER_SHA), push(MERGE1_SHA, HEAD_SHA), deliveryPush()],
        }),
    ],
    [
      "the record ends before the delivery push",
      () => updated(2, { pushes: [push(MERGE2_SHA, MERGE1_SHA), push(MERGE1_SHA, HEAD_SHA)] }),
    ],
    [
      "the delivery entry is a branch deletion",
      () => facts({ pushes: [deliveryPush({ activity_type: "branch_deletion" })] }),
    ],
    [
      "a branch deletion sits in the chain",
      () =>
        updated(1, {
          pushes: [
            push(MERGE1_SHA, HEAD_SHA, { activity_type: "branch_deletion" }),
            deliveryPush(),
          ],
        }),
    ],
    [
      "the newest entry is a pull request merge",
      () => facts({ pushes: [deliveryPush({ activity_type: "pr_merge" })] }),
    ],
    [
      "the push is to another ref",
      () => facts({ pushes: [deliveryPush({ ref: "refs/heads/main" })] }),
    ],
    [
      "the ref is not fully qualified",
      () => facts({ pushes: [deliveryPush({ ref: REFRESH_BRANCH })] }),
    ],
    [
      "the newest push is not the head",
      () => facts({ pushes: [push(OTHER_SHA, HEAD_SHA), deliveryPush()] }),
    ],
    ["the push has no actor", () => facts({ pushes: [deliveryPush({ actor: null })] })],
    ["the actor has no login", () => facts({ pushes: [deliveryPush({ actor: {} })] })],
    ["the record is empty", () => facts({ pushes: [] })],
    ["the record is an error object", () => facts({ pushes: { message: "Not Found" } })],
    ["the record is missing", () => facts({ pushes: undefined })],
  ])("refuses when %s", (_label, build) => {
    // Without an unbroken chain there is no delivery push, so no push time either.
    expect(mergeDecision(build(), scope).reasons).toEqual([PUSHED_BY, PUSH_TIME]);
  });

  it("binds the pushes to whoever opened the pull request, not to a fixed name", () => {
    const pulls = [pullRequest({ user: { login: "other-app[bot]", type: "Bot" } })];
    expect(mergeDecision(facts({ pulls }), scope).reasons).toEqual([PUSHED_BY, PUSH_TIME]);
  });
});

describe("refresh merge decision: run binding", () => {
  const stamped = (lines: string) =>
    facts({ commits: [deliveryCommit({ message: refreshMessage(lines) })] });

  it.each<[string, Json, string]>([
    [
      "the refresh commit names an older run while a newer run succeeded",
      stamped(trailers("49100000000/1")),
      otherRun(49100000000, 1),
    ],
    [
      "the refresh commit names a later attempt than the run reports",
      stamped(trailers(`${RUN_ID}/2`)),
      otherRun(RUN_ID, 2),
    ],
    [
      "the run reports no attempt",
      facts({ refreshRun: refreshRun({ runAttempt: undefined }) }),
      otherRun(RUN_ID, 1),
    ],
    [
      "the run id is reported as a string",
      facts({ refreshRun: refreshRun({ databaseId: String(RUN_ID) }) }),
      otherRun(RUN_ID, 1),
    ],
    [
      "the refresh script exited 1",
      stamped(trailers(undefined, "1")),
      "the refresh script exited 1",
    ],
    [
      "the refresh kept 3 prices the provider did not confirm",
      stamped(trailers(undefined, "0", "3")),
      "the refresh kept 3 price(s) the provider did not confirm",
    ],
    [
      "the refresh commit carries no trailers",
      facts({ commits: [deliveryCommit({ message: "chore(pricing): weekly fallback refresh" })] }),
      NO_STAMP,
    ],
    ["the unconfirmed count is empty", stamped(trailers(undefined, "0", "")), NO_STAMP],
    [
      "the refresh added or changed 3 prices",
      stamped(trailers(undefined, "0", "0", "3")),
      "the refresh added or changed 3 price(s)",
    ],
    [
      "the refresh changed one price and confirmed every other",
      stamped(trailers(undefined, "0", "0", "1")),
      "the refresh added or changed 1 price(s)",
    ],
    ["the changed count is empty", stamped(trailers(undefined, "0", "0", "")), NO_STAMP],
    [
      "only a catch-up merge carries the trailers",
      updated(1, {
        commits: [
          deliveryCommit({ message: "chore(pricing): weekly fallback refresh" }),
          commit(MERGE1_SHA, [HEAD_SHA, MAIN1_SHA], refreshMessage(), MERGED_AT[0]),
        ],
      }),
      NO_STAMP,
    ],
  ])("refuses when %s", (_label, input, reason) => {
    expect(mergeDecision(input, scope).reasons).toEqual([reason]);
  });

  it("lists every refresh result that keeps the pull request for the owner", () => {
    expect(mergeDecision(stamped(trailers(undefined, "1", "2", "5")), scope).reasons).toEqual([
      "the refresh script exited 1",
      "the refresh kept 2 price(s) the provider did not confirm",
      "the refresh added or changed 5 price(s)",
    ]);
  });

  it.each<[string, string, number]>([
    ["the attempt the run reports", `${RUN_ID}/2`, 2],
    ["an earlier attempt, as after deliver was re-run alone and pushed nothing", `${RUN_ID}/1`, 2],
    ["the first of five attempts", `${RUN_ID}/1`, 5],
  ])("accepts a refresh commit from %s", (_label, run, runAttempt) => {
    const input = facts({
      commits: [deliveryCommit({ message: refreshMessage(trailers(run)) })],
      refreshRun: refreshRun({ runAttempt }),
    });
    expect(mergeDecision(input, scope)).toEqual({
      action: "merge",
      reasons: [],
      ...identity,
      refreshRunAttempt: runAttempt,
    });
  });

  it.each<[string, unknown]>([
    ["missing", undefined],
    ["a string", "2"],
    ["fractional", 1.5],
    ["zero", 0],
    ["not a number", NaN],
  ])("refuses when the run's attempt is %s", (_label, runAttempt) => {
    const input = facts({ refreshRun: refreshRun({ runAttempt }) });
    expect(mergeDecision(input, scope).reasons).toEqual([otherRun(RUN_ID, 1)]);
  });
});

describe("refresh merge decision: time window", () => {
  const deliveredAt = (date: string, run: Json = {}) =>
    facts({ commits: [deliveryCommit({ date })], refreshRun: refreshRun(run) });

  it.each<[string, Json]>([
    // The providers' times fall up to 5 minutes before the run here, which the
    // allowance for clock skew covers.
    [
      "made exactly when the run started",
      deliveredAt("2026-12-14T12:31:00Z", { createdAt: "2026-12-14T12:31:00Z" }),
    ],
    ["made 5 minutes after the run finished", deliveredAt("2026-12-14T12:46:52Z")],
    [
      "dated 5 minutes ahead of now, with the run finishing now",
      deliveredAt("2026-12-14T13:05:00Z", { updatedAt: "2026-12-14T13:00:00Z" }),
    ],
  ])("accepts a refresh commit %s", (_label, input) => {
    expect(mergeDecision(input, scope).action).toBe("merge");
  });

  it.each<[string, Json]>([
    [
      "made 1 ms before the run started",
      deliveredAt("2026-12-14T12:30:59.999Z", { createdAt: "2026-12-14T12:31:00Z" }),
    ],
    ["made just over 5 minutes after the run finished", deliveredAt("2026-12-14T12:46:52.001Z")],
    [
      "dated just over 5 minutes ahead of now",
      deliveredAt("2026-12-14T13:05:00.001Z", { updatedAt: "2026-12-14T13:00:00Z" }),
    ],
  ])("refuses a refresh commit %s", (_label, input) => {
    expect(mergeDecision(input, scope).reasons).toEqual([DURING]);
  });

  it.each<[string, unknown]>([
    ["unknown", undefined],
    ["not a time", "soon"],
  ])("refuses the commit and its push when the run's finish time is %s", (_label, updatedAt) => {
    const input = deliveredAt(DELIVERED, { updatedAt });
    expect(mergeDecision(input, scope).reasons).toEqual([DURING, PUSH_TIME]);
  });

  it.each<[string, Json]>([
    ["the run's start time is unknown", deliveredAt(DELIVERED, { createdAt: undefined })],
    ["the refresh commit is dated before the run started", deliveredAt("2026-12-14T12:17:04Z")],
    [
      "the refresh commit has no date",
      facts({ commits: [{ ...deliveryCommit(), commit: { message: refreshMessage() } }] }),
    ],
  ])("refuses when %s, and holds the written times outside the run", (_label, input) => {
    const reasons = mergeDecision(input, scope).reasons;
    expect(reasons).toContain(DURING);
    expect(reasons).toContain(`${AWS}: verified_at is outside the refresh run`);
  });

  it.each<[string, Json, string]>([
    [
      "a verified_at after the refresh commit",
      contents({
        [AWS]: {
          base: awsBase,
          head: changed(awsHead, (m) => (m.verified_at = "2026-12-14T12:50:00.000Z")),
        },
      }),
      `${AWS}: verified_at is outside the refresh run`,
    ],
    [
      "a retrieval from before the run",
      contents({
        [AZURE]: {
          base: azureBase,
          head: changed(azureHead, (m) => (m.sources[0].retrieved_at = "2026-12-14T12:10:00.000Z")),
        },
      }),
      `${AZURE}: sources[0].retrieved_at is outside the refresh run`,
    ],
    [
      "a generation from before the run",
      contents({
        [GCP]: {
          base: gcpBase,
          head: changed(gcpHead, (m) => (m.generated_at = "2026-12-14T12:00:00.000Z")),
        },
      }),
      `${GCP}: generated_at is outside the refresh run`,
    ],
  ])("refuses %s", (_label, files, reason) => {
    expect(mergeDecision(facts({ contents: files }), scope).reasons).toEqual([reason]);
  });
});

// GitHub records when the delivery push arrived, which the pusher cannot set.
// The run was created at 12:17:05 and last updated at 12:41:52, so the push
// must arrive between 12:12:05 and 12:46:52.
describe("refresh merge decision: delivery push time", () => {
  const pushedAt = (timestamp: unknown) => facts({ pushes: [deliveryPush({ timestamp })] });

  it.each([
    ["5 minutes before the run was created", "2026-12-14T12:12:05Z"],
    ["5 minutes after the run last updated", "2026-12-14T12:46:52Z"],
  ])("accepts a delivery push recorded %s", (_label, timestamp) => {
    expect(mergeDecision(pushedAt(timestamp), scope)).toEqual({
      action: "merge",
      reasons: [],
      ...identity,
    });
  });

  it.each<[string, unknown]>([
    ["just over 5 minutes before the run was created", "2026-12-14T12:12:04.999Z"],
    ["just over 5 minutes after the run last updated", "2026-12-14T12:46:52.001Z"],
    ["with no timestamp", undefined],
    ["with a null timestamp", null],
    ["with a timestamp that is not a time", "yesterday"],
  ])("refuses a delivery push recorded %s", (_label, timestamp) => {
    expect(mergeDecision(pushedAt(timestamp), scope).reasons).toEqual([PUSH_TIME]);
  });

  it("refuses a refresh commit pushed six days after its run, whatever date the commit carries", () => {
    const later = { ...scope, now: Date.parse("2026-12-20T09:30:00Z") };
    expect(DELIVERED).toBe("2026-12-14T12:41:30Z");
    expect(mergeDecision(pushedAt("2026-12-20T09:00:00Z"), later)).toEqual({
      action: "none",
      reasons: [PUSH_TIME],
      ...identity,
    });
  });

  it("times the delivery push, not the catch-up merges that follow it days later", () => {
    const later = { ...scope, now: Date.parse("2026-12-17T10:00:00Z") };
    const merges = [
      push(MERGE2_SHA, MERGE1_SHA, { timestamp: "2026-12-17T09:00:00Z" }),
      push(MERGE1_SHA, HEAD_SHA, { timestamp: "2026-12-16T09:00:00Z" }),
    ];
    const onTime = updated(2, { pushes: [...merges, deliveryPush()] });
    expect(mergeDecision(onTime, later).action).toBe("merge");
    const late = updated(2, {
      pushes: [...merges, deliveryPush({ timestamp: "2026-12-15T09:00:00Z" })],
    });
    expect(mergeDecision(late, later).reasons).toEqual([PUSH_TIME]);
  });
});

describe("refresh merge decision: pricing inputs on main", () => {
  const withDrift = (files: unknown[]) =>
    facts({ inputDrift: drift({ status: "ahead", ahead_by: 1, files }) });

  it("names the paths a refresh reads", () => {
    expect(PRICING_INPUT_PREFIXES).toEqual([
      "src/pricing/",
      "data/",
      "scripts/gcp/",
      "scripts/refresh-pricing.ts",
      "src/data/",
    ]);
  });

  it("merges when main changed only files the refresh does not read", () => {
    const files = [
      "docs/PRICING_HEALTH.md",
      "test/unit/data/refresh-merge.test.ts",
      ".github/workflows/ci.yml",
      "src/tools/x.ts",
      "README.md",
      "scripts/refresh-merge.mjs",
      "scripts/latest-refresh-run.mjs",
      "scripts/gcp-notes.md",
    ].map(modified);
    expect(mergeDecision(withDrift(files), scope)).toEqual({
      action: "merge",
      reasons: [],
      ...identity,
    });
    const many = Array.from({ length: 299 }, (_, i) => modified(`docs/page-${i}.md`));
    expect(mergeDecision(withDrift(many), scope).action).toBe("merge");
  });

  it.each<[string, Json]>([
    ["added", { filename: "docs/new.md", status: "added" }],
    ["removed", { filename: "docs/old.md", status: "removed" }],
    ["modified", modified("docs/a.md")],
    ["changed", { filename: "docs/mode.sh", status: "changed" }],
    ["unchanged", { filename: "docs/same.md", status: "unchanged" }],
    ["renamed", { filename: "docs/b.md", status: "renamed", previous_filename: "docs/a.md" }],
    ["copied", { filename: "docs/c.md", status: "copied", previous_filename: "docs/a.md" }],
  ])("merges when main has a %s file the refresh does not read", (_status, entry) => {
    expect(mergeDecision(withDrift([entry]), scope).action).toBe("merge");
  });

  it.each<[string, Json[], number, string]>([
    [
      "a price table",
      [modified("data/gcp-pricing/compute-engine.json")],
      1,
      "data/gcp-pricing/compute-engine.json",
    ],
    ["a metadata file", [modified(AWS)], 1, AWS],
    [
      "a source URL the refresh imports",
      [modified("src/data/pricing-sources.ts")],
      1,
      "src/data/pricing-sources.ts",
    ],
    [
      "a fallback table",
      [modified("src/pricing/aws/fallback-data.ts")],
      1,
      "src/pricing/aws/fallback-data.ts",
    ],
    [
      "the region multipliers",
      [modified("data/region-price-multipliers.json")],
      1,
      "data/region-price-multipliers.json",
    ],
    [
      "a rename out of data/",
      [
        {
          filename: "archive/compute-engine.json",
          previous_filename: "data/gcp-pricing/compute-engine.json",
          status: "renamed",
        },
      ],
      1,
      "data/gcp-pricing/compute-engine.json",
    ],
    [
      "a rename into src/pricing/",
      [
        {
          filename: "src/pricing/gcp/override.ts",
          previous_filename: "docs/override.ts",
          status: "renamed",
        },
      ],
      1,
      "src/pricing/gcp/override.ts",
    ],
    [
      "two tables among other files",
      [
        modified("docs/a.md"),
        modified("src/pricing/azure/fallback-data.ts"),
        modified("data/azure-pricing/metadata.json"),
      ],
      2,
      "src/pricing/azure/fallback-data.ts",
    ],
    [
      "the GCP machine mapping",
      [modified("scripts/gcp/mapping.csv")],
      1,
      "scripts/gcp/mapping.csv",
    ],
    [
      "the GCP machine definitions",
      [modified("scripts/gcp/machines.json")],
      1,
      "scripts/gcp/machines.json",
    ],
    [
      "the refresh script",
      [modified("scripts/refresh-pricing.ts")],
      1,
      "scripts/refresh-pricing.ts",
    ],
    [
      "a rename out of scripts/gcp/",
      [
        {
          filename: "scripts/archive/mapping.csv",
          previous_filename: "scripts/gcp/mapping.csv",
          status: "renamed",
        },
      ],
      1,
      "scripts/gcp/mapping.csv",
    ],
  ])("refuses when main changed %s after the refresh read it", (_label, files, count, first) => {
    expect(mergeDecision(withDrift(files), scope).reasons).toEqual([drifted(count, first)]);
  });

  it.each<[string, Json]>([
    ["the comparison is missing", facts({ inputDrift: undefined })],
    ["it lists no files", facts({ inputDrift: drift({ files: undefined }) })],
    [
      "it lists 300 files and may be cut short",
      withDrift(Array.from({ length: 300 }, (_, i) => modified(`docs/page-${i}.md`))),
    ],
    [
      "main no longer contains the commit the refresh read",
      facts({ inputDrift: drift({ status: "diverged", behind_by: 1 }) }),
    ],
    ["behind_by is missing", facts({ inputDrift: drift({ behind_by: undefined }) })],
    ["the run names no commit", facts({ refreshRun: refreshRun({ headSha: undefined }) })],
    ["the run names a short commit id", facts({ refreshRun: refreshRun({ headSha: "9a3f6c2" }) })],
    ["an entry has no filename", withDrift([{ status: "modified" }])],
    ["an entry has an empty filename", withDrift([modified("docs/a.md"), modified("")])],
    ["an entry has a numeric filename", withDrift([{ filename: 42, status: "modified" }])],
    ["an entry is null", withDrift([modified("docs/a.md"), null])],
    ["an entry is a bare string", withDrift(["data/aws-pricing/metadata.json"])],
    [
      "a rename that names no old path",
      withDrift([{ filename: "archive/compute-engine.json", status: "renamed" }]),
    ],
    [
      "a rename with an empty old path",
      withDrift([
        { filename: "archive/compute-engine.json", status: "renamed", previous_filename: "" },
      ]),
    ],
    [
      "a rename whose old path is not a string",
      withDrift([{ filename: "archive/x.json", status: "renamed", previous_filename: 42 }]),
    ],
    ["a copy that names no old path", withDrift([{ filename: "docs/copy.md", status: "copied" }])],
    ["an entry without a status", withDrift([{ filename: "docs/a.md" }])],
    ["an unknown status", withDrift([{ filename: "docs/a.md", status: "moved" }])],
    ["a status in another case", withDrift([{ filename: "docs/a.md", status: "Modified" }])],
  ])("refuses when %s", (_label, input) => {
    expect(mergeDecision(input, scope).reasons).toEqual([UNLISTED]);
  });

  it("refuses to update a behind branch when main changed a table it verified", () => {
    const behind = (file: string) =>
      facts({
        baseSha: MAIN1_SHA,
        comparison: comparison({ behind_by: 1 }),
        inputDrift: drift({ status: "ahead", ahead_by: 1, files: [modified(file)] }),
        ciRuns: [],
      });
    expect(mergeDecision(behind("data/gcp-pricing/compute-engine.json"), scope)).toEqual({
      action: "none",
      reasons: [drifted(1, "data/gcp-pricing/compute-engine.json")],
      ...identity,
      baseSha: MAIN1_SHA,
    });
    expect(mergeDecision(behind("docs/a.md"), scope).action).toBe("update");
  });
});

describe("refresh merge decision: file counts", () => {
  it("refuses a comparison that lists a metadata file twice", () => {
    const twice = [modified(AWS), ...metadataFiles()];
    expect(
      mergeDecision(facts({ comparison: comparison({ files: twice }) }), scope).reasons,
    ).toEqual([DISAGREE]);
    const short = [modified(AWS), modified(AWS), modified(GCP)];
    expect(
      mergeDecision(facts({ comparison: comparison({ files: short }) }), scope).reasons,
    ).toEqual([`${AZURE} was not re-verified`, DISAGREE]);
  });

  it.each([2, 4, 0, undefined, "3"])(
    "refuses when the pull request reports %s changed files",
    (changed_files) => {
      const pulls = [pullRequest({ changed_files })];
      expect(mergeDecision(facts({ pulls }), scope).reasons).toEqual([DISAGREE]);
    },
  );
});

describe("refresh merge decision behind the default branch", () => {
  // Main moved on after the refresh read it, in files the refresh does not read.
  const behind = (updates: number, change: Json = {}): Json => ({
    ...(updates === 0
      ? facts({
          baseSha: MAIN1_SHA,
          inputDrift: drift({ status: "ahead", ahead_by: 1, files: [modified("docs/a.md")] }),
        })
      : updated(updates)),
    comparison: comparison({ behind_by: 2 }),
    ciRuns: [],
    ...change,
  });
  const at = (updates: number) =>
    updates === 0 ? { ...identity, baseSha: MAIN1_SHA } : identityAfter(updates);

  it("updates the branch, without waiting for CI, while catch-up updates remain", () => {
    for (const updates of [0, 1]) {
      expect(mergeDecision(behind(updates), scope)).toEqual({
        action: "update",
        reasons: ["the branch is 2 commit(s) behind main"],
        ...at(updates),
      });
    }
  });

  it("does not catch up from a CI list holding a run that cannot be placed", () => {
    for (const change of [{ path: "" }, { head_sha: undefined }, { created_at: "2026" }]) {
      const ciRuns = [ciRun(), ciRun({ id: 49200000002, conclusion: "failure", ...change })];
      expect(mergeDecision(behind(0, { ciRuns }), scope)).toEqual({
        action: "none",
        reasons: ["a CI run listed for this head is missing the fields that identify it"],
        ...at(0),
      });
    }
  });

  it("stops after two catch-up updates", () => {
    expect(MAX_COMMITS).toBe(3);
    expect(mergeDecision(behind(2), scope)).toEqual({
      action: "none",
      reasons: [
        "the branch is behind and has already been updated twice; waiting for the next refresh",
      ],
      ...at(2),
    });
  });

  it("does not update a behind branch that also changes a price table", () => {
    const files = [...metadataFiles(), modified("data/gcp-pricing/compute-engine.json")];
    const decision = mergeDecision(
      behind(0, { comparison: comparison({ behind_by: 2, files }) }),
      scope,
    );
    expect(decision.action).toBe("none");
    expect(decision.reasons).toEqual([
      "data/gcp-pricing/compute-engine.json is not verification metadata",
      DISAGREE,
    ]);
  });

  it("does not update a behind branch a person pushed to", () => {
    const pushes = [push(MERGE1_SHA, HEAD_SHA, { actor: { login: "JadenRazo" } }), deliveryPush()];
    const decision = mergeDecision(behind(1, { pushes }), scope);
    expect(decision.action).toBe("none");
    expect(decision.reasons).toEqual([PUSHED_BY, PUSH_TIME]);
  });

  it("does not update a behind branch that re-verified only some providers", () => {
    const decision = mergeDecision(
      behind(0, { comparison: comparison({ behind_by: 2, files: [modified(AWS)] }) }),
      scope,
    );
    expect(decision.action).toBe("none");
    expect(decision.reasons).toEqual([
      `${AZURE} was not re-verified`,
      `${GCP} was not re-verified`,
      DISAGREE,
    ]);
  });

  it("does not update a behind branch from a failed refresh or one that kept or changed prices", () => {
    const failed = behind(0, { refreshRun: refreshRun({ conclusion: "failure" }) });
    expect(mergeDecision(failed, scope).action).toBe("none");
    const message = refreshMessage(trailers(undefined, "0", "3"));
    const unconfirmed = behind(0, { commits: [deliveryCommit({ message })] });
    expect(mergeDecision(unconfirmed, scope).reasons).toEqual([
      "the refresh kept 3 price(s) the provider did not confirm",
    ]);
    const changedMessage = refreshMessage(trailers(undefined, "0", "0", "2"));
    const changedPrices = behind(0, { commits: [deliveryCommit({ message: changedMessage })] });
    expect(mergeDecision(changedPrices, scope).reasons).toEqual([
      "the refresh added or changed 2 price(s)",
    ]);
  });
});

// Facts a person or a stale run could produce that come close to a clean
// merge. Each must still be left for the owner.
describe("refresh merge decision against crafted provenance", () => {
  const sixHoursEarlier = (head: Metadata) =>
    changed(head, (m) => {
      const back = (value: unknown) =>
        new Date(Date.parse(String(value)) - 6 * 3_600_000).toISOString();
      m.verified_at = back(m.verified_at);
      if ("generated_at" in m) m.generated_at = back(m.generated_at);
      for (const source of m.sources) source.retrieved_at = back(source.retrieved_at);
    });

  it("refuses files an earlier run wrote, delivered under this run's trailers", () => {
    const earlier = {
      [AWS]: { base: awsBase, head: sixHoursEarlier(awsHead) },
      [AZURE]: { base: azureBase, head: sixHoursEarlier(azureHead) },
      [GCP]: { base: gcpBase, head: sixHoursEarlier(gcpHead) },
    };
    const decision = mergeDecision(facts({ contents: earlier }), scope);
    expect(decision.action).toBe("none");
    for (const path of METADATA_FILES) {
      expect(decision.reasons).toContain(`${path}: verified_at is outside the refresh run`);
    }
  });

  it("refuses a person's amended refresh commit that keeps the trailers", () => {
    const decision = mergeDecision(
      facts({
        pulls: [pullRequest({ head: headAt(OTHER_SHA) })],
        commits: [deliveryCommit({ sha: OTHER_SHA })],
        pushes: [
          push(OTHER_SHA, HEAD_SHA, { activity_type: "force_push", actor: { login: "JadenRazo" } }),
          deliveryPush(),
        ],
        ciRuns: [ciRun({ head_sha: OTHER_SHA })],
      }),
      scope,
    );
    expect(decision.reasons).toEqual([PUSHED_BY, PUSH_TIME]);
  });

  it("refuses a person's commit that the App then caught up with main", () => {
    const decision = mergeDecision(
      updated(1, {
        pulls: [pullRequest({ head: headAt(MERGE1_SHA), commits: 3 })],
        commits: [
          deliveryCommit(),
          commit(OTHER_SHA, [HEAD_SHA], "adjust a date", PUSHED),
          catchUp(MERGE1_SHA, OTHER_SHA, MAIN1_SHA, MERGED_AT[0]),
        ],
        pushes: [
          push(MERGE1_SHA, OTHER_SHA, { timestamp: MERGED_AT[0] }),
          push(OTHER_SHA, HEAD_SHA, { actor: { login: "JadenRazo" } }),
          deliveryPush(),
        ],
      }),
      scope,
    );
    expect(decision.reasons).toEqual([SHAPE, PUSHED_BY, PUSH_TIME]);
  });

  it("refuses a forged refresh commit a person pushed, even after the App caught it up", () => {
    const decision = mergeDecision(
      updated(1, {
        commits: [
          deliveryCommit({ sha: OTHER_SHA }),
          catchUp(MERGE1_SHA, OTHER_SHA, MAIN1_SHA, MERGED_AT[0]),
        ],
        pushes: [
          push(MERGE1_SHA, OTHER_SHA, { timestamp: MERGED_AT[0] }),
          push(OTHER_SHA, PREVIOUS_SHA, {
            activity_type: "force_push",
            actor: { login: "JadenRazo" },
          }),
        ],
      }),
      scope,
    );
    expect(decision.reasons).toEqual([PUSHED_BY, PUSH_TIME]);
  });

  it("refuses a current branch after main changed a table the refresh compared", () => {
    const decision = mergeDecision(
      updated(1, {
        inputDrift: drift({
          status: "ahead",
          ahead_by: 1,
          files: [modified("src/pricing/aws/fallback-data.ts")],
        }),
      }),
      scope,
    );
    expect(decision.reasons).toEqual([drifted(1, "src/pricing/aws/fallback-data.ts")]);
  });

  it("refuses last week's pull request while this week's refresh is still running", () => {
    const decision = mergeDecision(
      facts({
        refreshRun: refreshRun({
          databaseId: RUN_ID + 1,
          createdAt: "2026-12-21T12:17:05Z",
          updatedAt: "2026-12-21T12:20:00Z",
          status: "in_progress",
          conclusion: null,
        }),
      }),
      { ...scope, now: Date.parse("2026-12-21T12:21:00Z") },
    );
    expect(decision.action).toBe("none");
    expect(decision.reasons).toEqual(
      expect.arrayContaining([
        "the latest production refresh did not succeed (in_progress)",
        otherRun(RUN_ID, 1),
        DURING,
      ]),
    );
  });

  it("refuses trailers repeated with different values", () => {
    const message = refreshMessage() + "\nRefresh-Unverified: 7";
    const decision = mergeDecision(facts({ commits: [deliveryCommit({ message })] }), scope);
    expect(decision.reasons).toEqual([NO_STAMP]);
  });
});

function fileEntry(body: string, size = Buffer.byteLength(body)): Json {
  return {
    type: "file",
    encoding: "base64",
    size,
    // The contents API wraps base64 at 60 characters.
    content: Buffer.from(body).toString("base64").replace(/.{60}/g, "$&\n"),
  };
}

// What the refresh writes: two-space JSON and a final newline.
const canonical = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
const encoded = (value: unknown) => fileEntry(canonical(value));

const repo = `repos/${REPOSITORY}`;
const PULLS_PATH = `${repo}/pulls?state=open&head=JadenRazo%3Abot%2Fpricing-refresh&base=main&per_page=100`;
const contentsPath = (file: string, sha: string) => `${repo}/contents/${file}?ref=${sha}`;
const COMPARE_PATH = `${repo}/compare/${BASE_SHA}...${HEAD_SHA}?per_page=100`;
const COMMITS_PATH = `${repo}/pulls/64/commits?per_page=100`;
const ACTIVITY_PATH = `${repo}/activity?ref=refs%2Fheads%2Fbot%2Fpricing-refresh&per_page=30`;
const CI_PATH = `${repo}/actions/workflows/ci.yml/runs?head_sha=${HEAD_SHA}&event=pull_request&per_page=100`;
const WORKFLOW_PATH = `${repo}/actions/workflows/refresh-pricing.yml`;
const RUNS_PATH = `${repo}/actions/workflows/${REFRESH_WORKFLOW_ID}/runs?branch=main&per_page=100`;
const driftPath = (from: string) => `${repo}/compare/${from}...${BASE_SHA}?per_page=100`;

// A scheduled run as the workflow runs list reports it.
function scheduledRun(change: Json = {}): Json {
  return {
    id: RUN_ID,
    workflow_id: REFRESH_WORKFLOW_ID,
    head_branch: "main",
    head_sha: BASE_SHA,
    event: "schedule",
    display_title: "Refresh Pricing",
    run_attempt: 1,
    created_at: RUN_CREATED,
    updated_at: RUN_UPDATED,
    status: "completed",
    conclusion: "success",
    ...change,
  };
}

function apiResponses(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  // The list endpoint reports neither the commit count nor the changed files.
  const { commits: _commits, changed_files: _changed, ...listed } = pullRequest();
  return {
    [PULLS_PATH]: [listed],
    [`${repo}/pulls/64`]: pullRequest(),
    [`${repo}/git/ref/heads/main`]: { ref: "refs/heads/main", object: { sha: BASE_SHA } },
    [COMPARE_PATH]: comparison(),
    [COMMITS_PATH]: [deliveryCommit()],
    [ACTIVITY_PATH]: [deliveryPush()],
    [CI_PATH]: { total_count: 1, workflow_runs: [ciRun()] },
    [WORKFLOW_PATH]: {
      id: REFRESH_WORKFLOW_ID,
      path: ".github/workflows/refresh-pricing.yml",
      state: "active",
    },
    [RUNS_PATH]: [{ workflow_runs: [scheduledRun()] }],
    [driftPath(BASE_SHA)]: drift(),
    [contentsPath(AWS, BASE_SHA)]: encoded(awsBase),
    [contentsPath(AWS, HEAD_SHA)]: encoded(awsHead),
    [contentsPath(AZURE, BASE_SHA)]: encoded(azureBase),
    [contentsPath(AZURE, HEAD_SHA)]: encoded(azureHead),
    [contentsPath(GCP, BASE_SHA)]: encoded(gcpBase),
    [contentsPath(GCP, HEAD_SHA)]: encoded(gcpHead),
    ...overrides,
  };
}

function githubApi(overrides: Record<string, unknown> = {}) {
  const responses = apiResponses(overrides);
  return vi.fn((path: string, _method?: unknown, _fields?: Json) => {
    if (!(path in responses)) throw new Error(`unexpected API request ${path}`);
    const response = responses[path];
    if (response instanceof Error) throw response;
    return response;
  });
}

const CANONICAL = (path: string) => `${path} could not be read as canonical JSON at both commits`;

describe("refresh merge evaluation through the API", () => {
  it("reads the pull request, its commits and pushes, CI, the refresh run, main's drift and contents", () => {
    const api = githubApi();
    expect(evaluate({ ...scope, api })).toEqual({ action: "merge", reasons: [], ...identity });
    expect(api.mock.calls).toEqual([
      [PULLS_PATH],
      [`${repo}/pulls/64`],
      [`${repo}/git/ref/heads/main`],
      [COMPARE_PATH],
      [COMMITS_PATH],
      [ACTIVITY_PATH],
      [CI_PATH],
      [WORKFLOW_PATH],
      [RUNS_PATH, true],
      [driftPath(BASE_SHA)],
      [contentsPath(AWS, BASE_SHA)],
      [contentsPath(AWS, HEAD_SHA)],
      [contentsPath(AZURE, BASE_SHA)],
      [contentsPath(AZURE, HEAD_SHA)],
      [contentsPath(GCP, BASE_SHA)],
      [contentsPath(GCP, HEAD_SHA)],
    ]);
  });

  it("only reads: every request is a GET", () => {
    const api = githubApi();
    evaluate({ ...scope, api });
    for (const [, option] of api.mock.calls as unknown[][]) {
      expect([undefined, true]).toContain(option);
    }
  });

  it("compares the main commit the refresh read with main now", () => {
    const api = githubApi({
      [RUNS_PATH]: [{ workflow_runs: [scheduledRun({ head_sha: OTHER_SHA })] }],
      [driftPath(OTHER_SHA)]: drift({
        status: "ahead",
        ahead_by: 2,
        files: [modified("docs/a.md"), modified("src/pricing/aws/fallback-data.ts")],
      }),
    });
    expect(evaluate({ ...scope, api }).reasons).toEqual([
      drifted(1, "src/pricing/aws/fallback-data.ts"),
    ]);
    const paths = api.mock.calls.map(([path]) => path);
    expect(paths.indexOf(driftPath(OTHER_SHA))).toBe(paths.indexOf(RUNS_PATH) + 1);
  });

  it.each(["main", "9a3f6c2", undefined])(
    "skips the drift comparison and refuses when the run's commit is %s",
    (head_sha) => {
      const api = githubApi({ [RUNS_PATH]: [{ workflow_runs: [scheduledRun({ head_sha })] }] });
      expect(evaluate({ ...scope, api }).reasons).toEqual([UNLISTED]);
      const compares = api.mock.calls.map(([path]) => path).filter((p) => p.includes("/compare/"));
      expect(compares).toEqual([COMPARE_PATH]);
    },
  );

  it("binds the refresh commit to the run the runs list reports, any attempt of it", () => {
    const retried = githubApi({
      [RUNS_PATH]: [{ workflow_runs: [scheduledRun({ run_attempt: 2 })] }],
    });
    expect(evaluate({ ...scope, api: retried })).toEqual({
      action: "merge",
      reasons: [],
      ...identity,
      refreshRunAttempt: 2,
    });
    const other = githubApi({
      [RUNS_PATH]: [{ workflow_runs: [scheduledRun({ id: RUN_ID + 1 })] }],
    });
    expect(evaluate({ ...scope, api: other }).reasons).toEqual([otherRun(RUN_ID, 1)]);
  });

  it("holds the commit and its push to the finish time the runs list reports", () => {
    const early = githubApi({
      [RUNS_PATH]: [{ workflow_runs: [scheduledRun({ updated_at: "2026-12-14T12:30:00Z" })] }],
    });
    expect(evaluate({ ...scope, api: early }).reasons).toEqual([DURING, PUSH_TIME]);
  });

  it("reads the delivery push time from the activity record", () => {
    const api = githubApi({
      [ACTIVITY_PATH]: [deliveryPush({ timestamp: "2026-12-20T09:00:00Z" })],
    });
    const later = { ...scope, now: Date.parse("2026-12-20T09:30:00Z") };
    expect(evaluate({ ...later, api }).reasons).toEqual([PUSH_TIME]);
  });

  it("refuses the pull request when a newer production run failed", () => {
    const api = githubApi({
      [RUNS_PATH]: [
        {
          workflow_runs: [
            scheduledRun(),
            scheduledRun({
              id: RUN_ID + 1,
              event: "workflow_dispatch",
              created_at: "2026-12-14T12:50:00Z",
              updated_at: "2026-12-14T12:55:00Z",
              conclusion: "failure",
            }),
          ],
        },
      ],
    });
    expect(evaluate({ ...scope, api }).reasons).toEqual(
      expect.arrayContaining([
        "the latest production refresh did not succeed (failure)",
        otherRun(RUN_ID, 1),
      ]),
    );
  });

  it.each<[string, unknown]>([
    ["an empty activity list", []],
    ["an error object", { message: "Not Found" }],
    ["null", null],
  ])("refuses when the activity response is %s", (_label, response) => {
    const api = githubApi({ [ACTIVITY_PATH]: response });
    expect(evaluate({ ...scope, api })).toEqual({
      action: "none",
      reasons: [PUSHED_BY, PUSH_TIME],
      ...identity,
    });
  });

  it("follows the activity record past older entries to the delivery push", () => {
    const api = githubApi({
      [ACTIVITY_PATH]: [
        deliveryPush(),
        push(PREVIOUS_SHA, OTHER_SHA, { actor: { login: "JadenRazo" } }),
      ],
    });
    expect(evaluate({ ...scope, api }).action).toBe("merge");
  });

  it.each([
    ["the activity record", ACTIVITY_PATH],
    ["the commit list", COMMITS_PATH],
    ["main's drift", driftPath(BASE_SHA)],
  ])("throws when %s cannot be read", (_label, path) => {
    const api = githubApi({ [path]: new Error("HTTP 403: Resource not accessible") });
    expect(() => evaluate({ ...scope, api })).toThrow("HTTP 403");
  });

  it("throws when the pull request head moves between the list and the single read", () => {
    const api = githubApi({ [`${repo}/pulls/64`]: pullRequest({ head: headAt(OTHER_SHA) }) });
    expect(() => evaluate({ ...scope, api })).toThrow(
      "the pull request head moved during evaluation",
    );
  });

  it("returns none without further requests when no pull request is open", () => {
    const api = githubApi({ [PULLS_PATH]: [] });
    expect(evaluate({ ...scope, api })).toEqual({
      action: "none",
      reasons: ["no pricing refresh pull request is open"],
    });
    expect(api.mock.calls).toEqual([[PULLS_PATH]]);
  });

  it("does not read the contents of a file that is not verification metadata", () => {
    const files = [...metadataFiles(), modified("src/pricing/aws/fallback-data.ts")];
    const api = githubApi({ [COMPARE_PATH]: comparison({ files }) });
    const decision = evaluate({ ...scope, api });
    expect(decision.action).toBe("none");
    expect(decision.reasons).toEqual([
      "src/pricing/aws/fallback-data.ts is not verification metadata",
      DISAGREE,
    ]);
    expect(api.mock.calls.filter(([path]) => String(path).includes("/contents/src/"))).toEqual([]);
  });

  it.each<[string, unknown]>([
    ["a symlink", { ...encoded(awsHead), type: "symlink" }],
    ["a directory listing", [encoded(awsHead)]],
    ["content that is not base64", { ...encoded(awsHead), encoding: "none", content: "" }],
    ["a size over 1 MiB", { ...encoded(awsHead), size: 1024 * 1024 + 1 }],
    ["a size of zero", { ...encoded(awsHead), size: 0 }],
    ["invalid JSON", fileEntry("{not json")],
    ["a JSON array", encoded([awsHead])],
    ["a repeated key", fileEntry(canonical(awsHead).replace("{\n", '{\n  "sku_count": 143,\n'))],
    ["compact one-line JSON", fileEntry(JSON.stringify(awsHead) + "\n")],
    ["no final newline", fileEntry(JSON.stringify(awsHead, null, 2))],
    ["CRLF line endings", fileEntry(canonical(awsHead).replace(/\n/g, "\r\n"))],
    ["four-space indentation", fileEntry(JSON.stringify(awsHead, null, 4) + "\n")],
    ["a byte order mark", fileEntry("﻿" + canonical(awsHead))],
    [
      "a size one byte larger than the content",
      fileEntry(canonical(awsHead), Buffer.byteLength(canonical(awsHead)) + 1),
    ],
    [
      "a size one byte smaller than the content",
      fileEntry(canonical(awsHead), Buffer.byteLength(canonical(awsHead)) - 1),
    ],
  ])("treats %s at the head as not written by the refresh", (_label, entry) => {
    const api = githubApi({ [contentsPath(AWS, HEAD_SHA)]: entry });
    expect(evaluate({ ...scope, api })).toEqual({
      action: "none",
      reasons: [CANONICAL(AWS)],
      ...identity,
    });
  });

  it.each([
    ["the head", HEAD_SHA],
    ["the base", BASE_SHA],
  ])("throws when a metadata file at %s cannot be read", (_label, sha) => {
    const api = githubApi({ [contentsPath(AZURE, sha)]: new Error("HTTP 404: Not Found") });
    expect(() => evaluate({ ...scope, api })).toThrow("HTTP 404: Not Found");
  });

  it.each(["added", "removed", "renamed"])(
    "does not read a metadata file the comparison lists as %s, and refuses it",
    (status) => {
      const files = [modified(AWS), { filename: AZURE, status }, modified(GCP)];
      // A read of the Azure file would throw.
      const api = githubApi({
        [COMPARE_PATH]: comparison({ files }),
        [contentsPath(AZURE, BASE_SHA)]: new Error("HTTP 404: Not Found"),
        [contentsPath(AZURE, HEAD_SHA)]: new Error("HTTP 404: Not Found"),
      });
      expect(evaluate({ ...scope, api })).toEqual({
        action: "none",
        reasons: [`${AZURE} was ${status}, not modified`],
        ...identity,
      });
      expect(api.mock.calls.filter(([path]) => String(path).includes("/contents/"))).toEqual([
        [contentsPath(AWS, BASE_SHA)],
        [contentsPath(AWS, HEAD_SHA)],
        [contentsPath(GCP, BASE_SHA)],
        [contentsPath(GCP, HEAD_SHA)],
      ]);
    },
  );

  it("reads the base commit the same way", () => {
    const repeated = canonical(gcpBase).replace("{\n", '{\n  "currency": "EUR",\n');
    const api = githubApi({ [contentsPath(GCP, BASE_SHA)]: fileEntry(repeated) });
    expect(evaluate({ ...scope, api }).reasons).toEqual([CANONICAL(GCP)]);
  });

  it("finds the committed metadata files in the form the refresh writes", () => {
    for (const path of METADATA_FILES) {
      const text = readFileSync(path, "utf8");
      expect(canonical(JSON.parse(text))).toBe(text);
    }
  });

  it("refuses a metadata change it can read when it is more than re-verification", () => {
    const api = githubApi({
      [contentsPath(GCP, HEAD_SHA)]: encoded({ ...gcpHead, refresh_policy: "curated" }),
    });
    expect(evaluate({ ...scope, api }).reasons).toEqual([`${GCP}: refresh_policy changed`]);
  });

  it("throws without a repository or default branch", () => {
    const api = githubApi();
    expect(() => evaluate({ ...scope, repository: "", api })).toThrow(
      "repository and default branch are required",
    );
    expect(() => evaluate({ ...scope, defaultBranch: undefined, api })).toThrow(
      "repository and default branch are required",
    );
    expect(api).not.toHaveBeenCalled();
  });
});

describe("refresh merge application", () => {
  const PULL = `${repo}/pulls/64`;
  const REF = `${repo}/git/ref/heads/main`;
  const MERGE_BODY = {
    sha: HEAD_SHA,
    merge_method: "squash",
    commit_title: "chore(pricing): weekly fallback refresh (#64)",
  };
  const decided = (action: string, change: Json = {}) => ({
    action,
    reasons: [],
    ...identity,
    ...change,
  });

  function applyApi(overrides: Record<string, unknown> = {}) {
    const responses: Record<string, unknown> = {
      [PULL]: pullRequest(),
      [REF]: { ref: "refs/heads/main", object: { sha: BASE_SHA } },
      [`${PULL}/merge`]: {
        sha: MERGED_SHA,
        merged: true,
        message: "Pull Request successfully merged",
      },
      [`${PULL}/update-branch`]: {
        message: "Updating pull request branch.",
        url: `https://github.com/${REPOSITORY}/pull/64`,
      },
      [WORKFLOW_PATH]: {
        id: REFRESH_WORKFLOW_ID,
        path: ".github/workflows/refresh-pricing.yml",
        state: "active",
      },
      [RUNS_PATH]: [{ workflow_runs: [scheduledRun()] }],
      ...overrides,
    };
    return vi.fn((path: string, _method?: string, _fields?: Json) => {
      if (!(path in responses)) throw new Error(`unexpected API request ${path}`);
      const response = responses[path];
      if (response instanceof Error) throw response;
      return response;
    });
  }

  const run = (decision: Json, api: ReturnType<typeof vi.fn>, change: Json = {}) =>
    apply({
      decision,
      repository: REPOSITORY,
      defaultBranch: "main",
      appSlug: APP_SLUG,
      api,
      now: NOW,
      ...change,
    });
  // Every read apply makes, in order, before its one write.
  const READS = [[PULL], [REF], [WORKFLOW_PATH], [RUNS_PATH, true]];
  const RECHECKED = "the latest production refresh changed after evaluation";

  it("does nothing for a decision of none", () => {
    const api = vi.fn();
    const decision = { action: "none", reasons: ["no pricing refresh pull request is open"] };
    expect(run(decision, api)).toEqual({ applied: false, reason: "nothing to do" });
    expect(api).not.toHaveBeenCalled();
  });

  it.each(["", undefined])("refuses without an App slug (%s)", (appSlug) => {
    const api = vi.fn();
    for (const action of ["merge", "update"]) {
      const result = run(decided(action), api, { appSlug });
      expect(result.applied).toBe(false);
      expect(result.reason).toContain("is not the pricing App[bot]");
    }
    expect(api).not.toHaveBeenCalled();
  });

  it.each(["other-app[bot]", APP_SLUG, "github-actions[bot]", `${APP_LOGIN} `, undefined])(
    "refuses when the pull request author is %s",
    (author) => {
      const api = vi.fn();
      for (const action of ["merge", "update"]) {
        expect(run(decided(action, { author }), api)).toEqual({
          applied: false,
          reason: `the pull request author ${author} is not ${APP_LOGIN}`,
        });
      }
      expect(api).not.toHaveBeenCalled();
    },
  );

  it("reads the pull request, main and the latest refresh run again, then squash merges pinned to the evaluated head", () => {
    const api = applyApi();
    expect(run(decided("merge"), api)).toEqual({
      applied: true,
      reason: `merged as ${MERGED_SHA}`,
    });
    expect(api.mock.calls).toEqual([...READS, [`${PULL}/merge`, "PUT", MERGE_BODY]]);
  });

  it("reads the pull request, main and the latest refresh run again, then updates the branch pinned to the evaluated head", () => {
    const api = applyApi();
    expect(run(decided("update"), api)).toEqual({
      applied: true,
      reason: "branch update requested",
    });
    expect(api.mock.calls).toEqual([
      ...READS,
      [`${PULL}/update-branch`, "PUT", { expected_head_sha: HEAD_SHA }],
    ]);
  });

  it.each<[string, unknown]>([
    ["closed", pullRequest({ state: "closed" })],
    ["merged by someone else", pullRequest({ state: "closed", merged: true })],
    ["moved to another head", pullRequest({ head: headAt(OTHER_SHA) })],
    [
      "moved to a fork",
      pullRequest({
        head: { ref: REFRESH_BRANCH, sha: HEAD_SHA, repo: { full_name: "someone/CloudCostMCP" } },
      }),
    ],
    [
      "retargeted to another branch",
      pullRequest({ base: { ref: "release", repo: { full_name: REPOSITORY } } }),
    ],
    [
      "based in another repository",
      pullRequest({ base: { ref: "main", repo: { full_name: "someone/CloudCostMCP" } } }),
    ],
    ["shown with another author", pullRequest({ user: { login: "other-app[bot]", type: "Bot" } })],
    ["not returned", null],
    ["converted to a draft", pullRequest({ draft: true })],
    ["returned without a draft field", withoutDraft()],
  ])("does not act when the pull request was %s after evaluation", (_label, current) => {
    for (const action of ["merge", "update"]) {
      const api = applyApi({ [PULL]: current });
      expect(run(decided(action), api)).toEqual({
        applied: false,
        reason: "the pull request changed after it was evaluated",
      });
      expect(api.mock.calls).toEqual([[PULL]]);
    }
  });

  it.each<[string, Json, unknown]>([
    ["main moved", {}, { object: { sha: OTHER_SHA } }],
    ["main could not be read", {}, null],
    ["the decision names no base", { baseSha: undefined }, { object: {} }],
    ["the decision names a short base", { baseSha: "9a3f6c2" }, { object: { sha: "9a3f6c2" } }],
  ])("does not act when %s", (_label, change, ref) => {
    for (const action of ["merge", "update"]) {
      const api = applyApi({ [REF]: ref });
      expect(run(decided(action, change), api)).toEqual({
        applied: false,
        reason: "main moved after the pull request was evaluated",
      });
      expect(api.mock.calls).toEqual([[PULL], [REF]]);
    }
  });

  it.each<[string, unknown]>([
    ["merged is false", { merged: false, message: "Pull Request is not mergeable" }],
    ["merged is the string true", { merged: "true", sha: MERGED_SHA }],
    ["no merge commit is named", { merged: true }],
    ["the merge commit id is short", { merged: true, sha: "6b3e8d1" }],
    ["the response is empty", null],
  ])("does not report a merge GitHub did not confirm: %s", (_label, response) => {
    const api = applyApi({ [`${PULL}/merge`]: response });
    expect(run(decided("merge"), api)).toEqual({
      applied: false,
      reason: "GitHub did not confirm the merge",
    });
    expect(api.mock.calls).toEqual([...READS, [`${PULL}/merge`, "PUT", MERGE_BODY]]);
  });

  const later = { created_at: "2026-12-14T12:59:00Z", updated_at: "2026-12-14T12:59:30Z" };
  it.each<[string, Json, unknown]>([
    [
      "a newer production run succeeded",
      {},
      [{ workflow_runs: [scheduledRun(), scheduledRun({ id: RUN_ID + 1, ...later })] }],
    ],
    [
      "a newer production run started",
      {},
      [
        {
          workflow_runs: [
            scheduledRun(),
            scheduledRun({ id: RUN_ID + 1, ...later, status: "in_progress", conclusion: null }),
          ],
        },
      ],
    ],
    ["the run has a newer attempt", {}, [{ workflow_runs: [scheduledRun({ run_attempt: 2 })] }]],
    [
      "the same run is in progress",
      {},
      [{ workflow_runs: [scheduledRun({ status: "in_progress", conclusion: null })] }],
    ],
    ["the same run failed", {}, [{ workflow_runs: [scheduledRun({ conclusion: "failure" })] }]],
    ["no production run is listed", {}, [{ workflow_runs: [] }]],
    ["the decision names no refresh run", { refreshRunId: undefined }, undefined],
    ["the decision names the run as a string", { refreshRunId: String(RUN_ID) }, undefined],
    ["the decision names no attempt", { refreshRunAttempt: undefined }, undefined],
  ])("does not write when %s", (_label, change, runs) => {
    for (const action of ["merge", "update"]) {
      const api = applyApi(runs === undefined ? {} : { [RUNS_PATH]: runs });
      expect(run(decided(action, change), api)).toEqual({ applied: false, reason: RECHECKED });
      expect(api.mock.calls).toEqual(READS);
    }
  });

  it.each<[string, Json]>([
    [
      "a preview dispatch",
      { event: "workflow_dispatch", display_title: "Refresh Pricing (preview)" },
    ],
    ["a run on another branch", { head_branch: "feature/x" }],
  ])("is not stopped by a newer run that is %s", (_label, change) => {
    const newer = scheduledRun({ id: RUN_ID + 1, ...later, conclusion: "failure", ...change });
    const api = applyApi({ [RUNS_PATH]: [{ workflow_runs: [scheduledRun(), newer] }] });
    expect(run(decided("merge"), api)).toEqual({
      applied: true,
      reason: `merged as ${MERGED_SHA}`,
    });
  });

  it.each<[string, Record<string, unknown>, string]>([
    [
      "the refresh workflow is disabled",
      {
        [WORKFLOW_PATH]: {
          id: REFRESH_WORKFLOW_ID,
          path: ".github/workflows/refresh-pricing.yml",
          state: "disabled_manually",
        },
      },
      "the current pricing refresh workflow is missing or disabled",
    ],
    [
      "the runs list is not a list of pages",
      { [RUNS_PATH]: { workflow_runs: [] } },
      "invalid paginated refresh run response",
    ],
    [
      "the runs list cannot be read",
      { [RUNS_PATH]: new Error("HTTP 502: Bad Gateway") },
      "HTTP 502",
    ],
  ])("throws, without writing, when %s", (_label, overrides, message) => {
    const api = applyApi(overrides);
    expect(() => run(decided("merge"), api)).toThrow(message);
    expect(api.mock.calls.filter(([, method]) => method === "PUT")).toEqual([]);
  });

  it("lets a failed request reach the command, which records it", () => {
    const api = applyApi({
      [`${PULL}/merge`]: new Error("HTTP 405: Required status check is expected"),
    });
    expect(() => run(decided("merge"), api)).toThrow("HTTP 405");
  });
});

// The apply step does not act on the decision the evaluate step recorded. It
// decides again from scratch and acts only when every part of the answer is
// the same.
describe("refresh merge confirmation before acting", () => {
  const PULL = `${repo}/pulls/64`;
  const MAIN_REF = `${repo}/git/ref/heads/main`;
  const MERGE_BODY = {
    sha: HEAD_SHA,
    merge_method: "squash",
    commit_title: "chore(pricing): weekly fallback refresh (#64)",
  };
  const writes = {
    [`${PULL}/merge`]: {
      sha: MERGED_SHA,
      merged: true,
      message: "Pull Request successfully merged",
    },
    [`${PULL}/update-branch`]: { message: "Updating pull request branch." },
  };
  // Main moved one commit, in a file the refresh does not read.
  const mainMoved = {
    [MAIN_REF]: { ref: "refs/heads/main", object: { sha: MAIN1_SHA } },
    [`${repo}/compare/${MAIN1_SHA}...${HEAD_SHA}?per_page=100`]: comparison({ behind_by: 1 }),
    [`${repo}/compare/${BASE_SHA}...${MAIN1_SHA}?per_page=100`]: drift({
      status: "ahead",
      ahead_by: 1,
      files: [modified("docs/a.md")],
    }),
    [contentsPath(AWS, MAIN1_SHA)]: encoded(awsBase),
    [contentsPath(AZURE, MAIN1_SHA)]: encoded(azureBase),
    [contentsPath(GCP, MAIN1_SHA)]: encoded(gcpBase),
  };
  // A commit pushed over the refresh commit after the first evaluation.
  const {
    commits: _c,
    changed_files: _f,
    ...movedListing
  } = pullRequest({
    head: headAt(OTHER_SHA),
  });
  const headMoved = {
    [PULLS_PATH]: [movedListing],
    [PULL]: pullRequest({ head: headAt(OTHER_SHA) }),
    [`${repo}/compare/${BASE_SHA}...${OTHER_SHA}?per_page=100`]: comparison(),
    [`${repo}/actions/workflows/ci.yml/runs?head_sha=${OTHER_SHA}&event=pull_request&per_page=100`]:
      {
        workflow_runs: [ciRun({ head_sha: OTHER_SHA })],
      },
    [contentsPath(AWS, OTHER_SHA)]: encoded(awsHead),
    [contentsPath(AZURE, OTHER_SHA)]: encoded(azureHead),
    [contentsPath(GCP, OTHER_SHA)]: encoded(gcpHead),
  };
  // Another App holds the pull request and pushed the same branch.
  const otherApp = { login: "other-app[bot]", type: "Bot" };
  const { commits: _c2, changed_files: _f2, ...otherListing } = pullRequest({ user: otherApp });
  const authorChanged = {
    [PULLS_PATH]: [otherListing],
    [PULL]: pullRequest({ user: otherApp }),
    [ACTIVITY_PATH]: [deliveryPush({ actor: { login: "other-app[bot]" } })],
  };

  const decide = (overrides: Record<string, unknown> = {}) =>
    JSON.parse(JSON.stringify(evaluate({ ...scope, api: githubApi({ ...writes, ...overrides }) })));
  const confirm = (decision: unknown, api: ReturnType<typeof vi.fn>, appSlug = APP_SLUG) =>
    confirmAndApply({
      decision,
      repository: REPOSITORY,
      defaultBranch: "main",
      appSlug,
      api,
      now: NOW,
    });
  const writesMade = (api: ReturnType<typeof vi.fn>) =>
    api.mock.calls.filter(([, method]) => method !== undefined && method !== true);

  it("decides again and then merges, with exactly one write", () => {
    const decision = decide();
    expect(decision).toMatchObject({ action: "merge", refreshRunId: RUN_ID, refreshRunAttempt: 1 });
    const reads = githubApi(writes);
    evaluate({ ...scope, api: reads });
    const api = githubApi(writes);
    expect(confirm(decision, api)).toEqual({ applied: true, reason: `merged as ${MERGED_SHA}` });
    const count = reads.mock.calls.length;
    // The second evaluation makes every read the first one made, in order.
    expect(api.mock.calls.slice(0, count)).toEqual(reads.mock.calls);
    expect(api.mock.calls.slice(count)).toEqual([
      [PULL],
      [MAIN_REF],
      [WORKFLOW_PATH],
      [RUNS_PATH, true],
      [`${PULL}/merge`, "PUT", MERGE_BODY],
    ]);
    expect(writesMade(api)).toHaveLength(1);
  });

  it("does not write when the refresh run changes after the second evaluation", () => {
    const decision = decide();
    const inner = githubApi(writes);
    const answers = [
      [{ workflow_runs: [scheduledRun()] }],
      [
        {
          workflow_runs: [
            scheduledRun({ run_attempt: 2, status: "in_progress", conclusion: null }),
          ],
        },
      ],
    ];
    let listed = 0;
    const api = vi.fn((path: string, method?: unknown, fields?: Json) =>
      path === RUNS_PATH ? answers[Math.min(listed++, 1)] : inner(path, method, fields),
    );
    expect(confirm(decision, api)).toEqual({
      applied: false,
      reason: "the latest production refresh changed after evaluation",
    });
    expect(listed).toBe(2);
    expect(writesMade(api)).toEqual([]);
  });

  it("decides again and then updates a branch that is behind, with exactly one write", () => {
    const decision = decide(mainMoved);
    expect(decision).toMatchObject({ action: "update", baseSha: MAIN1_SHA });
    const api = githubApi({ ...writes, ...mainMoved });
    expect(confirm(decision, api)).toEqual({ applied: true, reason: "branch update requested" });
    expect(writesMade(api)).toEqual([
      [`${PULL}/update-branch`, "PUT", { expected_head_sha: HEAD_SHA }],
    ]);
  });

  it.each<[string, Record<string, unknown>, string, string]>([
    [
      "a newer refresh run succeeded",
      {
        [RUNS_PATH]: [
          {
            workflow_runs: [
              scheduledRun(),
              scheduledRun({
                id: RUN_ID + 1,
                created_at: "2026-12-14T12:50:00Z",
                updated_at: "2026-12-14T12:58:00Z",
              }),
            ],
          },
        ],
      },
      "action, refreshRunId",
      "none",
    ],
    [
      "the refresh run has a new attempt",
      { [RUNS_PATH]: [{ workflow_runs: [scheduledRun({ run_attempt: 2 })] }] },
      "refreshRunAttempt",
      "merge",
    ],
    [
      "CI was re-run and now fails",
      {
        [CI_PATH]: {
          workflow_runs: [
            ciRun(),
            ciRun({ id: 49200000002, conclusion: "failure", created_at: "2026-12-14T12:55:00Z" }),
          ],
        },
      },
      "action",
      "none",
    ],
    ["the head moved", headMoved, "action, headSha", "none"],
    ["main moved", mainMoved, "action, baseSha", "update"],
    ["another App now holds the pull request", authorChanged, "author", "merge"],
    [
      "the pull request was closed",
      { [PULLS_PATH]: [] },
      "action, number, headSha, baseSha, author, refreshRunId, refreshRunAttempt",
      "none",
    ],
  ])("does not act when %s", (_label, change, fields, action) => {
    const decision = decide();
    const second = decide(change);
    expect(second.action).toBe(action);
    const api = githubApi({ ...writes, ...change });
    expect(confirm(decision, api)).toEqual({
      applied: false,
      reason: `a second evaluation no longer agrees (${fields}): ${action}`,
      secondDecision: second,
    });
    expect(writesMade(api)).toEqual([]);
  });

  it("does not act on an update when the second evaluation would merge", () => {
    const decision = decide(mainMoved);
    const api = githubApi(writes);
    expect(confirm(decision, api)).toEqual({
      applied: false,
      reason: "a second evaluation no longer agrees (action, baseSha): merge",
      secondDecision: { action: "merge", reasons: [], ...identity },
    });
    expect(writesMade(api)).toEqual([]);
  });

  // The reasons of the second decision are what explain why nothing was done.
  it.each<[string, Json[], string]>([
    [
      "CI was re-run and failed",
      [
        ciRun(),
        ciRun({ id: 49200000002, conclusion: "failure", created_at: "2026-12-14T12:55:00Z" }),
      ],
      "pull-request CI has not succeeded on this head",
    ],
    [
      "GitHub now lists a CI run without a path",
      [ciRun(), ciRun({ id: 49200000002, path: undefined, created_at: "2026-12-14T12:55:00Z" })],
      "a CI run listed for this head is missing the fields that identify it",
    ],
  ])("returns the whole second decision when %s before apply", (_label, runs, why) => {
    const decision = decide();
    expect(decision.action).toBe("merge");
    const api = githubApi({ ...writes, [CI_PATH]: { workflow_runs: runs } });
    expect(confirm(decision, api)).toEqual({
      applied: false,
      reason: "a second evaluation no longer agrees (action): none",
      secondDecision: { action: "none", reasons: [why], ...identity },
    });
    expect(writesMade(api)).toEqual([]);
  });

  it.each<[string, unknown]>([
    ["none", { action: "none", reasons: ["no pricing refresh pull request is open"] }],
    ["an unknown action", { ...identity, action: "close", reasons: [] }],
    ["missing", undefined],
    ["null", null],
  ])("does nothing and reads nothing for a decision that is %s", (_label, decision) => {
    const api = vi.fn();
    expect(confirm(decision, api)).toEqual({ applied: false, reason: "nothing to do" });
    expect(api).not.toHaveBeenCalled();
  });

  it("still requires the App it holds to be the author", () => {
    const api = githubApi(writes);
    expect(confirm(decide(), api, "other-app")).toEqual({
      applied: false,
      reason: `the pull request author ${APP_LOGIN} is not other-app[bot]`,
    });
    expect(writesMade(api)).toEqual([]);
  });

  it("lets a failed read during the second evaluation reach the command", () => {
    const api = githubApi({ ...writes, [ACTIVITY_PATH]: new Error("HTTP 502: Bad Gateway") });
    expect(() => confirm(decide(), api)).toThrow("HTTP 502");
    expect(writesMade(api)).toEqual([]);
  });
});

// The command prints reasons that quote file names and logins taken from the
// pull request, and records a failed request as its decision. A case without
// responses runs the script with a PATH that holds no gh, so any API request
// fails. A case with responses puts a stand-in gh on the PATH that answers from
// them and records each request with the token it was given.
describe("refresh merge command", () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  const PULL = `${repo}/pulls/64`;
  const writes = {
    [`${PULL}/merge`]: {
      sha: MERGED_SHA,
      merged: true,
      message: "Pull Request successfully merged",
    },
  };
  // gh runs a CommonJS file beside it with the node that runs these tests.
  const ghLauncher = `#!/bin/sh\nexec '${process.execPath}' "$0.cjs" "$@"\n`;
  const standInGh = [
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    "const dir = path.dirname(process.argv[1]);",
    "const args = process.argv.slice(2);",
    "const fields = {};",
    "args.forEach((arg, i) => {",
    '  if (arg !== "-f") return;',
    '  const [key, ...rest] = args[i + 1].split("=");',
    '  fields[key] = rest.join("=");',
    "});",
    "const call = {",
    '  method: args[args.indexOf("--method") + 1],',
    "  path: args[args.length - 1],",
    "  token: process.env.GH_TOKEN ?? null,",
    '  paginate: args.includes("--paginate"),',
    "  fields,",
    "};",
    'fs.appendFileSync(path.join(dir, "calls.jsonl"), JSON.stringify(call) + "\\n");',
    'const responses = JSON.parse(fs.readFileSync(path.join(dir, "responses.json"), "utf8"));',
    "if (!(call.path in responses)) {",
    '  process.stderr.write("gh: Not Found (HTTP 404)\\n");',
    "  process.exit(1);",
    "}",
    "process.stdout.write(JSON.stringify(responses[call.path]));",
    "",
  ].join("\n");
  type Call = {
    method: string;
    path: string;
    token: string | null;
    paginate: boolean;
    fields: Json;
  };

  function command(
    mode: string,
    receipt: unknown,
    env: Record<string, string> = {},
    responses?: Record<string, unknown>,
  ) {
    const root = mkdtempSync(join(tmpdir(), "refresh-merge-cli-"));
    roots.push(root);
    const summary = join(root, "summary.md");
    const output = join(root, "output");
    const decisionFile = join(root, "refresh-merge.json");
    const calls = join(root, "calls.jsonl");
    if (receipt !== undefined) writeFileSync(decisionFile, JSON.stringify(receipt));
    if (responses !== undefined) {
      writeFileSync(join(root, "gh"), ghLauncher, { mode: 0o755 });
      writeFileSync(join(root, "gh.cjs"), standInGh);
      writeFileSync(join(root, "responses.json"), JSON.stringify(responses));
    }
    // The fixtures are dated; the command reads the same clock the tests use.
    const clock = join(root, "clock.mjs");
    writeFileSync(clock, `Date.now = () => ${NOW};\n`);
    const script = resolve("scripts/refresh-merge.mjs");
    const result = spawnSync(
      process.execPath,
      ["--import", pathToFileURL(clock).href, script, mode],
      {
        cwd: root,
        env: {
          PATH: root,
          GITHUB_REPOSITORY: REPOSITORY,
          GITHUB_STEP_SUMMARY: summary,
          GITHUB_OUTPUT: output,
          ...env,
        },
        encoding: "utf8",
      },
    );
    const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");
    return {
      result,
      summary: read(summary),
      output: read(output),
      receipt: JSON.parse(read(decisionFile) || "null"),
      calls: read(calls)
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Call),
    };
  }

  // The decision the evaluate step records for the fixture pull request.
  const recorded = () => JSON.parse(JSON.stringify(evaluate({ ...scope, api: githubApi() })));
  const reads = (calls: Call[]) => calls.filter((call) => call.method === "GET");

  it("records a failed evaluation as a decision to do nothing, and fails the step", () => {
    const run = command("evaluate", undefined, { DEFAULT_BRANCH: "main" });
    const reason = "evaluation failed: spawnSync gh ENOENT";
    expect(run.result.status).toBe(1);
    expect(run.receipt).toEqual({
      decision: { action: "none", reasons: [reason] },
      applied: false,
    });
    expect(run.output).toBe("action=none\n");
    expect(run.result.stdout).toBe(
      `Pricing refresh pull request: none; decision: none\n- ${reason}\n`,
    );
    expect(run.summary).toBe(run.result.stdout);
  });

  it("records a failed request while deciding again, and fails the step", () => {
    const decision = { ...identity, action: "merge", reasons: [] };
    const run = command(
      "apply",
      { decision, applied: false },
      { APP_SLUG, DEFAULT_BRANCH: "main" },
    );
    const reason = "request failed: spawnSync gh ENOENT";
    expect(run.result.status).toBe(1);
    expect(run.receipt).toEqual({ decision, applied: false, reason });
    expect(run.result.stdout).toBe(`Not applied: ${reason}\n`);
    expect(run.output).toBe("");
  });

  it("prints each line as printable ASCII with no workflow command in it", () => {
    const name = "x\n::error title=forged::injected‮é ##[error]forged ###[warning]again";
    const run = command(
      "evaluate",
      undefined,
      { DEFAULT_BRANCH: "main", GH_TOKEN: "read-token" },
      apiResponses({ [COMPARE_PATH]: comparison({ files: [...metadataFiles(), modified(name)] }) }),
    );
    const lines = [
      `Pricing refresh pull request: https://github.com/${REPOSITORY}/pull/64; decision: none`,
      "- x?::error title=forged::injected?? # #[error]forged ## #[warning]again is not verification metadata",
      `- ${DISAGREE}`,
    ];
    expect(run.result.stderr).toBe("");
    expect(run.result.status).toBe(0);
    expect(run.result.stdout).toBe(lines.join("\n") + "\n");
    expect(run.summary).toBe(run.result.stdout);
    expect(run.result.stdout).not.toContain("##[");
    expect(run.result.stdout.split("\n").some((l) => l.trimStart().startsWith("::"))).toBe(false);
    expect(run.receipt.decision.reasons).toEqual([
      `${name} is not verification metadata`,
      DISAGREE,
    ]);
  });

  it("evaluates with the read token only, even when an App token is present", () => {
    const run = command(
      "evaluate",
      undefined,
      { DEFAULT_BRANCH: "main", GH_TOKEN: "read-token", APP_TOKEN: "app-token" },
      apiResponses(),
    );
    expect(run.result.stderr).toBe("");
    expect(run.result.status).toBe(0);
    expect(run.output).toBe("action=merge\n");
    expect(run.receipt).toEqual({ decision: recorded(), applied: false });
    expect(run.calls.length).toBeGreaterThan(0);
    for (const call of run.calls)
      expect(call).toMatchObject({ method: "GET", token: "read-token" });
    expect(run.calls.filter((call) => call.paginate).map((call) => call.path)).toEqual([RUNS_PATH]);
  });

  it("decides again with the read token and makes the one write with the App token", () => {
    const decision = recorded();
    const run = command(
      "apply",
      { decision, applied: false },
      { APP_SLUG, DEFAULT_BRANCH: "main", GH_TOKEN: "read-token", APP_TOKEN: "app-token" },
      apiResponses(writes),
    );
    expect(run.result.stderr).toBe("");
    expect(run.result.status).toBe(0);
    expect(run.result.stdout).toBe(`Applied: merged as ${MERGED_SHA}\n`);
    expect(run.receipt).toEqual({ decision, applied: true, reason: `merged as ${MERGED_SHA}` });
    expect(run.calls.filter((call) => call.method !== "GET")).toEqual([
      {
        method: "PUT",
        path: `${PULL}/merge`,
        token: "app-token",
        paginate: false,
        fields: {
          sha: HEAD_SHA,
          merge_method: "squash",
          commit_title: "chore(pricing): weekly fallback refresh (#64)",
        },
      },
    ]);
    expect(run.calls.at(-1)?.method).toBe("PUT");
    for (const call of reads(run.calls)) expect(call.token).toBe("read-token");
    // Every read of the evaluation is made again, then the pull request, main and the
    // latest refresh run once more.
    const evaluation = githubApi();
    evaluate({ ...scope, api: evaluation });
    expect(reads(run.calls).map((call) => call.path)).toEqual([
      ...evaluation.mock.calls.map(([path]) => path),
      PULL,
      `${repo}/git/ref/heads/main`,
      WORKFLOW_PATH,
      RUNS_PATH,
    ]);
  });

  it("refuses to write without an App token, after deciding again", () => {
    const decision = recorded();
    const run = command(
      "apply",
      { decision, applied: false },
      { APP_SLUG, DEFAULT_BRANCH: "main", GH_TOKEN: "read-token" },
      apiResponses(writes),
    );
    const reason = "request failed: no App token for a write request";
    expect(run.result.status).toBe(1);
    expect(run.receipt).toEqual({ decision, applied: false, reason });
    expect(run.result.stdout).toBe(`Not applied: ${reason}\n`);
    expect(run.calls.length).toBeGreaterThan(0);
    for (const call of run.calls)
      expect(call).toMatchObject({ method: "GET", token: "read-token" });
  });

  it("does not write when the second evaluation disagrees with the recorded one", () => {
    const decision = recorded();
    const failedLater = {
      workflow_runs: [
        ciRun(),
        ciRun({ id: 49200000002, conclusion: "failure", created_at: "2026-12-14T12:55:00Z" }),
      ],
    };
    const run = command(
      "apply",
      { decision, applied: false },
      { APP_SLUG, DEFAULT_BRANCH: "main", GH_TOKEN: "read-token", APP_TOKEN: "app-token" },
      apiResponses({ ...writes, [CI_PATH]: failedLater }),
    );
    const reason = "a second evaluation no longer agrees (action): none";
    const why = "pull-request CI has not succeeded on this head";
    expect(run.result.status).toBe(1);
    expect(run.result.stderr).toBe("");
    // The receipt keeps the first decision as it was, and the second one whole.
    expect(run.receipt).toEqual({
      decision,
      applied: false,
      reason,
      secondDecision: { action: "none", reasons: [why], ...identity },
    });
    expect(run.result.stdout).toBe(`Not applied: ${reason}\n- ${why}\n`);
    expect(run.summary).toBe(run.result.stdout);
    for (const call of run.calls)
      expect(call).toMatchObject({ method: "GET", token: "read-token" });
  });

  it("prints the second decision's reasons as printable ASCII with no workflow command", () => {
    const decision = recorded();
    const name = "x\n::error title=forged::injected ##[error]forged";
    const run = command(
      "apply",
      { decision, applied: false },
      { APP_SLUG, DEFAULT_BRANCH: "main", GH_TOKEN: "read-token", APP_TOKEN: "app-token" },
      apiResponses({
        ...writes,
        [COMPARE_PATH]: comparison({ files: [...metadataFiles(), modified(name)] }),
      }),
    );
    const reason = "a second evaluation no longer agrees (action): none";
    expect(run.result.status).toBe(1);
    expect(run.result.stdout).toBe(
      [
        `Not applied: ${reason}`,
        "- x?::error title=forged::injected # #[error]forged is not verification metadata",
        `- ${DISAGREE}`,
        "",
      ].join("\n"),
    );
    expect(run.summary).toBe(run.result.stdout);
    expect(run.receipt.secondDecision.reasons).toEqual([
      `${name} is not verification metadata`,
      DISAGREE,
    ]);
    expect(run.calls.filter((call) => call.method !== "GET")).toEqual([]);
  });

  it("fails the evaluation when a metadata file cannot be read", () => {
    const responses = apiResponses();
    delete responses[contentsPath(AWS, HEAD_SHA)];
    const run = command(
      "evaluate",
      undefined,
      { DEFAULT_BRANCH: "main", GH_TOKEN: "read-token" },
      responses,
    );
    expect(run.result.status).toBe(1);
    expect(run.output).toBe("action=none\n");
    expect(run.receipt).toEqual({
      decision: {
        action: "none",
        reasons: [
          `evaluation failed: Command failed: gh api --method GET ${contentsPath(AWS, HEAD_SHA)}`,
        ],
      },
      applied: false,
    });
  });
});

const flat = (text: string | undefined) => (text ?? "").replace(/\s+/g, " ");

describe("merge controller workflow contract", () => {
  const workflow = parse(readFileSync(".github/workflows/refresh-pricing-merge.yml", "utf8"));
  const job: Job = workflow.jobs.merge;
  const steps: Step[] = job.steps ?? [];
  const index = (id: string) => steps.findIndex((s) => s.id === id);
  const decide = steps[index("decide")];
  const token = steps[index("app-token")];
  const applyStep = steps.find((s) => s.run === "node scripts/refresh-merge.mjs apply");

  it("runs on completed CI and refresh runs, and on a manual dispatch that defaults to a dry run", () => {
    expect(Object.keys(workflow.on).sort()).toEqual(["workflow_dispatch", "workflow_run"]);
    expect(workflow.on).not.toHaveProperty("pull_request");
    expect(workflow.on).not.toHaveProperty("pull_request_target");
    expect(workflow.on.workflow_run.workflows).toEqual(["CI", "Refresh Pricing"]);
    expect(workflow.on.workflow_run.types).toEqual(["completed"]);
    expect(workflow.on.workflow_dispatch.inputs.apply).toMatchObject({
      type: "boolean",
      default: false,
    });
  });

  it("reads by default and asks only for read scopes in the job", () => {
    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(Object.keys(workflow.jobs)).toEqual(["merge"]);
    expect(job.permissions).toEqual({
      contents: "read",
      "pull-requests": "read",
      actions: "read",
    });
  });

  it("checks out the default branch only, without credentials, and runs only its own script", () => {
    const checkouts = steps.filter((s) => s.uses?.startsWith("actions/checkout@"));
    expect(checkouts).toHaveLength(1);
    expect(checkouts[0].with?.["persist-credentials"]).toBe(false);
    expect(checkouts[0].with?.ref).toBeUndefined();
    expect(checkouts[0].with?.repository).toBeUndefined();
    for (const step of steps) {
      expect(step.run ?? "").not.toMatch(/\b(npm|npx|tsx)\b/);
      expect(step.uses ?? "").not.toContain("setup-node");
    }
    expect(steps.filter((s) => s.run).map((s) => s.run)).toEqual([
      steps[0].run,
      "node scripts/refresh-merge.mjs evaluate",
      "node scripts/refresh-merge.mjs apply",
    ]);
    expect(steps[0].name).toBe("Require the exact default branch");
  });

  it("restricts the job to the default branch and the two events that can change the answer", () => {
    const condition = flat(job.if);
    for (const part of [
      "github.repository_owner == 'JadenRazo'",
      "github.ref == format('refs/heads/{0}', github.event.repository.default_branch)",
      "github.event_name == 'workflow_dispatch'",
      "github.event.workflow_run.name == 'CI'",
      "github.event.workflow_run.event == 'pull_request'",
      "github.event.workflow_run.head_branch == 'bot/pricing-refresh'",
      "github.event.workflow_run.head_repository.full_name == github.repository",
      "github.event.workflow_run.name == 'Refresh Pricing'",
      "github.event.workflow_run.head_branch == github.event.repository.default_branch",
    ]) {
      expect(condition).toContain(part);
    }
  });

  it("evaluates with the read-only workflow token before any App token exists", () => {
    expect(decide.run).toBe("node scripts/refresh-merge.mjs evaluate");
    expect(decide.env).toEqual({
      GH_TOKEN: "${{ github.token }}",
      DEFAULT_BRANCH: "${{ github.event.repository.default_branch }}",
    });
    expect(index("decide")).toBeGreaterThan(-1);
    expect(index("decide")).toBeLessThan(index("app-token"));
    expect(index("app-token")).toBeLessThan(steps.indexOf(applyStep as Step));
  });

  it("mints the App token only for a decision to act, with the App configured", () => {
    expect(token.uses).toMatch(/^actions\/create-github-app-token@/);
    const condition = flat(token.if);
    expect(condition).toContain(
      "(steps.decide.outputs.action == 'merge' || steps.decide.outputs.action == 'update')",
    );
    // An empty or unexpected decision must not mint a token.
    expect(condition).not.toContain("!= 'none'");
    expect(condition).toContain("vars.PRICING_REFRESH_APP_CLIENT_ID != ''");
    expect(condition).toContain("(github.event_name == 'workflow_run' || inputs.apply)");
    expect(token.with).toMatchObject({
      "permission-contents": "write",
      "permission-pull-requests": "write",
    });
    expect(
      steps
        .filter((s) => JSON.stringify(s).includes("PRICING_REFRESH_APP_PRIVATE_KEY"))
        .map((s) => s.id),
    ).toEqual(["app-token"]);
  });

  it("gives the App token to the apply step alone, beside the read-only token it reads with", () => {
    expect(applyStep?.if).toBe("steps.app-token.outcome == 'success'");
    expect(applyStep?.env).toEqual({
      GH_TOKEN: "${{ github.token }}",
      APP_TOKEN: "${{ steps.app-token.outputs.token }}",
      APP_SLUG: "${{ steps.app-token.outputs.app-slug }}",
      DEFAULT_BRANCH: "${{ github.event.repository.default_branch }}",
    });
    expect(
      steps.filter((s) => JSON.stringify(s).includes("steps.app-token.outputs.token")),
    ).toEqual([applyStep]);
    // No step reads with the App token.
    for (const step of steps) {
      expect([undefined, "${{ github.token }}"]).toContain(step.env?.GH_TOKEN);
    }
  });

  it("keeps the decision as an artifact whatever happens", () => {
    const retain = steps.find((s) => s.uses?.startsWith("actions/upload-artifact@"));
    expect(retain?.if).toBe("always()");
    expect(retain?.with?.path).toBe("refresh-merge.json");
  });

  it.each([".github/workflows/refresh-pricing.yml", ".github/workflows/refresh-pricing-merge.yml"])(
    "pins every action in %s to a full commit SHA",
    (path) => {
      const jobs: Record<string, Job> = parse(readFileSync(path, "utf8")).jobs;
      const uses = Object.values(jobs)
        .flatMap((j) => [j.uses, ...(j.steps ?? []).map((s) => s.uses)])
        .filter((ref): ref is string => typeof ref === "string");
      expect(uses.length).toBeGreaterThan(0);
      for (const ref of uses) expect(ref).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/);
    },
  );
});

// Expression equality in a workflow condition ignores case, so a job condition
// alone accepts refs/heads/Main. Each job that can write starts with a step
// that compares the exact ref in shell.
// Revisions of Refresh Pricing from before the job split read the App
// credentials as PRICING_BOT_CLIENT_ID and PRICING_BOT_PRIVATE_KEY, in the job
// that runs npm ci, and a re-run of an old run uses its old workflow file. Those
// names must never be created, so no workflow may read them. The new names are
// read only where the App token is minted.
describe("pricing App credential names", () => {
  const DIR = ".github/workflows";
  const files = readdirSync(DIR)
    .filter((name) => /\.ya?ml$/.test(name))
    .sort();
  const values = (name: string) => parse(readFileSync(join(DIR, name), "utf8")) as Json;

  it("reads every workflow file, and its parsed values leave comments out", () => {
    expect(files).toEqual(
      expect.arrayContaining(["refresh-pricing.yml", "refresh-pricing-merge.yml"]),
    );
    const sample = parse(
      ["# PRICING_BOT_CLIENT_ID", "run: |", "  echo PRICING_BOT_PRIVATE_KEY # not a comment"].join(
        "\n",
      ),
    );
    expect(JSON.stringify(sample)).not.toContain("PRICING_BOT_CLIENT_ID");
    expect(JSON.stringify(sample)).toContain("PRICING_BOT_PRIVATE_KEY");
  });

  it.each(files)("%s names the old credentials only in comments", (name) => {
    const text = JSON.stringify(values(name));
    for (const old of ["PRICING_BOT_CLIENT_ID", "PRICING_BOT_PRIVATE_KEY", "PRICING_BOT_"]) {
      expect(text).not.toContain(old);
    }
  });

  it("reads the new names only in deliver and in the merge controller", () => {
    const found: string[] = [];
    for (const name of files) {
      const { jobs, ...rest } = values(name);
      if (JSON.stringify(rest).includes("PRICING_REFRESH_APP_")) found.push(`${name} outside jobs`);
      for (const [id, job] of Object.entries((jobs ?? {}) as Json)) {
        if (JSON.stringify(job).includes("PRICING_REFRESH_APP_")) found.push(`${name} ${id}`);
      }
    }
    expect(found.sort()).toEqual([
      "refresh-pricing-merge.yml merge",
      "refresh-pricing.yml deliver",
    ]);
  });

  it.each([
    ["refresh-pricing.yml", "deliver"],
    ["refresh-pricing-merge.yml", "merge"],
  ])("%s reads both new names in job %s, in the token step alone", (name, id) => {
    const job = (values(name).jobs as Record<string, { steps: Step[] }>)[id];
    const step = job.steps.find((s) => s.id === "app-token");
    expect(step?.uses).toMatch(/^actions\/create-github-app-token@/);
    expect(step?.with).toMatchObject({
      "client-id": "${{ vars.PRICING_REFRESH_APP_CLIENT_ID }}",
      "private-key": "${{ secrets.PRICING_REFRESH_APP_PRIVATE_KEY }}",
    });
    expect(flat(step?.if)).toContain("vars.PRICING_REFRESH_APP_CLIENT_ID != ''");
    expect(
      job.steps.filter((s) => JSON.stringify(s).includes("PRICING_REFRESH_APP_")).map((s) => s.id),
    ).toEqual(["app-token"]);
  });
});

describe("exact default branch step", () => {
  const JOBS: [string, string, string][] = [
    [".github/workflows/refresh-pricing-merge.yml", "merge", "actions/checkout@"],
    [".github/workflows/refresh-pricing.yml", "deliver", "actions/create-github-app-token@"],
  ];
  const jobSteps = (path: string, job: string): Step[] =>
    parse(readFileSync(path, "utf8")).jobs[job].steps;
  const runStep = (script: string, ref: string) =>
    spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", script], {
      env: { PATH: "/usr/bin:/bin", GITHUB_REF: ref, DEFAULT_BRANCH: "main" },
      encoding: "utf8",
    });

  it.each(JOBS)("is the first step of %s job %s, directly before %s", (path, job, next) => {
    const steps = jobSteps(path, job);
    expect(steps[0]).toMatchObject({
      name: "Require the exact default branch",
      env: { DEFAULT_BRANCH: "${{ github.event.repository.default_branch }}" },
    });
    expect(steps[0].if).toBeUndefined();
    expect(steps[0].uses).toBeUndefined();
    expect(steps.findIndex((s) => s.uses?.startsWith(next))).toBe(1);
  });

  it.each(JOBS)("in %s job %s, passes the exact default branch", (path, job) => {
    const result = runStep(String(jobSteps(path, job)[0].run), "refs/heads/main");
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
  });

  it.each(
    JOBS.flatMap(([path, job]) =>
      [
        "refs/heads/Main",
        "refs/heads/MAIN",
        "refs/tags/main",
        "refs/heads/release",
        "refs/heads/main/next",
        "refs/pull/64/merge",
        "",
      ].map((ref) => [path, job, ref]),
    ),
  )("in %s job %s, stops on the ref %j", (path, job, ref) => {
    const result = runStep(String(jobSteps(path, job)[0].run), ref);
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/^::error::.* only from refs\/heads\/main, not /);
  });
});

// The deliver job copies files that came from the job running third-party code.
// Run its shell step against crafted artifacts to show what it accepts.
describe("deliver job artifact handling", () => {
  const workflow = parse(readFileSync(".github/workflows/refresh-pricing.yml", "utf8"));
  const script: string = (workflow.jobs.deliver.steps as Step[]).find(
    (s) => s.name === "Apply generated files",
  )?.run as string;
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function runApply(prepare: (out: string, work: string) => void) {
    const root = mkdtempSync(join(tmpdir(), "refresh-apply-"));
    roots.push(root);
    const out = join(root, "refresh-out");
    const work = join(root, "work");
    mkdirSync(out);
    mkdirSync(work);
    prepare(out, work);
    const result = spawnSync("bash", ["-c", script], {
      cwd: work,
      env: { PATH: process.env.PATH, RUNNER_TEMP: root },
      encoding: "utf8",
    });
    return { result, work };
  }

  function place(base: string, path: string, text: string) {
    mkdirSync(join(base, path, ".."), { recursive: true });
    writeFileSync(join(base, path), text);
  }

  it("copies regular files into the refreshed directories and ignores every other path", () => {
    const { result, work } = runApply((out, work) => {
      spawnSync("git", ["init", "-q"], { cwd: work });
      place(out, AWS, "{}\n");
      place(out, ".github/workflows/ci.yml", "on: push\n");
      place(out, "package.json", "{}\n");
    });
    expect(result.status).toBe(0);
    expect(readFileSync(join(work, AWS), "utf8")).toBe("{}\n");
    expect(existsSync(join(work, ".github"))).toBe(false);
    expect(existsSync(join(work, "package.json"))).toBe(false);
  });

  it("fails on a symlink inside a refreshed directory before copying it", () => {
    const { result, work } = runApply((out) => {
      place(out, AWS, "{}\n");
      symlinkSync("/etc/passwd", join(out, "data/aws-pricing/compute.json"));
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("contains something that is not a regular file");
    expect(existsSync(join(work, "data/aws-pricing"))).toBe(false);
  });

  it("fails when a refreshed directory is itself a symlink", () => {
    const { result } = runApply((out, work) => {
      place(work, "elsewhere/metadata.json", "{}\n");
      mkdirSync(join(out, "data"), { recursive: true });
      symlinkSync(join(work, "elsewhere"), join(out, "data/gcp-pricing"));
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("generated output data/gcp-pricing is not a directory");
  });

  it.each([
    ["a .git directory", "data/aws-pricing", ".git/hooks/post-checkout"],
    ["a .gitattributes file", "data/aws-pricing", ".gitattributes"],
    ["a nested dotfile", "src/pricing", "aws/.cache/fallback-data.ts"],
    ["a hidden file beside a price table", "data/gcp-pricing", ".compute-engine.json"],
  ])("fails on %s before copying anything", (_label, dir, hidden) => {
    const { result, work } = runApply((out) => {
      place(out, `${dir}/metadata.json`, "{}\n");
      place(out, `${dir}/${hidden}`, "x\n");
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      `generated output under ${dir} contains a hidden file or directory`,
    );
    expect(existsSync(join(work, "data"))).toBe(false);
    expect(existsSync(join(work, "src"))).toBe(false);
  });

  it("fails when nothing lands under the refreshed paths", () => {
    const { result, work } = runApply((out) => {
      place(out, ".github/workflows/ci.yml", "on: push\n");
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("produced no files under the refreshed paths");
    expect(existsSync(join(work, ".github"))).toBe(false);
  });

  it.each<[string, (out: string) => void, string]>([
    [
      "a hidden file",
      (out) => place(out, "data/gcp-pricing/.compute-engine.json", "{}\n"),
      "generated output under data/gcp-pricing contains a hidden file or directory",
    ],
    [
      "a symlink",
      (out) => {
        mkdirSync(join(out, "data/gcp-pricing"), { recursive: true });
        symlinkSync("/etc/passwd", join(out, "data/gcp-pricing/compute-engine.json"));
      },
      "generated output under data/gcp-pricing contains something that is not a regular file",
    ],
  ])(
    "checks all four directories before copying any: %s in the last leaves the first untouched",
    (_label, spoil, message) => {
      const { result, work } = runApply((out) => {
        place(out, "src/pricing/aws/fallback-data.ts", "export {};\n");
        place(out, AWS, "{}\n");
        spoil(out);
      });
      expect(result.status).toBe(1);
      expect(result.stdout).toContain(message);
      expect(existsSync(join(work, "src"))).toBe(false);
      expect(existsSync(join(work, "data"))).toBe(false);
    },
  );

  function manyFiles(count: number, outside = 0) {
    return runApply((out, work) => {
      spawnSync("git", ["init", "-q"], { cwd: work });
      for (let i = 0; i < count - outside; i += 1) {
        place(out, `data/aws-pricing/part-${i}.json`, "{}\n");
      }
      for (let i = 0; i < outside; i += 1) place(out, `.github/extra-${i}.yml`, "x\n");
    });
  }

  it("accepts an artifact of 200 files", () => {
    const { result, work } = manyFiles(200);
    expect(result.status).toBe(0);
    expect(existsSync(join(work, "data/aws-pricing/part-199.json"))).toBe(true);
  });

  it.each([
    ["201 files under a refreshed directory", 0],
    ["201 files counting the paths it would ignore", 2],
  ])("refuses an artifact of %s before copying anything", (_label, outside) => {
    const { result, work } = manyFiles(201, outside);
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(
      /generated output is 201 files and \d+ bytes, beyond what a refresh writes/,
    );
    expect(existsSync(join(work, "data"))).toBe(false);
  });

  // Sparse files give the artifact its apparent size without writing it.
  function sized(bytes: number) {
    return runApply((out, work) => {
      spawnSync("git", ["init", "-q"], { cwd: work });
      place(out, AWS, "{}\n");
      place(out, "data/gcp-pricing/compute-engine.json", "");
      truncateSync(join(out, "data/gcp-pricing/compute-engine.json"), bytes);
    });
  }

  it("accepts an artifact a little under 20 MiB", () => {
    const { result, work } = sized(19 * 1024 * 1024);
    expect(result.status).toBe(0);
    expect(existsSync(join(work, "data/gcp-pricing/compute-engine.json"))).toBe(true);
  });

  it("refuses an artifact over 20 MiB before copying anything", () => {
    const { result, work } = sized(20 * 1024 * 1024 + 1);
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(
      /generated output is 2 files and \d+ bytes, beyond what a refresh writes/,
    );
    expect(existsSync(join(work, "data"))).toBe(false);
  });
});

// What the refresh workflow hands the controller: an unconfirmed-price count
// read from the refresh script's receipt, the trailers in the refresh commit,
// and a failure issue that says which part failed.
describe("refresh workflow hand-off to the controller", () => {
  const workflow = parse(readFileSync(".github/workflows/refresh-pricing.yml", "utf8"));
  const refreshJob: Job = workflow.jobs.refresh;
  const refreshStep = (refreshJob.steps ?? []).find((s) => s.id === "refresh") as Step;
  const open = (workflow.jobs.deliver.steps as Step[]).find(
    (s) => s.name === "Open pricing refresh PR",
  ) as Step;
  const template = String(open.with?.["commit-message"]);
  const EXPRESSION = /\$\{\{\s*([^}]+?)\s*\}\}/g;
  const sample: Record<string, string> = {
    "github.run_id": String(RUN_ID),
    "github.run_attempt": "2",
    "needs.refresh.outputs.exit": "0",
    "needs.refresh.outputs.unverified": "0",
    "needs.refresh.outputs.changed_prices": "0",
  };
  const render = (values: Record<string, string>) =>
    template.replace(EXPRESSION, (_match, name: string) => {
      if (!(name in values)) throw new Error(`unexpected expression ${name}`);
      return values[name];
    });
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function scratch(prefix: string) {
    const root = mkdtempSync(join(tmpdir(), prefix));
    roots.push(root);
    const bin = join(root, "bin");
    mkdirSync(bin);
    return { root, bin };
  }

  it("writes into the refresh commit exactly the trailers the controller reads", () => {
    expect([...template.matchAll(EXPRESSION)].map((m) => m[1]).sort()).toEqual(
      Object.keys(sample).sort(),
    );
    const lines = template.split("\n");
    for (const line of [
      "Refresh-Run: ${{ github.run_id }}/${{ github.run_attempt }}",
      "Refresh-Exit: ${{ needs.refresh.outputs.exit }}",
      "Refresh-Unverified: ${{ needs.refresh.outputs.unverified }}",
      "Refresh-Changed: ${{ needs.refresh.outputs.changed_prices }}",
    ]) {
      expect(lines).toContain(line);
    }
    expect(deliveryStamp(render(sample))).toEqual({
      runId: RUN_ID,
      runAttempt: 2,
      exit: 0,
      unverified: 0,
      changed: 0,
    });
  });

  it.each([
    [
      "the refresh step did not run",
      { "needs.refresh.outputs.exit": "", "needs.refresh.outputs.unverified": "" },
    ],
    ["the unconfirmed count is unknown", { "needs.refresh.outputs.unverified": "" }],
    ["the changed count is unknown", { "needs.refresh.outputs.changed_prices": "" }],
  ])("writes trailers the controller refuses when %s", (_label, change) => {
    expect(deliveryStamp(render({ ...sample, ...change }))).toBeNull();
  });

  it("writes trailers the controller reads and refuses when the refresh changed prices", () => {
    const stamp = deliveryStamp(render({ ...sample, "needs.refresh.outputs.changed_prices": "4" }));
    expect(stamp).toMatchObject({ changed: 4 });
  });

  it("shows the unconfirmed count in the pull request body", () => {
    const body = String(open.with?.body);
    expect(body).toContain("${{ needs.refresh.outputs.unverified }}");
    expect(body).toContain('"no live data"');
    expect(body).toContain("${{ needs.refresh.outputs.changed_prices }}");
  });

  it("passes the count from the refresh receipt out of the refresh job", () => {
    expect(refreshStep.name).toBe("Run pricing refresh (write mode)");
    expect(refreshStep.env?.REFRESH_RECEIPT).toBe("${{ runner.temp }}/refresh-receipt.json");
    expect(refreshJob.outputs?.exit).toBe("${{ steps.refresh.outputs.exit }}");
    expect(refreshJob.outputs?.unverified).toBe("${{ steps.refresh.outputs.unverified }}");
    expect(refreshJob.outputs?.changed_prices).toBe("${{ steps.refresh.outputs.changed_prices }}");
  });

  // Runs the refresh step with npx replaced by a stand-in that exits with the
  // given code; the receipt, if any, is written beforehand as the script would.
  function runRefreshStep(receipt: string | null, code: number) {
    const { root, bin } = scratch("refresh-step-");
    writeFileSync(join(bin, "npx"), `#!/bin/sh\necho "refresh stand-in"\nexit ${code}\n`, {
      mode: 0o755,
    });
    const receiptPath = join(root, "refresh-receipt.json");
    if (receipt !== null) writeFileSync(receiptPath, receipt);
    const output = join(root, "output");
    writeFileSync(output, "");
    const result = spawnSync(
      "bash",
      ["--noprofile", "--norc", "-eo", "pipefail", "-c", String(refreshStep.run)],
      {
        cwd: root,
        env: { PATH: `${bin}:/usr/bin:/bin`, REFRESH_RECEIPT: receiptPath, GITHUB_OUTPUT: output },
        encoding: "utf8",
      },
    );
    const outputs = Object.fromEntries(
      readFileSync(output, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
    );
    return { result, outputs };
  }

  it.each<[string, string | null, number, string, string, string]>([
    [
      "a clean refresh",
      '{"failures":0,"unverified":0,"changed":0,"unverified_skus":[]}',
      0,
      "0",
      "0",
      "0",
    ],
    [
      "prices kept without live data",
      '{"failures":0,"unverified":3,"changed":0,"unverified_skus":["AWS EC2: t3.nano"]}',
      0,
      "0",
      "3",
      "0",
    ],
    [
      "prices the refresh changed",
      '{"failures":0,"unverified":0,"changed":12,"unverified_skus":[]}',
      0,
      "0",
      "0",
      "12",
    ],
    [
      "a partial refresh",
      '{"failures":1,"unverified":40,"changed":2,"unverified_skus":[]}',
      1,
      "1",
      "40",
      "2",
    ],
    ["a script that stopped before its receipt", null, 1, "1", "", ""],
    ["a receipt that is not JSON", "not json", 0, "0", "", ""],
    ["a negative count", '{"unverified":-1,"changed":-1}', 0, "0", "", ""],
    ["a fractional count", '{"unverified":1.5,"changed":0.5}', 0, "0", "", ""],
    ["a count written as a string", '{"unverified":"0","changed":"0"}', 0, "0", "", ""],
    ["a null count", '{"unverified":null,"changed":null}', 0, "0", "", ""],
    ["no count", '{"failures":0}', 0, "0", "", ""],
    ["a receipt from before the changed count", '{"unverified":0}', 0, "0", "0", ""],
    ["a changed count alone", '{"changed":0}', 0, "0", "", "0"],
  ])("reports %s to the deliver job", (_label, receipt, code, exit, unverified, changed) => {
    const { result, outputs } = runRefreshStep(receipt, code);
    expect(result.status).toBe(0);
    expect(outputs).toEqual({ exit, unverified, changed_prices: changed });
    const stamp = deliveryStamp(
      render({
        ...sample,
        "needs.refresh.outputs.exit": exit,
        "needs.refresh.outputs.unverified": unverified,
        "needs.refresh.outputs.changed_prices": changed,
      }),
    );
    if (unverified === "" || changed === "") expect(stamp).toBeNull();
    else {
      expect(stamp).toMatchObject({
        exit: Number(exit),
        unverified: Number(unverified),
        changed: Number(changed),
      });
    }
  });

  describe("failure issue", () => {
    const step = (workflow.jobs["report-failure"].steps as Step[])[0];
    const messages = {
      before:
        "The refresh job failed before the refresh script ran. Nothing was refreshed; the run log shows the step that failed first.",
      provider:
        "One or more providers could not be refreshed, so their bundled data is older than its metadata may suggest.",
      later:
        "Every provider refreshed, but a later step of the refresh job failed (the build, the tests, or staging the generated files).",
      deliver:
        "The providers refreshed, but the pull request could not be opened (deliver job: failure).",
      both: "The pull request could not be opened either (deliver job: failure), so nothing from this run was delivered.",
    };

    // gh is replaced by a stand-in that records every call and the body it is
    // asked to post.
    function fileIssue(env: Record<string, string>) {
      const { root, bin } = scratch("refresh-issue-");
      writeFileSync(
        join(bin, "gh"),
        [
          "#!/bin/bash",
          'printf "%s\\n" "$*" >> "$CALLS_FILE"',
          'if [ "$1" = issue ] && { [ "$2" = create ] || [ "$2" = comment ]; }; then',
          "  while [ $# -gt 0 ]; do",
          '    if [ "$1" = --body ]; then printf %s "$2" > "$BODY_FILE"; fi',
          "    shift",
          "  done",
          "fi",
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      const body = join(root, "body.md");
      const calls = join(root, "calls.txt");
      const result = spawnSync(
        "bash",
        ["--noprofile", "--norc", "-eo", "pipefail", "-c", String(step.run)],
        {
          cwd: root,
          env: {
            PATH: `${bin}:/usr/bin:/bin`,
            BODY_FILE: body,
            CALLS_FILE: calls,
            RUN_URL: `https://github.com/${REPOSITORY}/actions/runs/${RUN_ID}`,
            GITHUB_REF: "refs/heads/main",
            DEFAULT_BRANCH: "main",
            ...env,
          },
          encoding: "utf8",
        },
      );
      return {
        result,
        body: existsSync(body) ? readFileSync(body, "utf8") : "",
        calls: existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter(Boolean) : [],
      };
    }

    it("reads the results of both jobs", () => {
      expect(step.env).toMatchObject({
        REFRESH_EXIT: "${{ needs.refresh.outputs.exit }}",
        REFRESH_RESULT: "${{ needs.refresh.result }}",
        DELIVER_RESULT: "${{ needs.deliver.result }}",
        DEFAULT_BRANCH: "${{ github.event.repository.default_branch }}",
      });
    });

    it.each([
      ["a feature branch", "refs/heads/feature/pricing"],
      ["a branch named like main in another case", "refs/heads/Main"],
      ["a branch whose name ends in main", "refs/heads/not-main"],
      ["a tag named main", "refs/tags/main"],
      ["a pull request ref", "refs/pull/64/merge"],
    ])("files nothing, and does not call gh, from %s", (_label, ref) => {
      const failed = { REFRESH_RESULT: "failure", REFRESH_EXIT: "1", DELIVER_RESULT: "skipped" };
      const { result, body, calls } = fileIssue({ ...failed, GITHUB_REF: ref });
      expect(result.status).toBe(0);
      expect(result.stdout.trim()).toBe(`Not the default branch (${ref}); no issue filed.`);
      expect(calls).toEqual([]);
      expect(body).toBe("");
    });

    it("files nothing when the default branch is unknown", () => {
      const failed = { REFRESH_RESULT: "failure", REFRESH_EXIT: "1", DELIVER_RESULT: "skipped" };
      const { result, calls } = fileIssue({ ...failed, DEFAULT_BRANCH: "" });
      expect(result.status).toBe(0);
      expect(calls).toEqual([]);
    });

    it("labels and files an issue from the default branch", () => {
      const failed = { REFRESH_RESULT: "failure", REFRESH_EXIT: "1", DELIVER_RESULT: "skipped" };
      const { result, calls } = fileIssue(failed);
      expect(result.status).toBe(0);
      expect(calls[0]).toMatch(/^label create automation /);
      expect(calls.some((call) => call.startsWith("issue "))).toBe(true);
    });

    it.each<[string, Record<string, string>, (keyof typeof messages)[], string]>([
      [
        "the refresh job failed before the script ran",
        { REFRESH_RESULT: "failure", REFRESH_EXIT: "", DELIVER_RESULT: "skipped" },
        ["before"],
        "(step did not run)",
      ],
      [
        "a provider failed",
        { REFRESH_RESULT: "failure", REFRESH_EXIT: "1", DELIVER_RESULT: "success" },
        ["provider"],
        "1",
      ],
      [
        "a later step of the refresh job failed",
        { REFRESH_RESULT: "failure", REFRESH_EXIT: "0", DELIVER_RESULT: "skipped" },
        ["later"],
        "0",
      ],
      [
        "only delivery failed",
        { REFRESH_RESULT: "success", REFRESH_EXIT: "0", DELIVER_RESULT: "failure" },
        ["deliver"],
        "0",
      ],
      [
        "a provider failed and the pull request could not be opened",
        { REFRESH_RESULT: "failure", REFRESH_EXIT: "1", DELIVER_RESULT: "failure" },
        ["provider", "both"],
        "1",
      ],
      [
        "a later refresh step failed and the pull request could not be opened",
        { REFRESH_RESULT: "failure", REFRESH_EXIT: "0", DELIVER_RESULT: "failure" },
        ["later", "both"],
        "0",
      ],
    ])("says what failed when %s", (_label, env, expected, exit) => {
      const { result, body } = fileIssue(env);
      expect(result.status).toBe(0);
      expect(body).toContain(`Refresh script exit code: \`${exit}\``);
      for (const [name, message] of Object.entries(messages)) {
        if (expected.includes(name as keyof typeof messages)) expect(body).toContain(message);
        else expect(body).not.toContain(message);
      }
      // The sentence about delivery follows the one about the refresh.
      const positions = expected.map((name) => body.indexOf(messages[name]));
      expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    });
  });
});

describe("controller scripts need no installed dependencies", () => {
  const siblings = ["./refresh-merge.mjs", "./latest-refresh-run.mjs", "./refresh-delivery.mjs"];

  it.each(siblings)("%s imports only Node built-ins and the other two scripts", (sibling) => {
    const source = readFileSync(join("scripts", sibling), "utf8");
    const specifiers = [
      ...source.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']/gm),
      ...source.matchAll(/^\s*import\s*["']([^"']+)["']/gm),
    ].map((match) => match[1]);
    expect(specifiers.length).toBeGreaterThan(0);
    for (const specifier of specifiers) {
      expect(
        specifier.startsWith("node:") || siblings.includes(specifier),
        `${sibling} imports ${specifier}`,
      ).toBe(true);
    }
    expect(source).not.toMatch(/\bimport\s*\(/);
    expect(source).not.toMatch(/\brequire\s*\(/);
  });
});
