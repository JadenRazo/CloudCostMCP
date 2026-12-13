import { createHash } from "node:crypto";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import compute from "../../../data/gcp-pricing/compute-engine.json" with { type: "json" };
import multipliers from "../../../data/region-price-multipliers.json" with { type: "json" };
import { EC2_BASE_PRICES, RDS_BASE_PRICES } from "../../../src/pricing/aws/fallback-data.js";
import { VM_BASE_PRICES } from "../../../src/pricing/azure/fallback-data.js";
import { vmKeyToArmSku } from "../../../scripts/refresh-pricing.js";

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  catalog: vi.fn(),
  write: vi.fn(),
  spawn: vi.fn(() => ({ status: 0 })),
}));
vi.mock("fs", async (original) => ({
  ...(await original<typeof import("node:fs")>()),
  writeFileSync: mocks.write,
}));
vi.mock("child_process", () => ({ spawnSync: mocks.spawn }));
vi.mock("../../../src/pricing/fetch-utils.js", () => ({ fetchWithRetry: mocks.fetch }));

vi.mock("../../../src/pricing/gcp/catalog.js", () => ({ generateCatalog: mocks.catalog }));

const gcp = {
  about: {
    generated: "2026-10-01T12:00:00.000Z",
    timestamp: Date.parse("2026-10-01T12:00:00Z") / 1000,
  },
  compute: {
    instance: Object.fromEntries(
      Object.keys(compute["us-central1"]).map((sku) => [
        sku,
        {
          cost: Object.fromEntries(
            Object.keys(multipliers.gcp).map((region) => [region, { hour: 1 }]),
          ),
        },
      ]),
    ),
    storage: Object.fromEntries(
      ["hdd", "ssd", "balanced", "extreme"].map((sku) => [sku, { cost: {} }]),
    ),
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
    bucket: Object.fromEntries(
      ["standard", "nearline", "coldline", "archiv"].map((sku) => [sku, { cost: {} }]),
    ),
  },
};

// Populate the same 37 regional sections without writing any repository files.
const regions = Object.keys(multipliers.gcp);
for (const section of [gcp.compute.storage, gcp.storage.bucket]) {
  for (const entry of Object.values(section)) {
    entry.cost = Object.fromEntries(regions.map((region) => [region, { month: 0.1 }]));
  }
}

// Every bundled Azure size under the exact armSkuName the Retail Prices API
// files it under. The API compares that name case-sensitively and answers a
// name in the wrong case with an empty list, not an error.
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

function awsCsv(rds = false): string {
  const prices = rds ? RDS_BASE_PRICES : EC2_BASE_PRICES;
  return (
    '"Publication Date","2026-09-30T00:00:00Z"\n' +
    "SKU,Instance Type,Operating System,Tenancy,TermType,Capacity Status,Product Family,PricePerUnit,Database Engine,Deployment Option\n" +
    Object.entries(prices)
      .map(
        ([sku, price]) =>
          `sku,${sku},Linux,Shared,OnDemand,Used,Compute Instance,${price},PostgreSQL,Single-AZ\n`,
      )
      .join("")
  );
}

function writesFor(provider: string): Record<string, unknown>[] {
  return mocks.write.mock.calls
    .filter(([path]) => String(path).endsWith(`data/${provider}-pricing/metadata.json`))
    .map(([, body]) => JSON.parse(body));
}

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
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-07T12:00:00Z"));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  process.exitCode = 0;
  mocks.fetch.mockImplementation(async (url: string) => {
    if (url.includes("amazonaws.com")) return new Response(awsCsv(url.includes("AmazonRDS")));
    return new Response(
      JSON.stringify({
        Items: [
          {
            unitPrice: 0.1,
            productName: "Virtual Machines",
            skuName: "Linux",
            meterName: "Linux",
            effectiveStartDate: "2023-01-01T00:00:00Z",
          },
        ],
      }),
    );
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
                controller.enqueue(new TextEncoder().encode(awsCsv()));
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
    const partial = structuredClone(gcp);
    delete partial.compute.instance["e2-standard-2"].cost["us-central1"];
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

// The refresh workflow reads this receipt to tell the merge controller how many
// prices the refresh kept without the provider confirming them.
describe("refresh receipt", () => {
  const RECEIPT = "/virtual/refresh-receipt.json";
  const receipts = () =>
    mocks.write.mock.calls.filter(([path]) => path === RECEIPT).map(([, body]) => JSON.parse(body));

  beforeEach(() => {
    process.env.REFRESH_RECEIPT = RECEIPT;
  });
  afterEach(() => {
    delete process.env.REFRESH_RECEIPT;
  });

  it("writes no receipt unless asked to", async () => {
    delete process.env.REFRESH_RECEIPT;
    await run();
    expect(receipts()).toEqual([]);
  });

  it("reports a clean refresh as no failures and no unconfirmed prices", async () => {
    await run();
    expect(receipts()).toEqual([{ failures: 0, unverified: 0, unverified_skus: [] }]);
    expect(process.exitCode).toBe(0);
  });

  it("counts and names prices kept because the provider returned nothing", async () => {
    const missing = Object.keys(EC2_BASE_PRICES).slice(0, 2);
    const original = mocks.fetch.getMockImplementation()!;
    mocks.fetch.mockImplementation(async (url: string) => {
      if (!url.includes("AmazonEC2")) return original(url);
      const rows = awsCsv()
        .split("\n")
        .filter((row) => !missing.some((sku) => row.includes(`,${sku},`)));
      return new Response(rows.join("\n"));
    });
    await run();
    expect(receipts()).toEqual([
      {
        failures: 0,
        unverified: 2,
        unverified_skus: missing.map((sku) => `AWS EC2: ${sku}`),
      },
    ]);
    // Within the coverage floor the refresh still succeeds and stamps AWS as
    // verified, which is why the count has to travel with the delivery.
    expect(process.exitCode).toBe(0);
    expect(writesFor("aws")).toHaveLength(1);
  });

  // The exact body Azure returns for a size it does not know, which includes a
  // known size named in the wrong case.
  const AZURE_EMPTY =
    '{"BillingCurrency":"USD","CustomerEntityId":"Default","CustomerEntityType":"Retail","Items":[],"NextPageLink":null,"Count":0}';
  const armSkuName = (url: string) => /armSkuName eq '([^']*)'/.exec(decodeURIComponent(url))?.[1];
  const azureRequests = () =>
    mocks.fetch.mock.calls
      .map(([url]) => String(url))
      .filter((url) => url.startsWith("https://prices.azure.com/"))
      .map(armSkuName);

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
    expect(azureRequests()).toEqual(Object.values(ARM_SKU_NAMES));
    expect(receipts()).toEqual([{ failures: 0, unverified: 0, unverified_skus: [] }]);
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
