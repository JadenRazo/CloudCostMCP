import { describe, expect, it } from "vitest";
import { readMapping } from "../../../src/data/loader.js";
import {
  MAX_CURRENT_PRICE_AGE_MS,
  catalogMapping,
  catalogRate,
  machineComponents,
  parseCatalogMappings,
  type CatalogSku,
} from "../../../src/pricing/gcp/catalog.js";

// Pure parsing and validation of Cloud Billing Catalog SKUs. Every SKU here is
// made up; none is a provider record.

const NOW = Date.parse("2026-06-01T12:00:00Z");
const HOUR = 3_600_000;
function sku(overrides: {
  description?: string;
  category?: Partial<CatalogSku["category"]>;
  effective?: string | null;
  unit?: string;
  rates?: CatalogSku["pricingInfo"][number]["pricingExpression"]["tieredRates"];
  history?: number;
}): CatalogSku {
  const effective =
    overrides.effective === undefined ? new Date(NOW - HOUR).toISOString() : overrides.effective;
  const info = {
    effectiveTime: effective as string,
    pricingExpression: {
      usageUnit: overrides.unit ?? "h",
      tieredRates: overrides.rates ?? [
        { startUsageAmount: 0, unitPrice: { currencyCode: "USD", units: "1", nanos: 250_000_000 } },
      ],
    },
  };
  return {
    skuId: "TEST-0001",
    description: overrides.description ?? "Synthetic Instance Core running in Testland",
    category: {
      serviceDisplayName: "Compute Engine",
      resourceFamily: "Compute",
      resourceGroup: "CPU",
      usageType: "OnDemand",
      ...overrides.category,
    },
    serviceRegions: ["us-central1"],
    pricingInfo: effective === null ? [] : [...Array(overrides.history ?? 0).fill(info), info],
  };
}

describe("parseCatalogMappings and catalogMapping", () => {
  const csv = [
    "id,service,family,group,description",
    "cpu.any,Compute Engine,Compute,CPU,% Instance Core running in %",
    "cpu.synthetic,Compute Engine,Compute,CPU,Synthetic Instance Core running in %",
    "ram.one,Compute Engine,Compute,RAM,Synthetic Instance Ram _ running in %",
    'quoted,Compute Engine,Storage,SSD,"Disk, fast (1.5x) in %"',
    "SECTION HEADING,,,,",
  ].join("\n");
  const rules = parseCatalogMappings(csv);

  it("turns SQL LIKE patterns into anchored, case-insensitive expressions", () => {
    expect(rules.map((rule) => rule.id)).toEqual(["cpu.any", "cpu.synthetic", "ram.one", "quoted"]);
    expect(rules[0].description.test("Other instance core RUNNING IN Somewhere")).toBe(true);
    expect(rules[0].description.test("prefix Other Instance Core running")).toBe(false);
    // _ matches exactly one character.
    expect(rules[2].description.test("Synthetic Instance Ram A running in X")).toBe(true);
    expect(rules[2].description.test("Synthetic Instance Ram AB running in X")).toBe(false);
    // Regular expression metacharacters in a description are literal.
    expect(rules[3].description.test("Disk, fast (1.5x) in Testland")).toBe(true);
    expect(rules[3].description.test("Disk, fast (1x5x) in Testland")).toBe(false);
  });

  it("lets a later rule win and requires service, family and group to match", () => {
    expect(catalogMapping(sku({}), rules)).toBe("cpu.synthetic");
    expect(
      catalogMapping(sku({ description: "Another Instance Core running in Testland" }), rules),
    ).toBe("cpu.any");
    expect(catalogMapping(sku({ category: { resourceGroup: "GPU" } }), rules)).toBeUndefined();
    expect(
      catalogMapping(sku({ category: { serviceDisplayName: "Cloud SQL" } }), rules),
    ).toBeUndefined();
    expect(catalogMapping(sku({ description: "Unrelated" }), rules)).toBeUndefined();
  });

  it("parses the shipped mapping table", () => {
    const shipped = parseCatalogMappings(readMapping("mapping.csv"));
    expect(shipped.length).toBeGreaterThan(10);
    for (const rule of shipped) {
      expect(rule.id).toMatch(/^[a-z0-9.-]+$/);
      expect(rule.service && rule.family).toBeTruthy();
      expect(rule.description).toBeInstanceOf(RegExp);
    }
  });
});

describe("catalogRate", () => {
  it("returns units plus nanos for one current USD tier", () => {
    expect(catalogRate(sku({}), "h", NOW)).toBe(1.25);
    expect(
      catalogRate(
        sku({ rates: [{ unitPrice: { currencyCode: "USD", nanos: 5_000_000 } }] }),
        "h",
        NOW,
      ),
    ).toBe(0.005);
    expect(
      catalogRate(sku({ rates: [{ unitPrice: { currencyCode: "USD", units: "0" } }] }), "h", NOW),
    ).toBe(0);
    // The newest pricing entry is the one read.
    expect(catalogRate(sku({ history: 2 }), "h", NOW)).toBe(1.25);
  });

  it("accepts a price up to 48 hours old and nothing older, undated or from the future", () => {
    expect(MAX_CURRENT_PRICE_AGE_MS).toBe(48 * HOUR);
    const at = (offset: number) => sku({ effective: new Date(NOW + offset).toISOString() });
    expect(catalogRate(at(-47 * HOUR), "h", NOW)).toBe(1.25);
    expect(catalogRate(at(-48 * HOUR), "h", NOW)).toBe(1.25);
    expect(() => catalogRate(at(-48 * HOUR - 1), "h", NOW)).toThrow(
      /missing, future or stale current pricing/,
    );
    expect(() => catalogRate(at(1), "h", NOW)).toThrow(/missing, future or stale/);
    expect(() => catalogRate(sku({ effective: "not a date" }), "h", NOW)).toThrow(
      /latest effective not a date/,
    );
    expect(() => catalogRate(sku({ effective: null }), "h", NOW)).toThrow(
      /SKU TEST-0001 .*\(0 pricing entries, latest effective absent, checked 2026-06-01T12:00:00.000Z; "Synthetic Instance Core running in Testland"\)/,
    );
  });

  it("rejects a unit, currency or amount it cannot vouch for", () => {
    expect(() => catalogRate(sku({ unit: "GiBy.mo" }), "h", NOW)).toThrow(
      "SKU TEST-0001: expected h, got GiBy.mo",
    );
    expect(() => catalogRate(sku({ rates: [] }), "h", NOW)).toThrow(
      "SKU TEST-0001 has no pricing tiers",
    );
    const money = (unitPrice: object) =>
      sku({ rates: [{ startUsageAmount: 0, unitPrice: unitPrice as never }] });
    for (const bad of [
      { currencyCode: "EUR", units: "1" },
      { currencyCode: "USD", units: "1", nanos: 1_000_000_000 },
      { currencyCode: "USD", units: "1", nanos: -1 },
      { currencyCode: "USD", units: "1", nanos: 0.5 },
      { currencyCode: "USD", units: "9007199254740993" },
    ])
      expect(() => catalogRate(money(bad), "h", NOW), JSON.stringify(bad)).toThrow(
        "SKU TEST-0001 has invalid USD money",
      );
    for (const malformed of [
      { currencyCode: "USD" },
      { currencyCode: "USD", units: 1 },
      { currencyCode: "USD", units: "1.5" },
      { currencyCode: "USD", units: "-1" },
    ])
      expect(() => catalogRate(money(malformed), "h", NOW), JSON.stringify(malformed)).toThrow();
  });

  it("rejects tiered and allowance pricing instead of picking a tier", () => {
    const usd = (nanos: number) => ({ currencyCode: "USD", units: "0", nanos });
    expect(() =>
      catalogRate(
        sku({
          rates: [
            { startUsageAmount: 0, unitPrice: usd(0) },
            { startUsageAmount: 5, unitPrice: usd(20_000_000) },
          ],
        }),
        "h",
        NOW,
      ),
    ).toThrow("SKU TEST-0001 has unsupported variable pricing tiers");
    expect(() =>
      catalogRate(sku({ rates: [{ startUsageAmount: 1, unitPrice: usd(20_000_000) }] }), "h", NOW),
    ).toThrow("unsupported variable pricing tiers");
  });
});

describe("machineComponents", () => {
  it("names the CPU and memory components of a supported family", () => {
    expect(machineComponents("e2-standard-2", { cpu: 2, ram: 8 })).toEqual([
      ["gce.compute.cpu.e2", 2],
      ["gce.compute.ram.e2", 8],
    ]);
    expect(machineComponents("c2-standard-4", { cpu: 4, ram: 16 })).toEqual([
      ["gce.compute.cpu.compute.optimized", 4],
      ["gce.compute.ram.compute.optimized", 16],
    ]);
    expect(machineComponents("n2d-highmem-2", { cpu: 2, ram: 16 }).map(([id]) => id)).toEqual([
      "gce.compute.cpu.n2d",
      "gce.compute.ram.n2d",
    ]);
  });

  it("adds accelerators and local disks, converting a monthly disk to hours", () => {
    expect(
      machineComponents("a2-highgpu-1g", {
        cpu: 12,
        ram: 85,
        a100: 1,
        "a100-80gb": 2,
        "local-ssd": 730,
      }),
    ).toEqual([
      ["gce.compute.cpu.a2", 12],
      ["gce.compute.ram.a2", 85],
      ["gce.compute.gpu.a100", 1],
      ["gce.compute.gpu.a100.80gb", 2],
      ["gce.storage.ssd.local", 1],
    ]);
  });

  it("refuses a family it has no components for and impossible quantities", () => {
    expect(() => machineComponents("m1-ultramem-40", { cpu: 40, ram: 961 })).toThrow(
      "Unsupported machine family m1",
    );
    expect(() => machineComponents("n1-standard-2", { cpu: 2, ram: 7.5 })).toThrow(
      "Unsupported machine family n1",
    );
    expect(() => machineComponents("e2-broken", { cpu: 0, ram: 8 })).toThrow(
      "Invalid machine quantities for e2-broken",
    );
    expect(() => machineComponents("e2-broken", { cpu: 2, ram: Number.NaN })).toThrow(
      "Invalid machine quantities",
    );
    expect(() => machineComponents("e2-broken", { cpu: 2, ram: 8, "local-ssd": -730 })).toThrow(
      "Invalid machine quantities",
    );
  });
});
