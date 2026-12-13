import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import {
  MAX_COMMITS,
  METADATA_FILES,
  apply,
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
  steps?: Step[];
};

const REPOSITORY = "JadenRazo/CloudCostMCP";
const HEAD_SHA = "4c1d9e7a2b8f3605d1e4a7c9b2f8e3d6a5c0b917";
const BASE_SHA = "9a3f6c2e8b1d4709e5c2a8f1b6d3e9c4a7f0d251";
const OTHER_SHA = "0b7e2d9c4a1f8e3b6d5c2a9f0e7b4d1c8a3f6e52";
const APP_SLUG = "cloudcost-pricing";
const APP_LOGIN = `${APP_SLUG}[bot]`;
const REFRESH_WORKFLOW_ID = 261469346;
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

// Azure sources without a published effective date carry no source_vintage.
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
      url: azureSource("Standard_Nc4as_t4_v3"),
      retrieved_at: "2026-12-08T02:10:22.909Z",
      sha256: "d05e6f94eecce83d548e0b39f3f76ef094c8653c0b9747f93828be4ad6134691",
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

function pullRequest(change: Json = {}): Json {
  return {
    number: 64,
    state: "open",
    draft: false,
    html_url: `https://github.com/${REPOSITORY}/pull/64`,
    user: { login: APP_LOGIN, type: "Bot" },
    head: { ref: REFRESH_BRANCH, sha: HEAD_SHA, repo: { full_name: REPOSITORY } },
    base: { ref: "main", repo: { full_name: REPOSITORY } },
    commits: 1,
    ...change,
  };
}

function ciRun(change: Json = {}): Json {
  return {
    id: 49200000001,
    name: "CI",
    path: ".github/workflows/ci.yml",
    event: "pull_request",
    head_sha: HEAD_SHA,
    head_branch: REFRESH_BRANCH,
    status: "completed",
    conclusion: "success",
    created_at: "2026-12-14T12:32:05Z",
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

const headCommit = (date: string) => ({ sha: HEAD_SHA, commit: { committer: { date } } });

// The newest entry of GitHub's activity record for the refresh branch, in the
// shape the API returns.
function headPush(change: Json = {}): Json {
  return {
    activity_type: "force_push",
    actor: { login: APP_LOGIN },
    after: HEAD_SHA,
    before: OTHER_SHA,
    ref: `refs/heads/${REFRESH_BRANCH}`,
    timestamp: "2026-12-14T12:31:42Z",
    ...change,
  };
}

function refreshRun(change: Json = {}): Json {
  return {
    databaseId: 49199999999,
    createdAt: "2026-12-14T12:17:05Z",
    status: "completed",
    conclusion: "success",
    headSha: BASE_SHA,
    workflowId: REFRESH_WORKFLOW_ID,
    ...change,
  };
}

function facts(change: Json = {}): Json {
  return {
    pulls: [pullRequest()],
    baseSha: BASE_SHA,
    comparison: comparison(),
    contents: contents(),
    headCommit: headCommit("2026-12-14T12:31:40Z"),
    headPush: headPush(),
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
};

describe("refresh merge decision", () => {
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
      "the commit count is missing",
      { pulls: [pullRequest({ commits: undefined })] },
      "the commit count is unknown",
    ],
    [
      "the head SHA is not a full commit SHA",
      {
        pulls: [
          pullRequest({
            head: { ref: REFRESH_BRANCH, sha: "4c1d9e7", repo: { full_name: REPOSITORY } },
          }),
        ],
      },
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
      "the head commit is older than the refresh run",
      { headCommit: headCommit("2026-12-14T12:10:00Z") },
      "the head commit is older than the latest production refresh",
    ],
    [
      "the head commit date is missing",
      { headCommit: { sha: HEAD_SHA, commit: {} } },
      "the head commit is older than the latest production refresh",
    ],
    [
      "the head commit is dated in the future",
      { headCommit: headCommit("2026-12-14T13:06:00Z") },
      "the head commit is dated in the future",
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
      `${AWS} could not be read as JSON at both commits`,
    ],
    [
      "a changed metadata file could not be read at the head",
      { contents: contents({ [GCP]: { base: gcpBase, head: [] } }) },
      `${GCP} could not be read as JSON at both commits`,
    ],
    [
      "no contents were read for a changed metadata file",
      { contents: { [AWS]: { base: awsBase, head: awsHead } } },
      `${AZURE} could not be read as JSON at both commits`,
    ],
    [
      "behind_by is missing",
      { comparison: comparison({ behind_by: undefined }) },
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
    expect(decision.reasons).toEqual([`${filename} is not verification metadata`]);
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
    ]);
  });

  it.each<[string, Json | undefined, string[]]>([
    [
      "a person pushed the head",
      headPush({ actor: { login: "JadenRazo" } }),
      ["the head was not pushed by the App that opened the pull request"],
    ],
    [
      "the workflow token pushed the head",
      headPush({ actor: { login: "github-actions[bot]" } }),
      ["the head was not pushed by the App that opened the pull request"],
    ],
    [
      "another App pushed the head",
      headPush({ actor: { login: "other-app[bot]" } }),
      ["the head was not pushed by the App that opened the pull request"],
    ],
    [
      "the push has no actor",
      headPush({ actor: null }),
      ["the head was not pushed by the App that opened the pull request"],
    ],
    [
      "the latest push left another commit",
      headPush({ after: OTHER_SHA }),
      ["the latest push to the refresh branch is not this head"],
    ],
    [
      "the latest push is to another ref",
      headPush({ ref: "refs/heads/main" }),
      ["the latest push to the refresh branch is not this head"],
    ],
    [
      "the ref is not fully qualified",
      headPush({ ref: REFRESH_BRANCH }),
      ["the latest push to the refresh branch is not this head"],
    ],
    [
      "the latest activity deleted the branch",
      headPush({ activity_type: "branch_deletion", after: "0".repeat(40) }),
      ["the latest push to the refresh branch is not this head"],
    ],
    [
      "no push was found",
      undefined,
      [
        "the latest push to the refresh branch is not this head",
        "the head was not pushed by the App that opened the pull request",
      ],
    ],
  ])("does not merge when %s", (_label, push, reasons) => {
    expect(mergeDecision(facts({ headPush: push }), scope)).toEqual({
      action: "none",
      reasons,
      ...identity,
    });
  });

  it.each(["push", "force_push", "branch_creation"])(
    "accepts a %s of this head by the App",
    (activity_type) => {
      expect(mergeDecision(facts({ headPush: headPush({ activity_type }) }), scope).action).toBe(
        "merge",
      );
    },
  );

  it("binds the push to whoever opened the pull request, not to a fixed name", () => {
    const pulls = [pullRequest({ user: { login: "other-app[bot]", type: "Bot" } })];
    expect(mergeDecision(facts({ pulls }), scope).reasons).toEqual([
      "the head was not pushed by the App that opened the pull request",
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
    expect(decision.reasons).toEqual(missing.map((path) => `${path} was not re-verified`));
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
        ciRun({ id: 49200000002, conclusion: "failure", created_at: "2026-12-14T12:45:00Z" }),
      ],
    ],
    [
      "a newer CI run failed after an older success, listed newest first",
      [
        ciRun({ id: 49200000002, conclusion: "failure", created_at: "2026-12-14T12:45:00Z" }),
        ciRun(),
      ],
    ],
  ])("does not merge when %s", (_label, ciRuns) => {
    expect(mergeDecision(facts({ ciRuns }), scope)).toEqual({
      action: "none",
      reasons: ["pull-request CI has not succeeded on this head"],
      ...identity,
    });
  });

  it("merges when the newest pull-request CI run passed after an older failure", () => {
    const ciRuns = [
      ciRun({ id: 49200000002, created_at: "2026-12-14T12:45:00Z" }),
      ciRun({ conclusion: "failure" }),
      ciRun({ id: 49200000003, event: "workflow_dispatch", conclusion: "failure" }),
    ];
    expect(mergeDecision(facts({ ciRuns }), scope).action).toBe("merge");
  });
});

describe("refresh merge decision behind the default branch", () => {
  const behind = (commits: number, change: Json = {}) =>
    facts({
      pulls: [pullRequest({ commits })],
      comparison: comparison({ behind_by: 2 }),
      ciRuns: [],
      ...change,
    });

  it("updates the branch, without waiting for CI, while catch-up updates remain", () => {
    for (const commits of [1, MAX_COMMITS - 1]) {
      expect(mergeDecision(behind(commits), scope)).toEqual({
        action: "update",
        reasons: ["the branch is 2 commit(s) behind main"],
        ...identity,
      });
    }
  });

  it("stops after two catch-up updates", () => {
    expect(MAX_COMMITS).toBe(3);
    expect(mergeDecision(behind(MAX_COMMITS), scope)).toEqual({
      action: "none",
      reasons: [
        "the branch is behind and has already been updated twice; waiting for the next refresh",
      ],
      ...identity,
    });
  });

  it("does not update a behind branch that also changes a price table", () => {
    const decision = mergeDecision(
      behind(1, {
        comparison: comparison({
          behind_by: 2,
          files: [...metadataFiles(), modified("data/gcp-pricing/compute-engine.json")],
        }),
      }),
      scope,
    );
    expect(decision.action).toBe("none");
    expect(decision.reasons).toEqual([
      "data/gcp-pricing/compute-engine.json is not verification metadata",
    ]);
  });

  it("does not update a behind branch whose head a person pushed", () => {
    const decision = mergeDecision(
      behind(1, { headPush: headPush({ actor: { login: "JadenRazo" } }) }),
      scope,
    );
    expect(decision.action).toBe("none");
    expect(decision.reasons).toEqual([
      "the head was not pushed by the App that opened the pull request",
    ]);
  });

  it("does not update a behind branch that re-verified only some providers", () => {
    const decision = mergeDecision(
      behind(1, { comparison: comparison({ behind_by: 2, files: [modified(AWS)] }) }),
      scope,
    );
    expect(decision.action).toBe("none");
    expect(decision.reasons).toEqual([
      `${AZURE} was not re-verified`,
      `${GCP} was not re-verified`,
    ]);
  });

  it("does not update a behind branch from a failed refresh", () => {
    const decision = mergeDecision(
      behind(1, { refreshRun: refreshRun({ conclusion: "failure" }) }),
      scope,
    );
    expect(decision.action).toBe("none");
  });
});

function encoded(value: unknown): Json {
  const text = JSON.stringify(value, null, 2) + "\n";
  return {
    type: "file",
    encoding: "base64",
    size: Buffer.byteLength(text),
    // The contents API wraps base64 at 60 characters.
    content: Buffer.from(text).toString("base64").replace(/.{60}/g, "$&\n"),
  };
}

const repo = `repos/${REPOSITORY}`;
const PULLS_PATH = `${repo}/pulls?state=open&head=JadenRazo%3Abot%2Fpricing-refresh&base=main&per_page=100`;
const contentsPath = (file: string, sha: string) => `${repo}/contents/${file}?ref=${sha}`;
const ACTIVITY_PATH = `${repo}/activity?ref=refs%2Fheads%2Fbot%2Fpricing-refresh&per_page=1`;

function githubApi(overrides: Record<string, unknown> = {}) {
  // The list endpoint does not report the commit count.
  const { commits: _commits, ...listed } = pullRequest();
  const responses: Record<string, unknown> = {
    [PULLS_PATH]: [listed],
    [`${repo}/pulls/64`]: pullRequest(),
    [`${repo}/git/ref/heads/main`]: { ref: "refs/heads/main", object: { sha: BASE_SHA } },
    [`${repo}/compare/${BASE_SHA}...${HEAD_SHA}?per_page=100`]: comparison(),
    [`${repo}/commits/${HEAD_SHA}`]: headCommit("2026-12-14T12:31:40Z"),
    [ACTIVITY_PATH]: [headPush()],
    [`${repo}/actions/workflows/ci.yml/runs?head_sha=${HEAD_SHA}&event=pull_request&per_page=100`]:
      { total_count: 1, workflow_runs: [ciRun()] },
    [`${repo}/actions/workflows/refresh-pricing.yml`]: {
      id: REFRESH_WORKFLOW_ID,
      path: ".github/workflows/refresh-pricing.yml",
      state: "active",
    },
    [`${repo}/actions/workflows/${REFRESH_WORKFLOW_ID}/runs?branch=main&per_page=100`]: [
      {
        workflow_runs: [
          {
            id: 49199999999,
            workflow_id: REFRESH_WORKFLOW_ID,
            head_branch: "main",
            head_sha: BASE_SHA,
            event: "schedule",
            display_title: "Refresh Pricing",
            created_at: "2026-12-14T12:17:05Z",
            status: "completed",
            conclusion: "success",
          },
        ],
      },
    ],
    [contentsPath(AWS, BASE_SHA)]: encoded(awsBase),
    [contentsPath(AWS, HEAD_SHA)]: encoded(awsHead),
    [contentsPath(AZURE, BASE_SHA)]: encoded(azureBase),
    [contentsPath(AZURE, HEAD_SHA)]: encoded(azureHead),
    [contentsPath(GCP, BASE_SHA)]: encoded(gcpBase),
    [contentsPath(GCP, HEAD_SHA)]: encoded(gcpHead),
    ...overrides,
  };
  return vi.fn((path: string) => {
    if (!(path in responses)) throw new Error(`unexpected API request ${path}`);
    const response = responses[path];
    if (response instanceof Error) throw response;
    return response;
  });
}

describe("refresh merge evaluation through the API", () => {
  it("reads the pull request, base, comparison, commit, latest push, CI, refresh run and contents", () => {
    const api = githubApi();
    expect(evaluate({ ...scope, api })).toEqual({ action: "merge", reasons: [], ...identity });
    expect(api.mock.calls).toEqual([
      [PULLS_PATH],
      [`${repo}/pulls/64`],
      [`${repo}/git/ref/heads/main`],
      [`${repo}/compare/${BASE_SHA}...${HEAD_SHA}?per_page=100`],
      [`${repo}/commits/${HEAD_SHA}`],
      [ACTIVITY_PATH],
      [
        `${repo}/actions/workflows/ci.yml/runs?head_sha=${HEAD_SHA}&event=pull_request&per_page=100`,
      ],
      [`${repo}/actions/workflows/refresh-pricing.yml`],
      [`${repo}/actions/workflows/${REFRESH_WORKFLOW_ID}/runs?branch=main&per_page=100`, true],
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

  it.each<[string, unknown]>([
    ["an empty activity list", []],
    ["an error object", { message: "Not Found" }],
    ["null", null],
  ])("refuses when the activity response is %s", (_label, response) => {
    const api = githubApi({ [ACTIVITY_PATH]: response });
    expect(evaluate({ ...scope, api })).toEqual({
      action: "none",
      reasons: [
        "the latest push to the refresh branch is not this head",
        "the head was not pushed by the App that opened the pull request",
      ],
      ...identity,
    });
  });

  it("trusts only the newest activity entry", () => {
    const api = githubApi({
      [ACTIVITY_PATH]: [headPush({ actor: { login: "JadenRazo" } }), headPush()],
    });
    expect(evaluate({ ...scope, api }).reasons).toEqual([
      "the head was not pushed by the App that opened the pull request",
    ]);
  });

  it("throws when the activity record cannot be read", () => {
    const api = githubApi({ [ACTIVITY_PATH]: new Error("HTTP 403: Resource not accessible") });
    expect(() => evaluate({ ...scope, api })).toThrow("HTTP 403");
  });

  it("throws when the pull request head moves between the list and the single read", () => {
    const moved = pullRequest({
      head: { ref: REFRESH_BRANCH, sha: OTHER_SHA, repo: { full_name: REPOSITORY } },
    });
    const api = githubApi({ [`${repo}/pulls/64`]: moved });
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
    const api = githubApi({
      [`${repo}/compare/${BASE_SHA}...${HEAD_SHA}?per_page=100`]: comparison({ files }),
    });
    const decision = evaluate({ ...scope, api });
    expect(decision.action).toBe("none");
    expect(decision.reasons).toEqual([
      "src/pricing/aws/fallback-data.ts is not verification metadata",
    ]);
    expect(api.mock.calls.filter(([path]) => String(path).includes("/contents/src/"))).toEqual([]);
  });

  it.each<[string, unknown]>([
    ["a symlink", { ...encoded(awsHead), type: "symlink" }],
    ["a directory listing", [encoded(awsHead)]],
    ["content that is not base64", { ...encoded(awsHead), encoding: "none", content: "" }],
    ["a size over 1 MiB", { ...encoded(awsHead), size: 1024 * 1024 + 1 }],
    ["a size of zero", { ...encoded(awsHead), size: 0 }],
    [
      "invalid JSON",
      {
        type: "file",
        encoding: "base64",
        size: 9,
        content: Buffer.from("{not json").toString("base64"),
      },
    ],
    ["a JSON array", encoded([awsHead])],
    ["a failed request", new Error("HTTP 404: Not Found")],
  ])("treats %s as unreadable", (_label, entry) => {
    const api = githubApi({ [contentsPath(AWS, HEAD_SHA)]: entry });
    const decision = evaluate({ ...scope, api });
    expect(decision.action).toBe("none");
    expect(decision.reasons).toEqual([`${AWS} could not be read as JSON at both commits`]);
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
  const decided = (action: string, change: Json = {}) => ({
    action,
    reasons: [],
    ...identity,
    ...change,
  });

  it("does nothing for a decision of none", () => {
    const api = vi.fn();
    expect(
      apply({
        decision: { action: "none", reasons: ["no pricing refresh pull request is open"] },
        repository: REPOSITORY,
        appSlug: APP_SLUG,
        api,
      }),
    ).toEqual({ applied: false, reason: "nothing to do" });
    expect(api).not.toHaveBeenCalled();
  });

  it.each(["", undefined])("refuses without an App slug (%s)", (appSlug) => {
    const api = vi.fn();
    for (const action of ["merge", "update"]) {
      const result = apply({ decision: decided(action), repository: REPOSITORY, appSlug, api });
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
        const result = apply({
          decision: decided(action, { author }),
          repository: REPOSITORY,
          appSlug: APP_SLUG,
          api,
        });
        expect(result).toEqual({
          applied: false,
          reason: `the pull request author ${author} is not ${APP_LOGIN}`,
        });
      }
      expect(api).not.toHaveBeenCalled();
    },
  );

  it("squash merges pinned to the evaluated head with one request", () => {
    const api = vi.fn();
    expect(
      apply({ decision: decided("merge"), repository: REPOSITORY, appSlug: APP_SLUG, api }),
    ).toEqual({ applied: true, reason: "merged" });
    expect(api.mock.calls).toEqual([
      [
        `repos/${REPOSITORY}/pulls/64/merge`,
        "PUT",
        {
          sha: HEAD_SHA,
          merge_method: "squash",
          commit_title: "chore(pricing): weekly fallback refresh (#64)",
        },
      ],
    ]);
  });

  it("updates the branch pinned to the evaluated head with one request", () => {
    const api = vi.fn();
    expect(
      apply({ decision: decided("update"), repository: REPOSITORY, appSlug: APP_SLUG, api }),
    ).toEqual({ applied: true, reason: "branch update requested" });
    expect(api.mock.calls).toEqual([
      [`repos/${REPOSITORY}/pulls/64/update-branch`, "PUT", { expected_head_sha: HEAD_SHA }],
    ]);
  });
});

// The command prints reasons that quote file names and logins taken from the
// pull request. The apply mode reaches that printer without any API request
// when the decision's author is not the App, so it can run here without gh.
describe("refresh merge command output", () => {
  it("prints each line as printable ASCII so a crafted value cannot start a workflow command", () => {
    const root = mkdtempSync(join(tmpdir(), "refresh-merge-cli-"));
    try {
      const summary = join(root, "summary.md");
      const author = "x\n::error title=forged::injected‮é";
      writeFileSync(
        join(root, "refresh-merge.json"),
        JSON.stringify({ decision: { ...identity, action: "merge", reasons: [], author } }),
      );
      const result = spawnSync(process.execPath, [resolve("scripts/refresh-merge.mjs"), "apply"], {
        cwd: root,
        // PATH holds no gh, so any API request would fail the run.
        env: { PATH: root, GITHUB_REPOSITORY: REPOSITORY, GITHUB_STEP_SUMMARY: summary },
        encoding: "utf8",
      });
      const line =
        "Not applied: the pull request author x?::error title=forged::injected?? " +
        "is not the pricing App[bot]";
      expect(result.stderr).toBe("");
      expect(result.status).toBe(1);
      expect(result.stdout).toBe(line + "\n");
      expect(readFileSync(summary, "utf8")).toBe(line + "\n");
      expect(result.stdout.split("\n").some((l) => l.startsWith("::"))).toBe(false);
      expect(JSON.parse(readFileSync(join(root, "refresh-merge.json"), "utf8"))).toMatchObject({
        applied: false,
        reason: `the pull request author ${author} is not the pricing App[bot]`,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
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
      "node scripts/refresh-merge.mjs evaluate",
      "node scripts/refresh-merge.mjs apply",
    ]);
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
    expect(condition).toContain("vars.PRICING_BOT_CLIENT_ID != ''");
    expect(condition).toContain("(github.event_name == 'workflow_run' || inputs.apply)");
    expect(token.with).toMatchObject({
      "permission-contents": "write",
      "permission-pull-requests": "write",
    });
    expect(
      steps.filter((s) => JSON.stringify(s).includes("PRICING_BOT_PRIVATE_KEY")).map((s) => s.id),
    ).toEqual(["app-token"]);
  });

  it("gives the App token to the apply step alone, and only after it was minted", () => {
    expect(applyStep?.if).toBe("steps.app-token.outcome == 'success'");
    expect(applyStep?.env).toEqual({
      GH_TOKEN: "${{ steps.app-token.outputs.token }}",
      APP_SLUG: "${{ steps.app-token.outputs.app-slug }}",
    });
    expect(
      steps.filter((s) => JSON.stringify(s).includes("steps.app-token.outputs.token")),
    ).toEqual([applyStep]);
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
  ])("fails on %s before copying that directory", (_label, dir, hidden) => {
    const { result, work } = runApply((out) => {
      place(out, `${dir}/metadata.json`, "{}\n");
      place(out, `${dir}/${hidden}`, "x\n");
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      `generated output under ${dir} contains a hidden file or directory`,
    );
    expect(existsSync(join(work, dir))).toBe(false);
  });

  it("fails when nothing lands under the refreshed paths", () => {
    const { result, work } = runApply((out) => {
      place(out, ".github/workflows/ci.yml", "on: push\n");
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("produced no files under the refreshed paths");
    expect(existsSync(join(work, ".github"))).toBe(false);
  });
});
