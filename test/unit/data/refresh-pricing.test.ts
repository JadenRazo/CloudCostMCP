import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import compute from "../../../data/gcp-pricing/compute-engine.json" with { type: "json" };
import multipliers from "../../../data/region-price-multipliers.json" with { type: "json" };
import { EC2_BASE_PRICES, RDS_BASE_PRICES } from "../../../src/pricing/aws/fallback-data.js";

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
