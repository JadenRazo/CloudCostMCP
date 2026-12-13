import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import compute from "../../../data/gcp-pricing/compute-engine.json" with { type: "json" };
import disks from "../../../data/gcp-pricing/persistent-disk.json" with { type: "json" };
import buckets from "../../../data/gcp-pricing/cloud-storage.json" with { type: "json" };
import multipliers from "../../../data/region-price-multipliers.json" with { type: "json" };
import { EC2_BASE_PRICES, RDS_BASE_PRICES } from "../../../src/pricing/aws/fallback-data.js";
import { VM_BASE_PRICES } from "../../../src/pricing/azure/fallback-data.js";
import { vmKeyToArmSku } from "../../../scripts/refresh-pricing.js";

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  catalog: vi.fn(),
  write: vi.fn(),
  spawn: vi.fn(() => ({ status: 0 })),
  // Files a test stands in for, by the end of their path. Everything else is
  // read from disk.
  files: new Map<string, string>(),
}));
vi.mock("fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const read = fs.readFileSync as (...args: unknown[]) => unknown;
  return {
    ...fs,
    writeFileSync: mocks.write,
    readFileSync: (path: unknown, ...rest: unknown[]) => {
      for (const [suffix, body] of mocks.files) if (String(path).endsWith(suffix)) return body;
      return read(path, ...rest);
    },
  };
});
vi.mock("child_process", () => ({ spawnSync: mocks.spawn }));
vi.mock("../../../src/pricing/fetch-utils.js", () => ({ fetchWithRetry: mocks.fetch }));

vi.mock("../../../src/pricing/gcp/catalog.js", () => ({ generateCatalog: mocks.catalog }));

type Table = Record<string, Record<string, number>>;
type Section = Record<string, { cost: Record<string, Record<string, number>> }>;

// The source names the refresh reads each bundled disk and storage class from.
const DISK_SOURCE: Record<string, string> = {
  "pd-standard": "hdd",
  "pd-ssd": "ssd",
  "pd-balanced": "balanced",
  "pd-extreme": "extreme",
};
const BUCKET_SOURCE: Record<string, string> = {
  STANDARD: "standard",
  NEARLINE: "nearline",
  COLDLINE: "coldline",
  ARCHIVE: "archiv",
};

// A source section that gives back exactly the bundled prices, so that a run
// against it changes nothing.
function mirror(table: Table, field: "hour" | "month", names: Record<string, string> = {}) {
  const section: Section = {};
  for (const [region, row] of Object.entries(table)) {
    for (const [name, price] of Object.entries(row)) {
      const key = names[name] ?? name;
      (section[key] ??= { cost: {} }).cost[region] = { [field]: price };
    }
  }
  return section;
}

const gcp = {
  about: {
    generated: "2026-10-01T12:00:00.000Z",
    timestamp: Date.parse("2026-10-01T12:00:00Z") / 1000,
  },
  compute: {
    instance: mirror(compute, "hour"),
    storage: mirror(disks, "month", DISK_SOURCE),
  },
  catalog: {
    generator: "CloudCostMCP/gcp-catalog@1",
    sources: [
      {
        url: "https://cloudbilling.googleapis.com/v1/services/6F81-5844-456A/skus",
        retrieved_at: "2026-10-07T12:00:00.000Z",
        source_vintage: "2026-10-01",
        sha256: "a".repeat(64),
      },
    ],
  },
  storage: {
    bucket: mirror(buckets, "month", BUCKET_SOURCE),
  },
};

// A price the refresh asks the source for: a region it requests and the first
// name the bundled table prices there. Chosen at run time from whatever the
// tables hold, so a refresh that changes them cannot break the tests.
function pricedPair(table: Table) {
  const region = Object.keys(table).find(
    (name) => name in multipliers.gcp && Object.keys(table[name]).length > 0,
  );
  if (!region) throw new Error("no bundled price in a region the refresh requests");
  return { region, name: Object.keys(table[region])[0] };
}

// Every bundled Azure size under the exact armSkuName the Retail Prices API
// files it under. The API compares that name case-sensitively and answers a
// name in the wrong case with an empty list, not an error.
// A literal list is safe here: the refresh rewrites the prices of the sizes
// already in VM_BASE_PRICES and never adds or removes one, so only a code
// change can change the set, and that change has to update this list too.
const ARM_SKU_NAMES: Record<string, string> = {
  standard_b1s: "Standard_B1s",
  standard_b1ms: "Standard_B1ms",
  standard_b2s: "Standard_B2s",
  standard_b2ms: "Standard_B2ms",
  standard_b4ms: "Standard_B4ms",
  standard_b8ms: "Standard_B8ms",
  standard_b12ms: "Standard_B12ms",
  standard_b16ms: "Standard_B16ms",
  standard_d2s_v4: "Standard_D2s_v4",
  standard_d4s_v4: "Standard_D4s_v4",
  standard_d8s_v4: "Standard_D8s_v4",
  standard_d2s_v5: "Standard_D2s_v5",
  standard_d4s_v5: "Standard_D4s_v5",
  standard_d8s_v5: "Standard_D8s_v5",
  standard_d16s_v5: "Standard_D16s_v5",
  standard_d32s_v5: "Standard_D32s_v5",
  standard_d2ds_v5: "Standard_D2ds_v5",
  standard_d4ds_v5: "Standard_D4ds_v5",
  standard_d8ds_v5: "Standard_D8ds_v5",
  standard_d2ps_v5: "Standard_D2ps_v5",
  standard_d4ps_v5: "Standard_D4ps_v5",
  standard_e2s_v5: "Standard_E2s_v5",
  standard_e4s_v5: "Standard_E4s_v5",
  standard_e8s_v5: "Standard_E8s_v5",
  standard_e16s_v5: "Standard_E16s_v5",
  standard_e32s_v5: "Standard_E32s_v5",
  standard_e2ds_v5: "Standard_E2ds_v5",
  standard_e4ds_v5: "Standard_E4ds_v5",
  standard_f2s_v2: "Standard_F2s_v2",
  standard_f4s_v2: "Standard_F4s_v2",
  standard_f8s_v2: "Standard_F8s_v2",
  standard_f16s_v2: "Standard_F16s_v2",
  standard_f32s_v2: "Standard_F32s_v2",
  standard_l8s_v3: "Standard_L8s_v3",
  standard_l16s_v3: "Standard_L16s_v3",
  standard_nc4as_t4_v3: "Standard_NC4as_T4_v3",
  standard_nc8as_t4_v3: "Standard_NC8as_T4_v3",
  standard_e2ps_v5: "Standard_E2ps_v5",
  standard_e4ps_v5: "Standard_E4ps_v5",
  standard_e8ps_v5: "Standard_E8ps_v5",
  standard_d2s_v6: "Standard_D2s_v6",
  standard_d4s_v6: "Standard_D4s_v6",
  standard_d8s_v6: "Standard_D8s_v6",
  standard_d16s_v6: "Standard_D16s_v6",
  standard_e2s_v6: "Standard_E2s_v6",
  standard_e4s_v6: "Standard_E4s_v6",
  standard_e8s_v6: "Standard_E8s_v6",
  standard_e16s_v6: "Standard_E16s_v6",
};

// The mapping before the GPU names were corrected. Every other size must keep
// the name it had.
function previousArmSku(key: string): string {
  return key
    .split("_")
    .map((part, i) => {
      if (i === 0) return "Standard";
      if (/^v\d+$/.test(part) || /^t\d+$/.test(part)) return part;
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join("_");
}

const GPU_SIZES = ["standard_nc4as_t4_v3", "standard_nc8as_t4_v3"];
const SIZE_FOR_NAME = Object.fromEntries(
  Object.entries(ARM_SKU_NAMES).map(([key, name]) => [name, key]),
);
// The names in the order the refresh asks for them: the table's own order.
const AZURE_NAMES = Object.keys(VM_BASE_PRICES).map((key) => ARM_SKU_NAMES[key]);

// The exact body Azure returns for a size it does not know, which includes a
// known size named in the wrong case.
const AZURE_EMPTY =
  '{"BillingCurrency":"USD","CustomerEntityId":"Default","CustomerEntityType":"Retail","Items":[],"NextPageLink":null,"Count":0}';
const azureBody = (items: unknown[]) =>
  JSON.stringify({
    BillingCurrency: "USD",
    CustomerEntityId: "Default",
    CustomerEntityType: "Retail",
    Items: items,
    NextPageLink: null,
    Count: items.length,
  });

// One Linux consumption item in the shape the Retail Prices API returns,
// filed under the size it prices.
function azureItem(name: string, unitPrice: number, change: Record<string, unknown> = {}) {
  const meter = name.replace(/^Standard_/, "").replaceAll("_", " ");
  return {
    currencyCode: "USD",
    retailPrice: unitPrice,
    unitPrice,
    armRegionName: "eastus",
    location: "US East",
    effectiveStartDate: "2021-11-01T00:00:00Z",
    meterName: meter,
    productName: "Virtual Machines Series",
    skuName: meter,
    serviceName: "Virtual Machines",
    unitOfMeasure: "1 Hour",
    type: "Consumption",
    armSkuName: name,
    ...change,
  };
}

const armSkuName = (url: string) => /armSkuName eq '([^']*)'/.exec(decodeURIComponent(url))?.[1];
const azureRequests = () =>
  mocks.fetch.mock.calls
    .map(([url]) => String(url))
    .filter((url) => url.startsWith("https://prices.azure.com/"))
    .map(armSkuName);

describe("Azure size names", () => {
  it("covers every bundled size", () => {
    expect(Object.keys(ARM_SKU_NAMES).sort()).toEqual(Object.keys(VM_BASE_PRICES).sort());
  });

  it.each(Object.entries(ARM_SKU_NAMES))("requests %s as %s", (key, name) => {
    expect(vmKeyToArmSku(key)).toBe(name);
  });

  it("names the two GPU sizes as Azure does", () => {
    expect(vmKeyToArmSku("standard_nc4as_t4_v3")).toBe("Standard_NC4as_T4_v3");
    expect(vmKeyToArmSku("standard_nc8as_t4_v3")).toBe("Standard_NC8as_T4_v3");
    expect(GPU_SIZES.map(previousArmSku)).toEqual(["Standard_Nc4as_t4_v3", "Standard_Nc8as_t4_v3"]);
  });

  it("starts every name with Standard_, keeps a lower-case version, and changes only case", () => {
    for (const key of Object.keys(VM_BASE_PRICES)) {
      const name = vmKeyToArmSku(key);
      expect(name.startsWith("Standard_")).toBe(true);
      expect(name.toLowerCase()).toBe(key);
      const version = /_(v\d+)$/.exec(key)?.[1];
      if (version) expect(name.endsWith(`_${version}`)).toBe(true);
      expect(name).not.toMatch(/_V\d/);
    }
  });

  it("keeps the previous name for every size that is not a GPU size", () => {
    expect(vmKeyToArmSku("standard_d2s_v5")).toBe("Standard_D2s_v5");
    expect(vmKeyToArmSku("standard_e8ps_v5")).toBe("Standard_E8ps_v5");
    expect(vmKeyToArmSku("standard_b1ms")).toBe("Standard_B1ms");
    const others = Object.keys(VM_BASE_PRICES).filter((key) => !GPU_SIZES.includes(key));
    expect(others).toHaveLength(Object.keys(VM_BASE_PRICES).length - 2);
    for (const key of others) expect(vmKeyToArmSku(key)).toBe(previousArmSku(key));
  });
});

// Columns of the AWS bulk CSVs, in the files' order: every column the refresh
// reads under its real name, and a few of the others around them.
const EC2_COLUMNS = [
  "SKU",
  "TermType",
  "Unit",
  "PricePerUnit",
  "Currency",
  "Product Family",
  "Location",
  "Instance Type",
  "Tenancy",
  "Operating System",
  "CapacityStatus",
  "License Model",
  "Pre Installed S/W",
];
const RDS_COLUMNS = [
  "SKU",
  "TermType",
  "Unit",
  "PricePerUnit",
  "Currency",
  "Product Family",
  "Location",
  "Instance Type",
  "Database Engine",
  "Database Edition",
  "License Model",
  "Deployment Option",
];
type Row = Record<string, string>;
const EC2_ROW: Row = {
  TermType: "OnDemand",
  Unit: "Hrs",
  Currency: "USD",
  "Product Family": "Compute Instance",
  Location: "US East (N. Virginia)",
  Tenancy: "Shared",
  "Operating System": "Linux",
  CapacityStatus: "Used",
  "License Model": "No License required",
  "Pre Installed S/W": "NA",
};
const RDS_ROW: Row = {
  TermType: "OnDemand",
  Unit: "Hrs",
  Currency: "USD",
  "Product Family": "Database Instance",
  Location: "US East (N. Virginia)",
  "Database Engine": "PostgreSQL",
  "Database Edition": "",
  "License Model": "No license required",
  "Deployment Option": "Single-AZ",
};
const [EC2_SKU] = Object.keys(EC2_BASE_PRICES);
const [RDS_SKU] = Object.keys(RDS_BASE_PRICES);

// AWS writes prices with ten decimal places.
const perUnit = (price: number) => price.toFixed(10);
const ec2Row = (type: string, price: number, change: Row = {}): Row => ({
  ...EC2_ROW,
  "Instance Type": type,
  PricePerUnit: perUnit(price),
  ...change,
});
const rdsRow = (type: string, price: number, change: Row = {}): Row => ({
  ...RDS_ROW,
  "Instance Type": type,
  PricePerUnit: perUnit(price),
  ...change,
});
const ec2Rows = (prices: Record<string, number> = {}) =>
  Object.entries({ ...EC2_BASE_PRICES, ...prices }).map(([type, price]) => ec2Row(type, price));
const rdsRows = (prices: Record<string, number> = {}) =>
  Object.entries({ ...RDS_BASE_PRICES, ...prices }).map(([type, price]) => rdsRow(type, price));

interface CsvShape {
  // Header names to write in place of the real ones.
  rename?: Record<string, string>;
  // Columns left out of the header and every row.
  drop?: string[];
}

// A bulk CSV as AWS publishes it: a preamble, then a header and one row per
// price, every field quoted.
function bulkCsv(columns: string[], rows: Row[], shape: CsvShape = {}): string {
  const kept = columns.filter((column) => !shape.drop?.includes(column));
  const line = (values: string[]) => values.map((value) => `"${value}"`).join(",");
  return (
    [
      line(["FormatVersion", "v1.0"]),
      line(["Publication Date", "2026-09-30T00:00:00Z"]),
      line(kept.map((column) => shape.rename?.[column] ?? column)),
      ...rows.map((row, i) =>
        line(kept.map((column) => (column === "SKU" ? `SKU${i}` : (row[column] ?? "")))),
      ),
    ].join("\n") + "\n"
  );
}
const ec2Csv = (rows = ec2Rows(), shape: CsvShape = {}) => bulkCsv(EC2_COLUMNS, rows, shape);
const rdsCsv = (rows = rdsRows(), shape: CsvShape = {}) => bulkCsv(RDS_COLUMNS, rows, shape);

// Serve these CSVs in place of the default ones.
function awsServes(csv: { ec2?: string; rds?: string }) {
  const original = mocks.fetch.getMockImplementation()!;
  mocks.fetch.mockImplementation(async (url: string) => {
    if (csv.ec2 !== undefined && url.includes("AmazonEC2")) return new Response(csv.ec2);
    if (csv.rds !== undefined && url.includes("AmazonRDS")) return new Response(csv.rds);
    return original(url);
  });
}

// Answer Azure requests through answer(name, attempt), where attempt counts
// the requests for that name from 1; undefined falls back to the default.
function azureAnswers(
  answer: (name: string, attempt: number) => Response | Promise<Response> | undefined,
) {
  const original = mocks.fetch.getMockImplementation()!;
  const attempts = new Map<string, number>();
  mocks.fetch.mockImplementation(async (url: string) => {
    if (!url.startsWith("https://prices.azure.com/")) return original(url);
    const name = armSkuName(url) ?? "";
    const attempt = (attempts.get(name) ?? 0) + 1;
    attempts.set(name, attempt);
    return (await answer(name, attempt)) ?? original(url);
  });
}

function writesFor(provider: string): Record<string, unknown>[] {
  return mocks.write.mock.calls
    .filter(([path]) => String(path).endsWith(`data/${provider}-pricing/metadata.json`))
    .map(([, body]) => JSON.parse(body));
}

// What the refresh wrote to a file whose path ends in this suffix.
const written = (suffix: string) =>
  mocks.write.mock.calls
    .filter(([path]) => String(path).endsWith(suffix))
    .map(([, body]) => String(body));
const logged = () => vi.mocked(console.log).mock.calls.map(([line]) => String(line));

// The refresh workflow reads this receipt to tell the merge controller how many
// prices the refresh kept without the provider confirming them, and how many
// it added or changed.
const RECEIPT = "/virtual/refresh-receipt.json";
const receipts = () =>
  mocks.write.mock.calls.filter(([path]) => path === RECEIPT).map(([, body]) => JSON.parse(body));
const CLEAN = { failures: 0, unverified: 0, changed: 0, unverified_skus: [] };
function writeReceipt() {
  beforeEach(() => {
    process.env.REFRESH_RECEIPT = RECEIPT;
  });
  afterEach(() => {
    delete process.env.REFRESH_RECEIPT;
  });
}

// The clock every test starts at.
const CLOCK = Date.parse("2026-10-07T12:00:00Z");

async function run() {
  vi.resetModules();
  const saved = process.argv;
  process.argv = [...saved, "--write"];
  try {
    const script = await import("../../../scripts/refresh-pricing.js");
    await script.main();
  } finally {
    process.argv = saved;
  }
}

beforeEach(() => {
  mocks.fetch.mockReset();
  mocks.catalog.mockReset();
  mocks.catalog.mockResolvedValue(gcp);
  mocks.write.mockClear();
  mocks.spawn.mockClear();
  mocks.files.clear();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(CLOCK);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  process.exitCode = 0;
  // Every source answers with the bundled prices, so a clean run changes nothing.
  mocks.fetch.mockImplementation(async (url: string) => {
    if (url.includes("amazonaws.com")) {
      return new Response(url.includes("AmazonRDS") ? rdsCsv() : ec2Csv());
    }
    const name = armSkuName(url) ?? "";
    const key = SIZE_FOR_NAME[name];
    return new Response(azureBody(key ? [azureItem(name, VM_BASE_PRICES[key])] : []));
  });
});
afterEach(() => {
  process.exitCode = 0;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("pricing refresh certification", () => {
  it("writes dates only after complete retrieval and validation, preserving source vintage", async () => {
    await run();
    const meta = writesFor("gcp")[0];
    expect(meta.last_updated).toBe("2026-10-01");
    expect(meta.last_verified).toBe("2026-10-07");
    expect(meta.verified_at).toBe("2026-10-07T12:00:00.000Z");
    expect(meta.generated_at).toBe("2026-10-01T12:00:00.000Z");
    expect(meta.generator).toBe("CloudCostMCP/gcp-catalog@1");
    expect(meta.generator_inputs).toMatchObject({
      upstream_revision: "ac8edd2734343d1f43a759694c7a3569cea6931f",
    });
    const sources = meta.sources as Array<Record<string, string>>;
    expect(sources[0].source_vintage).toBe("2026-10-01");
    expect(sources[0].retrieved_at).toBe("2026-10-07T12:00:00.000Z");
    expect(sources[0].sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(writesFor("aws")).toHaveLength(1);
    expect(writesFor("azure")).toHaveLength(1);
    expect(process.exitCode).toBe(0);
  });
  it.each(["stale", "future", "missing", "empty"])(
    "does not advance GCP metadata for %s source data",
    async (kind) => {
      const timestamp =
        kind === "stale" ? Date.parse("2026-08-01") / 1000 : Date.parse("2026-11-01") / 1000;
      const doc =
        kind === "empty"
          ? { about: gcp.about }
          : { ...gcp, about: kind === "missing" ? {} : { timestamp } };
      mocks.catalog.mockResolvedValue(doc);
      await run();
      expect(writesFor("gcp")).toHaveLength(0);
      expect(writesFor("aws")).toHaveLength(1);
      expect(writesFor("azure")).toHaveLength(1);
      expect(process.exitCode).toBe(1);
    },
  );
  it("does not certify a failed AWS stream after enough rows were already read", async () => {
    const original = mocks.fetch.getMockImplementation()!;
    mocks.fetch.mockImplementation((url: string) => {
      if (!url.includes("AmazonEC2")) return original(url);
      let sent = false;
      return Promise.resolve(
        new Response(
          new ReadableStream({
            pull(controller) {
              if (!sent) {
                controller.enqueue(new TextEncoder().encode(ec2Csv()));
                sent = true;
              } else controller.error(new Error("upstream disconnected after rows"));
            },
          }),
        ),
      );
    });
    await run();
    expect(writesFor("aws")).toHaveLength(0);
    expect(writesFor("gcp")).toHaveLength(1);
    expect(process.exitCode).toBe(1);
  });
  it("does not advance GCP dates or prices when authenticated generation fails", async () => {
    mocks.catalog.mockRejectedValue(new Error("Catalog second page: HTTP 403"));
    await run();
    expect(writesFor("gcp")).toHaveLength(0);
    expect(
      mocks.write.mock.calls.some(([path]) => String(path).includes("data/gcp-pricing/")),
    ).toBe(false);
    expect(writesFor("aws")).toHaveLength(1);
    expect(writesFor("azure")).toHaveLength(1);
    expect(process.exitCode).toBe(1);
  });
  it("cannot certify old values preserved after a regional component disappears", async () => {
    const { region, name } = pricedPair(compute);
    const partial = structuredClone(gcp);
    delete partial.compute.instance[name].cost[region];
    mocks.catalog.mockResolvedValue(partial);
    await run();
    expect(writesFor("gcp")).toHaveLength(0);
    expect(
      mocks.write.mock.calls.some(([path]) => String(path).includes("data/gcp-pricing/")),
    ).toBe(false);
    expect(process.exitCode).toBe(1);
  });
  it("does not certify an unreachable Azure endpoint", async () => {
    const original = mocks.fetch.getMockImplementation()!;
    mocks.fetch.mockImplementation((url: string) =>
      url.includes("azure.com") ? Promise.reject(new Error("unavailable")) : original(url),
    );
    await run();
    expect(writesFor("azure")).toHaveLength(0);
    expect(process.exitCode).toBe(1);
  });
  it("does not stamp a provider when fallback module validation fails", async () => {
    mocks.spawn.mockReturnValueOnce({ status: 1 });
    await expect(run()).rejects.toThrow();
    expect(writesFor("aws")).toHaveLength(0);
  });
});

describe("refresh receipt", () => {
  writeReceipt();

  it("writes no receipt unless asked to", async () => {
    delete process.env.REFRESH_RECEIPT;
    await run();
    expect(receipts()).toEqual([]);
  });

  it("reports a clean refresh as no failures, no unconfirmed prices and no changed prices", async () => {
    await run();
    expect(receipts()).toEqual([CLEAN]);
    expect(process.exitCode).toBe(0);
  });

  it("counts and names prices kept because the provider returned nothing", async () => {
    const missing = Object.keys(EC2_BASE_PRICES).slice(0, 2);
    const original = mocks.fetch.getMockImplementation()!;
    mocks.fetch.mockImplementation(async (url: string) => {
      if (!url.includes("AmazonEC2")) return original(url);
      const rows = ec2Csv()
        .split("\n")
        .filter((row) => !missing.some((sku) => row.includes(`"${sku}"`)));
      return new Response(rows.join("\n"));
    });
    await run();
    expect(receipts()).toEqual([
      {
        failures: 0,
        unverified: 2,
        changed: 0,
        unverified_skus: missing.map((sku) => `AWS EC2: ${sku}`),
      },
    ]);
    // Within the coverage floor the refresh still succeeds and stamps AWS as
    // verified, which is why the count has to travel with the delivery.
    expect(process.exitCode).toBe(0);
    expect(writesFor("aws")).toHaveLength(1);
  });

  // A stand-in for the Retail Prices API that, like the real one, answers only
  // the names it was given, compared case-sensitively.
  function azureKnows(names: string[]) {
    const original = mocks.fetch.getMockImplementation()!;
    mocks.fetch.mockImplementation(async (url: string) => {
      if (!url.startsWith("https://prices.azure.com/")) return original(url);
      return names.includes(armSkuName(url) ?? "") ? original(url) : new Response(AZURE_EMPTY);
    });
  }

  it("confirms the two GPU prices now that they are requested by their exact names", async () => {
    azureKnows(Object.values(ARM_SKU_NAMES));
    await run();
    expect(azureRequests()).toEqual(AZURE_NAMES);
    expect(receipts()).toEqual([CLEAN]);
    const emptySha = createHash("sha256").update(AZURE_EMPTY).digest("hex");
    const sources = writesFor("azure")[0].sources as { url: string; sha256: string }[];
    expect(sources).toHaveLength(Object.keys(VM_BASE_PRICES).length);
    expect(sources.filter((source) => source.sha256 === emptySha)).toEqual([]);
  });

  it("kept and counted the two GPU prices while Azure answered them with an empty list", async () => {
    // What the API did for the miscased names, reproduced on the corrected ones.
    const gpu = GPU_SIZES.map((key) => ARM_SKU_NAMES[key]);
    azureKnows(Object.values(ARM_SKU_NAMES).filter((name) => !gpu.includes(name)));
    await run();
    expect(receipts()).toEqual([
      {
        failures: 0,
        unverified: 2,
        changed: 0,
        unverified_skus: GPU_SIZES.map((key) => `Azure VMs: ${key}`),
      },
    ]);
    // 46 of 48 clears the coverage floor: the run still succeeds and Azure is
    // stamped, with the empty answer's digest as the receipt for both sizes.
    expect(process.exitCode).toBe(0);
    const emptySha = createHash("sha256").update(AZURE_EMPTY).digest("hex");
    expect(emptySha).toBe("d05e6f94eecce83d548e0b39f3f76ef094c8653c0b9747f93828be4ad6134691");
    const sources = writesFor("azure")[0].sources as { url: string; sha256: string }[];
    expect(
      sources
        .filter((source) => source.sha256 === emptySha)
        .map((source) => armSkuName(source.url)),
    ).toEqual(gpu);
  });

  it("answers the old miscased names with the empty list, as Azure does", async () => {
    azureKnows(Object.values(ARM_SKU_NAMES));
    for (const key of GPU_SIZES) {
      const filter = `armSkuName eq '${previousArmSku(key)}'`;
      const response = await mocks.fetch(
        `https://prices.azure.com/api/retail/prices?$filter=${encodeURIComponent(filter)}`,
      );
      expect(await response.text()).toBe(AZURE_EMPTY);
    }
  });

  it("reports a provider failure", async () => {
    const original = mocks.fetch.getMockImplementation()!;
    mocks.fetch.mockImplementation((url: string) =>
      url.includes("azure.com") ? Promise.reject(new Error("unavailable")) : original(url),
    );
    await run();
    const [receipt] = receipts();
    expect(receipt.failures).toBeGreaterThan(0);
    expect(process.exitCode).toBe(1);
  });
});

describe("changed-price count", () => {
  writeReceipt();

  const changedGcp = (edit: (doc: typeof gcp) => void) => {
    const doc = structuredClone(gcp);
    edit(doc);
    mocks.catalog.mockResolvedValue(doc);
  };

  it("is zero, and says so, when every source gives back the bundled prices", async () => {
    await run();
    expect(receipts()).toEqual([CLEAN]);
    expect(logged()).toContain("Prices added or changed: 0");
    expect(writesFor("aws")).toHaveLength(1);
    expect(writesFor("azure")).toHaveLength(1);
    expect(writesFor("gcp")).toHaveLength(1);
    expect(process.exitCode).toBe(0);
  });

  it("counts an EC2 price AWS changed", async () => {
    const price = Math.round((EC2_BASE_PRICES[EC2_SKU] + 0.001) * 10000) / 10000;
    awsServes({ ec2: ec2Csv(ec2Rows({ [EC2_SKU]: price })) });
    await run();
    expect(receipts()).toEqual([{ ...CLEAN, changed: 1 }]);
    expect(logged()).toContain("Prices added or changed: 1");
    const [source] = written("src/pricing/aws/fallback-data.ts");
    expect(source).toContain(`  ${JSON.stringify(EC2_SKU)}: ${price},`);
    expect(process.exitCode).toBe(0);
  });

  it("counts an RDS price AWS changed", async () => {
    awsServes({ rds: rdsCsv(rdsRows({ [RDS_SKU]: RDS_BASE_PRICES[RDS_SKU] * 2 })) });
    await run();
    expect(receipts()).toEqual([{ ...CLEAN, changed: 1 }]);
  });

  it("does not count a difference that rounding to four places removes", async () => {
    awsServes({ ec2: ec2Csv(ec2Rows({ [EC2_SKU]: EC2_BASE_PRICES[EC2_SKU] + 0.00004 })) });
    await run();
    expect(receipts()).toEqual([CLEAN]);
  });

  it("counts an Azure price that changed", async () => {
    // A new price already at four places, so the written value is exactly it.
    const next = Math.round((VM_BASE_PRICES.standard_d2s_v5 + 0.01) * 10000) / 10000;
    azureAnswers((name) =>
      name === "Standard_D2s_v5" ? new Response(azureBody([azureItem(name, next)])) : undefined,
    );
    await run();
    expect(receipts()).toEqual([{ ...CLEAN, changed: 1 }]);
    const [source] = written("src/pricing/azure/fallback-data.ts");
    expect(source).toContain(`  standard_d2s_v5: ${next},`);
  });

  it.each<[string, (doc: typeof gcp) => void]>([
    [
      "a compute price",
      (doc) => {
        const { region, name } = pricedPair(compute);
        doc.compute.instance[name].cost[region].hour += 0.01;
      },
    ],
    [
      "a disk price",
      (doc) => {
        const { region, name } = pricedPair(disks);
        doc.compute.storage[DISK_SOURCE[name]].cost[region].month += 0.01;
      },
    ],
    [
      "a storage price",
      (doc) => {
        const { region, name } = pricedPair(buckets);
        doc.storage.bucket[BUCKET_SOURCE[name]].cost[region].month += 0.01;
      },
    ],
  ])("counts %s GCP changed", async (_label, edit) => {
    changedGcp(edit);
    await run();
    expect(receipts()).toEqual([{ ...CLEAN, changed: 1 }]);
    expect(writesFor("gcp")).toHaveLength(1);
  });

  it("counts a GCP price the bundled table did not have", async () => {
    // The refresh reads a bundled table without one price the source still has.
    const { region, name } = pricedPair(compute);
    const bundled: Table = structuredClone(compute);
    const price = bundled[region][name];
    delete bundled[region][name];
    mocks.files.set("data/gcp-pricing/compute-engine.json", JSON.stringify(bundled));
    await run();
    expect(receipts()).toEqual([{ ...CLEAN, changed: 1 }]);
    const [table] = written("data/gcp-pricing/compute-engine.json");
    expect(JSON.parse(table)[region][name]).toBe(price);
  });

  it("adds up the changes of every provider", async () => {
    awsServes({ ec2: ec2Csv(ec2Rows({ [EC2_SKU]: EC2_BASE_PRICES[EC2_SKU] + 0.001 })) });
    azureAnswers((name) =>
      name === "Standard_B1s"
        ? new Response(azureBody([azureItem(name, VM_BASE_PRICES.standard_b1s + 0.001)]))
        : undefined,
    );
    changedGcp((doc) => {
      const { region, name } = pricedPair(compute);
      doc.compute.instance[name].cost[region].hour += 0.01;
    });
    await run();
    expect(receipts()).toEqual([{ ...CLEAN, changed: 3 }]);
    expect(logged()).toContain("Prices added or changed: 3");
  });
});

describe("Azure requests that fail", () => {
  writeReceipt();
  const NAME = "Standard_D2s_v5";
  const KEY = "standard_d2s_v5";
  const timesAsked = (name: string) => azureRequests().filter((asked) => asked === name).length;

  it.each<[string, () => Response | Promise<Response>]>([
    ["an HTTP 429", () => new Response("Too Many Requests", { status: 429 })],
    ["an HTTP 503", () => new Response("Service Unavailable", { status: 503 })],
    [
      "a request that timed out",
      () => Promise.reject(new DOMException("The operation timed out.", "TimeoutError")),
    ],
    ["a body that is not JSON", () => new Response("<html>busy</html>")],
    [
      "an answer that would need a second page",
      () => new Response(JSON.stringify({ Items: [], NextPageLink: "https://example.test/2" })),
    ],
  ])("confirms a size whose first request failed with %s", async (_label, fail) => {
    azureAnswers((name, attempt) => (name === NAME && attempt === 1 ? fail() : undefined));
    await run();
    expect(timesAsked(NAME)).toBe(2);
    // Every size once, then the one that failed.
    expect(azureRequests()).toEqual([...AZURE_NAMES, NAME]);
    expect(receipts()).toEqual([CLEAN]);
    const sources = writesFor("azure")[0].sources as { url: string }[];
    expect(sources.filter((source) => armSkuName(source.url) === NAME)).toHaveLength(1);
    expect(process.exitCode).toBe(0);
  });

  it("keeps a size whose every request failed, after exactly three requests", async () => {
    azureAnswers((name) => (name === NAME ? new Response("", { status: 429 }) : undefined));
    await run();
    expect(timesAsked(NAME)).toBe(3);
    expect(azureRequests()).toEqual([...AZURE_NAMES, NAME, NAME]);
    expect(receipts()).toEqual([
      { ...CLEAN, unverified: 1, unverified_skus: [`Azure VMs: ${KEY}`] },
    ]);
    expect(
      logged().filter((line) => line === "  1 Azure request(s) failed; asking again after a pause"),
    ).toHaveLength(2);
    const sources = writesFor("azure")[0].sources as { url: string }[];
    expect(sources).toHaveLength(AZURE_NAMES.length - 1);
    expect(sources.map((source) => armSkuName(source.url))).not.toContain(NAME);
    expect(process.exitCode).toBe(0);
  });

  it("asks again, round by round, only for the sizes still failing", async () => {
    const [once, twice, always] = ["Standard_B1s", "Standard_E2s_v5", "Standard_F2s_v2"];
    const failures: Record<string, number> = { [once]: 1, [twice]: 2, [always]: Infinity };
    azureAnswers((name, attempt) =>
      attempt <= (failures[name] ?? 0) ? new Response("", { status: 429 }) : undefined,
    );
    await run();
    expect(azureRequests()).toEqual([...AZURE_NAMES, once, twice, always, twice, always]);
    expect(receipts()).toEqual([
      { ...CLEAN, unverified: 1, unverified_skus: [`Azure VMs: ${SIZE_FOR_NAME[always]}`] },
    ]);
  });

  it("lists the same sources in the same order when a size is answered only on a retry", async () => {
    await run();
    const clean = writesFor("azure")[0].sources as { url: string }[];
    expect(clean.map((source) => armSkuName(source.url))).toEqual(AZURE_NAMES);
    mocks.write.mockClear();
    // The first size in the table: in arrival order it would move to the end.
    const [first] = AZURE_NAMES;
    azureAnswers((name, attempt) =>
      name === first && attempt === 1 ? new Response("", { status: 429 }) : undefined,
    );
    await run();
    expect(azureRequests().at(-1)).toBe(first);
    const retried = writesFor("azure")[0].sources as { url: string }[];
    expect(retried.map((source) => source.url)).toEqual(clean.map((source) => source.url));
    expect(retried).toEqual(clean);
  });

  it("does not ask again for a size Azure answered with no items", async () => {
    expect(azureBody([])).toBe(AZURE_EMPTY);
    azureAnswers((name) => (name === NAME ? new Response(AZURE_EMPTY) : undefined));
    await run();
    expect(timesAsked(NAME)).toBe(1);
    expect(azureRequests()).toEqual(AZURE_NAMES);
    expect(receipts()).toEqual([
      { ...CLEAN, unverified: 1, unverified_skus: [`Azure VMs: ${KEY}`] },
    ]);
  });

  it("fails the provider after three requests for each size when Azure stays unreachable", async () => {
    azureAnswers(() => Promise.reject(new Error("unavailable")));
    await run();
    expect(azureRequests()).toEqual([...AZURE_NAMES, ...AZURE_NAMES, ...AZURE_NAMES]);
    expect(receipts()[0]).toMatchObject({ failures: 1, unverified: AZURE_NAMES.length });
    expect(writesFor("azure")).toHaveLength(0);
    expect(written("src/pricing/azure/fallback-data.ts")).toEqual([]);
    expect(process.exitCode).toBe(1);
  });
});

describe("Azure time budget", () => {
  writeReceipt();
  // All Azure requests share 8 minutes, and a retry round first pauses for 30
  // seconds. The clock only moves when a test moves it.
  const BUDGET = 8 * 60_000;
  const PAUSE = 30_000;
  const NAME = "Standard_D2s_v5";
  const KEY = "standard_d2s_v5";
  const LAST = AZURE_NAMES[AZURE_NAMES.length - 1];
  const throttled = () => new Response("", { status: 429 });
  // Set the clock to this long after the refresh started.
  const after = (elapsed: number) => vi.setSystemTime(CLOCK + elapsed);
  const asked = (name: string) => azureRequests().filter((each) => each === name).length;
  const unconfirmed = (keys: string[]) => keys.map((key) => `Azure VMs: ${key}`);
  const noTime = (count: number) =>
    `  ${count} Azure request(s) failed and no time is left to ask again`;
  const askingAgain = (count: number) =>
    `  ${count} Azure request(s) failed; asking again after a pause`;

  it("asks with three retries and a 30 second timeout, then once on a later round", async () => {
    expect(NAME).not.toBe(LAST);
    azureAnswers((name, attempt) => (name === NAME && attempt === 1 ? throttled() : undefined));
    await run();
    const options = mocks.fetch.mock.calls
      .filter(([url]) => String(url).startsWith("https://prices.azure.com/"))
      .map(([url, init, settings]) => [armSkuName(String(url)), init, settings]);
    expect(options).toEqual([
      ...AZURE_NAMES.map((name) => [name, undefined, { maxRetries: 3, defaultTimeoutMs: 30_000 }]),
      [NAME, undefined, { maxRetries: 0, defaultTimeoutMs: 30_000 }],
    ]);
    expect(receipts()).toEqual([CLEAN]);
  });

  it("stops asking once the budget runs out during the first pass", async () => {
    const asks = AZURE_NAMES.length - 3;
    azureAnswers((name) => {
      if (name === AZURE_NAMES[asks - 1]) after(BUDGET);
      return undefined;
    });
    await run();
    // The request under way when time ran out is still answered.
    expect(azureRequests()).toEqual(AZURE_NAMES.slice(0, asks));
    const unanswered = Object.keys(VM_BASE_PRICES).slice(asks);
    expect(receipts()).toEqual([
      { ...CLEAN, unverified: 3, unverified_skus: unconfirmed(unanswered) },
    ]);
    expect(logged()).toContain(noTime(3));
    expect(logged()).not.toContain(askingAgain(3));
    // Three short of every size still clears the coverage floor.
    expect(writesFor("azure")).toHaveLength(1);
    expect(process.exitCode).toBe(0);
  });

  it("finishes the refresh and its report when the budget runs out early", async () => {
    const asks = 5;
    azureAnswers((name) => {
      if (name === AZURE_NAMES[asks - 1]) after(BUDGET + 60_000);
      return undefined;
    });
    await run();
    expect(azureRequests()).toEqual(AZURE_NAMES.slice(0, asks));
    const unanswered = Object.keys(VM_BASE_PRICES).slice(asks);
    expect(receipts()).toEqual([
      {
        failures: 1,
        unverified: unanswered.length,
        changed: 0,
        unverified_skus: unconfirmed(unanswered),
      },
    ]);
    expect(logged()).toContain("Prices added or changed: 0");
    // Azure fails its coverage floor; the other two providers still refresh.
    expect(writesFor("azure")).toHaveLength(0);
    expect(writesFor("aws")).toHaveLength(1);
    expect(writesFor("gcp")).toHaveLength(1);
    expect(process.exitCode).toBe(1);
  });

  it("skips a retry round when the pause would reach the deadline", async () => {
    azureAnswers((name, attempt) => {
      if (name === LAST) after(BUDGET - PAUSE);
      return name === NAME && attempt === 1 ? throttled() : undefined;
    });
    await run();
    expect(asked(NAME)).toBe(1);
    expect(logged()).toContain(noTime(1));
    expect(logged()).not.toContain(askingAgain(1));
    expect(receipts()).toEqual([{ ...CLEAN, unverified: 1, unverified_skus: unconfirmed([KEY]) }]);
  });

  it("asks again while the pause still ends before the deadline", async () => {
    azureAnswers((name, attempt) => {
      if (name === LAST) after(BUDGET - PAUSE - 1);
      return name === NAME && attempt === 1 ? throttled() : undefined;
    });
    await run();
    expect(asked(NAME)).toBe(2);
    expect(logged()).toContain(askingAgain(1));
    expect(logged()).not.toContain(noTime(1));
    expect(receipts()).toEqual([CLEAN]);
  });

  it("skips the second round when the first used up the time", async () => {
    azureAnswers((name, attempt) => {
      if (name === NAME && attempt === 2) after(BUDGET - PAUSE);
      return name === NAME ? throttled() : undefined;
    });
    await run();
    expect(asked(NAME)).toBe(2);
    expect(logged().filter((line) => line === askingAgain(1))).toHaveLength(1);
    expect(logged()).toContain(noTime(1));
    expect(receipts()).toEqual([{ ...CLEAN, unverified: 1, unverified_skus: unconfirmed([KEY]) }]);
  });

  it("stops a retry round at the deadline", async () => {
    const [first, second] = [AZURE_NAMES[0], AZURE_NAMES[AZURE_NAMES.length - 1]];
    azureAnswers((name, attempt) => {
      if (attempt === 1 && (name === first || name === second)) return throttled();
      // The first retry is answered, but takes the rest of the time.
      if (name === first) after(BUDGET);
      return undefined;
    });
    await run();
    expect(azureRequests()).toEqual([...AZURE_NAMES, first]);
    expect(receipts()).toEqual([
      { ...CLEAN, unverified: 1, unverified_skus: unconfirmed([SIZE_FOR_NAME[second]]) },
    ]);
    expect(logged()).toContain(askingAgain(2));
    expect(logged()).toContain(noTime(1));
  });

  it("measures the budget from Azure's own start, however long the other providers took", async () => {
    // GCP and AWS take 25 minutes between them before Azure is asked anything,
    // far more than the 8 minute budget.
    const azureStart = CLOCK + 25 * 60_000;
    const original = mocks.fetch.getMockImplementation()!;
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url.includes("AmazonRDS")) vi.setSystemTime(azureStart);
      return original(url);
    });
    const asks = AZURE_NAMES.length - 3;
    azureAnswers((name) => {
      if (name === AZURE_NAMES[asks - 1]) vi.setSystemTime(azureStart + BUDGET);
      return undefined;
    });
    await run();
    // Asked from 25 minutes in, and cut off 8 minutes after Azure began.
    expect(azureRequests()).toEqual(AZURE_NAMES.slice(0, asks));
    const unanswered = Object.keys(VM_BASE_PRICES).slice(asks);
    expect(receipts()).toEqual([
      { ...CLEAN, unverified: 3, unverified_skus: unconfirmed(unanswered) },
    ]);
    expect(process.exitCode).toBe(0);
  });
});

describe("refresh job time limit", () => {
  // A constant written as a product of number literals, such as 8 * 60_000.
  function limit(source: string, pattern: RegExp): number {
    const found = pattern.exec(source);
    if (!found) throw new Error(`no limit matches ${pattern}`);
    const value = found[1]
      .split("*")
      .map((part) => Number(part.trim().replaceAll("_", "")))
      .reduce((product, part) => product * part, 1);
    if (!Number.isFinite(value) || value <= 0) throw new Error(`cannot read the limit ${found[1]}`);
    return value;
  }

  it("is longer than every provider limit added together, with 5 minutes to spare", () => {
    const script = readFileSync("scripts/refresh-pricing.ts", "utf8");
    const catalog = readFileSync("src/pricing/gcp/catalog.ts", "utf8");
    // GCP: one signal bounds the whole catalog retrieval.
    const gcp = limit(catalog, /const signal = AbortSignal\.timeout\(([\d_\s*]+)\);/);
    // AWS: the EC2 file, then the RDS file, each with its own timer.
    const aws = limit(script, /const AWS_CSV_TIMEOUT_MS = ([\d_\s*]+);/);
    const downloads = script.match(/controller\.abort\(\), AWS_CSV_TIMEOUT_MS\)/g)?.length ?? 0;
    // At least EC2 and RDS; a third file would count here too.
    expect(downloads).toBeGreaterThanOrEqual(2);
    // Azure: the budget, plus the one request that may start just before it ends.
    const budget = limit(script, /const AZURE_BUDGET_MS = ([\d_\s*]+);/);
    const request = limit(script, /const AZURE_REQUEST_TIMEOUT_MS = ([\d_\s*]+);/);
    const providers = gcp + aws * downloads + budget + request;
    const workflow = parse(readFileSync(".github/workflows/refresh-pricing.yml", "utf8"));
    const minutes = workflow.jobs.refresh["timeout-minutes"];
    expect(typeof minutes).toBe("number");
    expect(minutes * 60_000).toBeGreaterThan(providers + 5 * 60_000);
  });
});

describe("GCP entries outside the generator mapping", () => {
  writeReceipt();
  const errors = () => vi.mocked(console.error).mock.calls.map(([line]) => String(line));

  // This one reads the shipped tables on purpose: it checks that the mapping
  // covers every entry in them, which holds for any prices they contain.
  it("accepts the shipped tables as they are", async () => {
    await run();
    expect(errors().filter((line) => line.includes("not in the generator mapping"))).toEqual([]);
    expect(receipts()).toEqual([CLEAN]);
    for (const name of ["compute-engine.json", "persistent-disk.json", "cloud-storage.json"]) {
      expect(written(`data/gcp-pricing/${name}`)).toHaveLength(1);
    }
    expect(writesFor("gcp")).toHaveLength(1);
  });

  // Names no mapping uses and a region the refresh never requests.
  const NOWHERE = "xx-nowhere1";
  it.each<[string, string, Table, (table: Table) => string]>([
    [
      "a machine the mapping does not name",
      "compute-engine.json",
      compute,
      (table) => {
        const { region } = pricedPair(table);
        table[region]["zz-custom-4"] = 0.5;
        return `${region}/zz-custom-4`;
      },
    ],
    [
      "a region the refresh does not request",
      "compute-engine.json",
      compute,
      (table) => {
        const { name } = pricedPair(table);
        table[NOWHERE] = { [name]: 0.5 };
        return `${NOWHERE}/${name}`;
      },
    ],
    [
      "a disk type the mapping does not name",
      "persistent-disk.json",
      disks,
      (table) => {
        const { region } = pricedPair(table);
        table[region]["pd-unknown"] = 0.5;
        return `${region}/pd-unknown`;
      },
    ],
    [
      "a storage region the refresh does not request",
      "cloud-storage.json",
      buckets,
      (table) => {
        const { name } = pricedPair(table);
        table[NOWHERE] = { [name]: 0.5 };
        return `${NOWHERE}/${name}`;
      },
    ],
  ])("fails GCP for %s and names the entry", async (_label, fileName, shipped, add) => {
    expect(multipliers.gcp).not.toHaveProperty(NOWHERE);
    const table: Table = structuredClone(shipped);
    const entry = add(table);
    mocks.files.set(`data/gcp-pricing/${fileName}`, JSON.stringify(table));
    await run();
    const report = `catalog did not verify 1 existing prices: ${entry} (not in the generator mapping)`;
    expect(errors()).toContain(`  ERROR: ${report}; no GCP files or metadata written`);
    expect(receipts()).toEqual([{ ...CLEAN, failures: 1 }]);
    expect(
      mocks.write.mock.calls.some(([path]) => String(path).includes("data/gcp-pricing/")),
    ).toBe(false);
    // The other providers still refresh.
    expect(writesFor("aws")).toHaveLength(1);
    expect(writesFor("azure")).toHaveLength(1);
    expect(process.exitCode).toBe(1);
  });
});

describe("Azure answer selection", () => {
  writeReceipt();
  const NAME = "Standard_D2s_v5";
  const KEY = "standard_d2s_v5";
  const PRICE = VM_BASE_PRICES[KEY];
  const UNCONFIRMED = { ...CLEAN, unverified: 1, unverified_skus: [`Azure VMs: ${KEY}`] };

  function answerWith(items: unknown[], edit = (body: string) => body) {
    azureAnswers((name) => (name === NAME ? new Response(edit(azureBody(items))) : undefined));
  }
  // An item as the API returned it for this size, with the price set to the
  // bundled one so that confirming it changes nothing.
  const REAL = {
    currencyCode: "USD",
    retailPrice: 0.096,
    unitPrice: 0.096,
    armRegionName: "eastus",
    location: "US East",
    effectiveStartDate: "2021-11-01T00:00:00Z",
    meterName: "D2s v5",
    productName: "Virtual Machines Dsv5 Series",
    skuName: "Standard_D2s_v5",
    serviceName: "Virtual Machines",
    unitOfMeasure: "1 Hour",
    type: "Consumption",
    armSkuName: "Standard_D2s_v5",
  };
  // Stands in for a number that only exists in the body text.
  const OVERFLOW = 7777.7777;

  it.each<[string, unknown[], ((body: string) => string)?]>([
    // Two sizes can cost the same; an answer for one must not confirm the other.
    ["items filed under another size at this size's price", [azureItem("Standard_D2s_v4", PRICE)]],
    ["an item that names no size", [azureItem(NAME, PRICE, { armSkuName: undefined })]],
    ["the size named in another case", [azureItem("standard_d2s_v5", PRICE)]],
    [
      "two different Linux prices for the size",
      [azureItem(NAME, PRICE), azureItem(NAME, PRICE + 0.01, { meterName: "D2s v5 Dev" })],
    ],
    [
      "only Windows, Spot and low-priority items",
      [
        azureItem(NAME, 0.188, { productName: "Virtual Machines Dsv5 Series Windows" }),
        azureItem(NAME, 0.02, { meterName: "D2s v5 Spot" }),
        azureItem(NAME, 0.019, { meterName: "D2s v5 Low Priority" }),
      ],
    ],
    ["an item priced at zero", [azureItem(NAME, 0)]],
    // Compared as Azure sent them, before rounding to four places.
    [
      "two prices that differ only past the fourth place",
      [azureItem(NAME, 0.096), azureItem(NAME, 0.09601)],
    ],
    // The right size at the bundled price, but not a pay-as-you-go hourly
    // price in dollars for eastus.
    [
      "an item for another region",
      [azureItem(NAME, PRICE, { armRegionName: "westus", location: "US West" })],
    ],
    ["an item in another currency", [azureItem(NAME, PRICE, { currencyCode: "EUR" })]],
    ["a reservation price", [azureItem(NAME, PRICE, { type: "Reservation" })]],
    ["a dev/test price", [azureItem(NAME, PRICE, { type: "DevTestConsumption" })]],
    ["a price per month", [azureItem(NAME, PRICE, { unitOfMeasure: "1 Month" })]],
    [
      "an item from another service",
      [azureItem(NAME, PRICE, { serviceName: "Virtual Machines Licenses" })],
    ],
    ["a price written as a string", [azureItem(NAME, PRICE, { unitPrice: String(PRICE) })]],
    // JSON has no NaN: JSON.stringify sends it as null.
    ["a price of NaN, sent as null", [azureItem(NAME, Number.NaN)]],
    [
      "a price too large for a number",
      [azureItem(NAME, OVERFLOW)],
      (body) => body.replaceAll(String(OVERFLOW), "1e400"),
    ],
  ])("keeps the bundled price, unconfirmed, for %s", async (_label, items, edit) => {
    answerWith(items, edit);
    await run();
    expect(receipts()).toEqual([UNCONFIRMED]);
    // An answer is not a failed request, so it is not asked for again.
    expect(azureRequests().filter((name) => name === NAME)).toHaveLength(1);
    const [source] = written("src/pricing/azure/fallback-data.ts");
    expect(source).toContain(`  ${KEY}: ${PRICE},`);
  });

  it("says when Azure gave more than one price for a size", async () => {
    answerWith([azureItem(NAME, PRICE), azureItem(NAME, PRICE + 0.01)]);
    await run();
    expect(logged()).toContain(`  ${NAME}: 2 different Linux prices returned; not confirmed`);
  });

  it.each<[string, unknown[]]>([
    ["the same price twice", [azureItem(NAME, PRICE), azureItem(NAME, PRICE)]],
    ["an item as the API returns it", [{ ...REAL, retailPrice: PRICE, unitPrice: PRICE }]],
    [
      "the eastus price beside the same size elsewhere at another price",
      [
        azureItem(NAME, PRICE + 0.01, { armRegionName: "westus", location: "US West" }),
        azureItem(NAME, PRICE),
      ],
    ],
    [
      "the Linux price beside Windows, Spot and low-priority items",
      [
        azureItem(NAME, 0.188, { skuName: "D2s v5 Windows" }),
        azureItem(NAME, PRICE),
        azureItem(NAME, 0.02, { meterName: "D2s v5 Spot" }),
        azureItem(NAME, 0.019, { meterName: "D2s v5 Low Priority" }),
      ],
    ],
    [
      "the size's price beside another size's",
      [azureItem("Standard_D2s_v4", 0.5), azureItem(NAME, PRICE)],
    ],
  ])("confirms the price given as %s", async (_label, items) => {
    answerWith(items);
    await run();
    expect(receipts()).toEqual([CLEAN]);
  });
});

describe("AWS bulk CSV columns", () => {
  writeReceipt();

  function expectAwsFailed() {
    expect(process.exitCode).toBe(1);
    expect(receipts()[0].failures).toBe(1);
    expect(writesFor("aws")).toHaveLength(0);
    expect(written("src/pricing/aws/fallback-data.ts")).toEqual([]);
    // The other providers still refresh.
    expect(writesFor("azure")).toHaveLength(1);
    expect(writesFor("gcp")).toHaveLength(1);
  }

  it("uses the column names of the real files", () => {
    expect(EC2_COLUMNS).toContain("CapacityStatus");
    expect(EC2_COLUMNS).not.toContain("Capacity Status");
    expect(ec2Csv().split("\n")[2]).toMatch(/^"SKU","TermType","Unit","PricePerUnit","Currency",/);
    expect(rdsCsv().split("\n")[2]).toMatch(/^"SKU","TermType","Unit","PricePerUnit","Currency",/);
  });

  it.each(["Tenancy", "TermType", "CapacityStatus", "Product Family", "Unit", "Currency"])(
    "fails the provider when the EC2 file has no %s column",
    async (column) => {
      awsServes({ ec2: ec2Csv(undefined, { drop: [column] }) });
      await run();
      expectAwsFailed();
      expect(logged()).toContain(
        "  WARNING: AWS EC2 CSV stream failed: AWS EC2 CSV is missing a column the price selection needs",
      );
    },
  );

  it.each(["Database Engine", "Deployment Option", "TermType", "Unit", "Currency"])(
    "fails the provider when the RDS file has no %s column",
    async (column) => {
      awsServes({ rds: rdsCsv(undefined, { drop: [column] }) });
      await run();
      expectAwsFailed();
      expect(logged()).toContain(
        "  WARNING: AWS RDS CSV stream failed: AWS RDS CSV is missing a column the price selection needs",
      );
    },
  );

  it.each<[string, { ec2?: string; rds?: string }]>([
    ["no Instance Type column in EC2", { ec2: ec2Csv(undefined, { drop: ["Instance Type"] }) }],
    ["no Operating System column", { ec2: ec2Csv(undefined, { drop: ["Operating System"] }) }],
    ["no PricePerUnit column in EC2", { ec2: ec2Csv(undefined, { drop: ["PricePerUnit"] }) }],
    ["no Instance Type column in RDS", { rds: rdsCsv(undefined, { drop: ["Instance Type"] }) }],
    ["no PricePerUnit column in RDS", { rds: rdsCsv(undefined, { drop: ["PricePerUnit"] }) }],
  ])("fails the provider with %s", async (_label, csv) => {
    awsServes(csv);
    await run();
    expectAwsFailed();
  });

  describe("capacity status", () => {
    // AWS lists capacity reservations beside the on-demand price, sometimes
    // cheaper. Only the "Used" row is the price of the instance.
    const reserved = () => [
      ...ec2Rows(),
      ec2Row(EC2_SKU, EC2_BASE_PRICES[EC2_SKU] / 2, {
        CapacityStatus: "UnusedCapacityReservation",
      }),
      ec2Row(EC2_SKU, EC2_BASE_PRICES[EC2_SKU] / 4, {
        CapacityStatus: "AllocatedCapacityReservation",
      }),
    ];
    const bundledLine = `  ${JSON.stringify(EC2_SKU)}: ${EC2_BASE_PRICES[EC2_SKU]},`;

    it("reads CapacityStatus and ignores cheaper capacity-reservation rows", async () => {
      awsServes({ ec2: ec2Csv(reserved()) });
      await run();
      expect(receipts()).toEqual([CLEAN]);
      expect(written("src/pricing/aws/fallback-data.ts")[0]).toContain(bundledLine);
      expect(process.exitCode).toBe(0);
    });

    it("still reads the older spelling, Capacity Status", async () => {
      const csv = ec2Csv(reserved(), { rename: { CapacityStatus: "Capacity Status" } });
      expect(csv).toContain('"Capacity Status"');
      awsServes({ ec2: csv });
      await run();
      expect(receipts()).toEqual([CLEAN]);
      expect(written("src/pricing/aws/fallback-data.ts")[0]).toContain(bundledLine);
    });

    it("still takes the cheapest of the rows that are in use", async () => {
      const cheaper = ec2Row(EC2_SKU, EC2_BASE_PRICES[EC2_SKU] / 2, {
        "Pre Installed S/W": "SQL Std",
      });
      awsServes({ ec2: ec2Csv([...reserved(), cheaper]) });
      await run();
      expect(receipts()).toEqual([{ ...CLEAN, changed: 1 }]);
    });

    it.each<[string, CsvShape]>([
      ["neither spelling is present", { drop: ["CapacityStatus"] }],
      ["the column has another name", { rename: { CapacityStatus: "Capacity_Status" } }],
    ])("fails the provider when %s", async (_label, shape) => {
      awsServes({ ec2: ec2Csv(reserved(), shape) });
      await run();
      expectAwsFailed();
    });
  });

  describe("unit, currency and price format", () => {
    const rdsBundledLine = `  ${JSON.stringify(RDS_SKU)}: ${RDS_BASE_PRICES[RDS_SKU]},`;
    const ec2BundledLine = `  ${JSON.stringify(EC2_SKU)}: ${EC2_BASE_PRICES[EC2_SKU]},`;

    it("reads the ten-decimal prices AWS writes", async () => {
      expect(perUnit(0.634)).toBe("0.6340000000");
      for (const csv of [ec2Csv(), rdsCsv()]) {
        const rows = csv.split("\n").slice(3).filter(Boolean);
        expect(rows.length).toBeGreaterThan(0);
        for (const row of rows) expect(row).toMatch(/,"\d+\.\d{10}",/);
      }
      await run();
      expect(receipts()).toEqual([CLEAN]);
      expect(process.exitCode).toBe(0);
    });

    it("takes a changed price written with ten decimals", async () => {
      // Derived from whatever the tables hold today, so a real price change
      // to these sizes cannot make this test fail and block its own delivery.
      const other = (price: number) => Number((price + 0.6219).toFixed(4));
      const ec2Price = other(EC2_BASE_PRICES[EC2_SKU]!);
      const rdsPrice = other(RDS_BASE_PRICES[RDS_SKU]!);
      const ec2 = ec2Rows().map((row) =>
        row["Instance Type"] === EC2_SKU ? { ...row, PricePerUnit: perUnit(ec2Price) } : row,
      );
      const rds = rdsRows().map((row) =>
        row["Instance Type"] === RDS_SKU ? { ...row, PricePerUnit: perUnit(rdsPrice) } : row,
      );
      awsServes({ ec2: ec2Csv(ec2), rds: rdsCsv(rds) });
      await run();
      expect(receipts()).toEqual([{ ...CLEAN, changed: 2 }]);
      const table = written("src/pricing/aws/fallback-data.ts")[0];
      expect(table).toContain(`  ${JSON.stringify(EC2_SKU)}: ${ec2Price},`);
      expect(table).toContain(`  ${JSON.stringify(RDS_SKU)}: ${rdsPrice},`);
    });

    // A cheaper row that is not an hourly USD price must not stand in for one.
    it.each<[string, Row]>([
      ["a row priced per quantity", { Unit: "Quantity" }],
      ["a row in lower case hours", { Unit: "hrs" }],
      ["a row with no unit", { Unit: "" }],
      ["a row in another currency", { Currency: "CNY" }],
      ["a row with no currency", { Currency: "" }],
    ])("keeps the hourly USD EC2 price beside %s", async (_label, change) => {
      const cheaper = ec2Row(EC2_SKU, EC2_BASE_PRICES[EC2_SKU] / 2, change);
      awsServes({ ec2: ec2Csv([...ec2Rows(), cheaper]) });
      await run();
      expect(receipts()).toEqual([CLEAN]);
      expect(written("src/pricing/aws/fallback-data.ts")[0]).toContain(ec2BundledLine);
      expect(process.exitCode).toBe(0);
    });

    // The RDS file prices storage, IOPS and serverless capacity in the same
    // rows as instances, under other units.
    it.each<[string, Row]>([
      ["storage per GB-month", { Unit: "GB-Mo" }],
      ["IOPS per month", { Unit: "IOPS-Mo" }],
      ["serverless capacity per ACU-hour", { Unit: "ACU-hour" }],
      ["a price per vCPU-hour", { Unit: "vCPU-hour" }],
      ["another currency", { Currency: "CNY" }],
    ])("keeps the hourly USD RDS price beside a cheaper row for %s", async (_label, change) => {
      const cheaper = rdsRow(RDS_SKU, RDS_BASE_PRICES[RDS_SKU] / 4, change);
      awsServes({ rds: rdsCsv([...rdsRows(), cheaper]) });
      await run();
      expect(receipts()).toEqual([CLEAN]);
      expect(written("src/pricing/aws/fallback-data.ts")[0]).toContain(rdsBundledLine);
      expect(process.exitCode).toBe(0);
    });

    it("leaves a size unconfirmed when its only row is in another unit", async () => {
      const rows = rdsRows().map((row) =>
        row["Instance Type"] === RDS_SKU ? { ...row, Unit: "GB-Mo" } : row,
      );
      awsServes({ rds: rdsCsv(rows) });
      await run();
      expect(receipts()).toEqual([
        { ...CLEAN, unverified: 1, unverified_skus: [`AWS RDS: ${RDS_SKU}`] },
      ]);
      expect(written("src/pricing/aws/fallback-data.ts")[0]).toContain(rdsBundledLine);
    });

    // parseFloat reads the leading number of any text, so the first two would
    // have matched the bundled price exactly and the third would have read as
    // 0.01. None of them is a price.
    const malformed = (price: number) => [
      `${perUnit(price)} per GB`,
      `${perUnit(price)}abc`,
      "1e-2",
      "",
      "-0.01",
    ];

    it.each(malformed(EC2_BASE_PRICES[EC2_SKU]))(
      "leaves an EC2 size unconfirmed when its only row is priced %j",
      async (price) => {
        const rows = ec2Rows().map((row) =>
          row["Instance Type"] === EC2_SKU ? { ...row, PricePerUnit: price } : row,
        );
        awsServes({ ec2: ec2Csv(rows) });
        await run();
        expect(receipts()).toEqual([
          { ...CLEAN, unverified: 1, unverified_skus: [`AWS EC2: ${EC2_SKU}`] },
        ]);
        // One size is within the coverage floor: AWS is still written, with the
        // bundled price kept.
        expect(process.exitCode).toBe(0);
        expect(written("src/pricing/aws/fallback-data.ts")[0]).toContain(ec2BundledLine);
      },
    );

    it.each(malformed(RDS_BASE_PRICES[RDS_SKU]))(
      "leaves an RDS size unconfirmed when its only row is priced %j",
      async (price) => {
        const rows = rdsRows().map((row) =>
          row["Instance Type"] === RDS_SKU ? { ...row, PricePerUnit: price } : row,
        );
        awsServes({ rds: rdsCsv(rows) });
        await run();
        expect(receipts()).toEqual([
          { ...CLEAN, unverified: 1, unverified_skus: [`AWS RDS: ${RDS_SKU}`] },
        ]);
        expect(process.exitCode).toBe(0);
        expect(written("src/pricing/aws/fallback-data.ts")[0]).toContain(rdsBundledLine);
      },
    );

    it("ignores a malformed cheaper row and keeps the plain one", async () => {
      const cheaper = ec2Row(EC2_SKU, 0, { PricePerUnit: "0.0001 per GB" });
      awsServes({ ec2: ec2Csv([...ec2Rows(), cheaper]) });
      await run();
      expect(receipts()).toEqual([CLEAN]);
      expect(written("src/pricing/aws/fallback-data.ts")[0]).toContain(ec2BundledLine);
    });
  });
});
