import { describe, expect, it } from "vitest";
import { Unavailable } from "../../../src/pricing/policy.js";
import { LIVE_COMPONENTS, LIVE_SERVICES } from "../../../src/pricing/pricing-engine.js";
import { getPricing, getPricingSchema } from "../../../src/tools/get-pricing.js";
import { parts, rate, rated } from "../../helpers/rates.js";

// Local lookups through the engine: routing, validation and the shape of a
// returned price. Live behaviour is covered in live.test.ts.

const rows = [
  rate("aws", "compute", "t3.large", 5),
  rate("aws", "compute", "t3.large", 6, "windows"),
  rate("aws", "database", "db.r5.large", 8, "mysql"),
  rate("aws", "database", "db.r5.large", 9, "postgres"),
  rate("aws", "storage", "gp3", 7),
  rate("aws", "kubernetes", "standard", 0.1),
  rate("aws", "nat-gateway", "nat", 0.05),
  rate("aws", "load-balancer", "application", 0.03),
  rate("aws", "gpu", "a10", 2),
  ...parts("aws", { EGRESS_GB: 0.5 }),
];

describe("PricingEngine.getPrice", () => {
  it("routes each service to its own row and unit", async () => {
    const { pricing } = rated(rows);
    const expected: [string, string, number, string][] = [
      ["compute", "t3.large", 5, "Hrs"],
      ["database", "db.r5.large", 8, "Hrs"],
      ["storage", "gp3", 7, "GB-Mo"],
      ["kubernetes", "standard", 0.1, "Hrs"],
      ["load-balancer", "application", 0.03, "Hrs"],
      ["gpu", "a10", 2, "Hrs"],
    ];
    for (const [service, sku, price, unit] of expected) {
      const found = await pricing.getPrice("aws", service, sku, "us-east-1");
      expect(found, service).toMatchObject({
        provider: "aws",
        service,
        resource_type: sku,
        region: "us-east-1",
        unit,
        price_per_unit: price,
        currency: "USD",
      });
      expect(found!.attributes.pricing_source).toBe("local");
      expect(new Date(found!.attributes.retrieved_at).toISOString()).toBe(
        found!.attributes.retrieved_at,
      );
      expect(Date.parse(found!.effective_date!)).toBeLessThanOrEqual(Date.now());
    }
    // A NAT gateway has one rate whatever name it is asked for by.
    expect(
      (await pricing.getPrice("aws", "nat-gateway", "anything", "us-east-1"))!.price_per_unit,
    ).toBe(0.05);
  });

  it("returns null for an absent row, an unknown service and component rows", async () => {
    const { pricing } = rated(rows);
    expect(await pricing.getPrice("aws", "compute", "m5.large", "us-east-1")).toBeNull();
    expect(await pricing.getPrice("aws", "compute", "t3.large", "eu-west-1")).toBeNull();
    expect(await pricing.getPrice("azure", "compute", "t3.large", "us-east-1")).toBeNull();
    expect(await pricing.getPrice("aws", "ec2", "t3.large", "us-east-1")).toBeNull();
    expect(await pricing.getPrice("aws", "toString", "t3.large", "us-east-1")).toBeNull();
    expect(await pricing.getPrice("aws", "component", "EGRESS_GB", "us-east-1")).toBeNull();
  });

  it("reports unusable input and unusable rates as errors, not as absent prices", async () => {
    const { pricing } = rated(rows);
    await expect(pricing.getPrice("aws", "compute", "t3 large", "us-east-1")).rejects.toThrow(
      "Missing SKU or region. Check parsed resources.",
    );
    await expect(pricing.getPrice("aws", "compute", "", "us-east-1")).rejects.toThrow(Unavailable);
    await expect(pricing.getPrice("aws", "compute", "t3.large", "US-EAST-1")).rejects.toThrow(
      Unavailable,
    );
    const expired = rated(rows, { ageDays: 45 }).pricing;
    await expect(expired.getPrice("aws", "compute", "t3.large", "us-east-1")).rejects.toThrow(
      /^Local rates expired/,
    );
  });
});

describe("PricingEngine.getProvider", () => {
  it("selects the variant from operating system, pricing model and engine", async () => {
    const aws = rated(rows).pricing.getProvider("aws");
    expect((await aws.getComputePrice("t3.large", "us-east-1")).price_per_unit).toBe(5);
    expect((await aws.getComputePrice("t3.large", "us-east-1", "Linux")).price_per_unit).toBe(5);
    expect((await aws.getComputePrice("t3.large", "us-east-1", "Windows")).price_per_unit).toBe(6);
    expect((await aws.getDatabasePrice("db.r5.large", "us-east-1")).price_per_unit).toBe(8);
    expect(
      (await aws.getDatabasePrice("db.r5.large", "us-east-1", "Postgres")).price_per_unit,
    ).toBe(9);
    expect((await aws.getStoragePrice("gp3", "us-east-1", 500)).price_per_unit).toBe(7);
    expect((await aws.getUsagePrice("EGRESS_GB", "us-east-1", 100)).price_per_unit).toBe(0.5);
    expect((await aws.getKubernetesPrice("us-east-1")).price_per_unit).toBe(0.1);
    expect((await aws.getNatGatewayPrice("us-east-1")).price_per_unit).toBe(0.05);
    expect((await aws.getLoadBalancerPrice("application", "us-east-1")).price_per_unit).toBe(0.03);
  });

  it("rejects quantities and variants it cannot look up", async () => {
    const aws = rated(rows).pricing.getProvider("aws");
    expect(() => aws.getComputePrice("t3.large", "us-east-1", "Windows Server!")).toThrow(
      "Check OS variant.",
    );
    for (const quantity of [-1, Number.NaN, Number.POSITIVE_INFINITY])
      await expect(aws.getUsagePrice("EGRESS_GB", "us-east-1", quantity)).rejects.toThrow(
        "Invalid quantity. Check parsed resources.",
      );
    await expect(aws.getStoragePrice("gp3", "us-east-1", -5)).rejects.toThrow("Invalid quantity");
    await expect(aws.getDatabasePrice("db.r5.large", "us-east-1", "my sql")).rejects.toThrow(
      "Missing SKU or region",
    );
  });

  it("names the missing row and why no live lookup will fill it", async () => {
    const aws = rated(rows).pricing.getProvider("aws");
    await expect(aws.getLoadBalancerPrice("network", "us-east-1")).rejects.toThrow(
      "Supply aws/us-east-1/load-balancer/network/ in CLOUDCOST_RATES_FILE." +
        " Or allow authorized live lookups with CLOUDCOST_LIVE=aws after reading docs/PRICING_POLICY.md.",
    );
    const mcp = rated(rows, { channel: "mcp" }).pricing.getProvider("azure");
    await expect(mcp.getComputePrice("Standard_B1s", "eastus")).rejects.toThrow(
      "Supply azure/eastus/compute/Standard_B1s/ in CLOUDCOST_RATES_FILE." +
        " Or allow authorized live lookups with CLOUDCOST_LIVE=azure and CLOUDCOST_MCP_DERIVED=true" +
        " after reading docs/PRICING_POLICY.md.",
    );
    const gcp = rated(rows).pricing.getProvider("gcp");
    await expect(gcp.getStoragePrice("pd-ssd", "us-central1", 10)).rejects.toThrow(
      "Supply gcp/us-central1/storage/pd-ssd/ in CLOUDCOST_RATES_FILE. Live lookup does not cover this rate.",
    );
  });

  it("declares which services and usage components a live lookup can cover", () => {
    expect([...LIVE_SERVICES.aws].sort()).toEqual(
      ["compute", "database", "kubernetes", "load-balancer", "nat-gateway", "storage"].sort(),
    );
    expect([...LIVE_SERVICES.azure].sort()).toEqual(
      ["compute", "kubernetes", "load-balancer", "nat-gateway", "storage"].sort(),
    );
    expect(LIVE_SERVICES.gcp).toEqual(["compute"]);
    expect(LIVE_COMPONENTS).toEqual(["EGRESS_GB", "NAT_DATA_GB"]);
    expect(rated(rows).pricing.liveProviders()).toEqual([]);
  });
});

describe("getPricing", () => {
  const lookup = (service: string, resource_type: string, provider = "aws", region = "us-east-1") =>
    getPricing(
      getPricingSchema.parse({ provider, service, resource_type, region }),
      rated(rows).pricing,
    ) as Promise<{
      price: Record<string, unknown> | null;
      coverage: { complete: boolean };
      warning?: string;
    }>;

  it("maps the tool's service names onto rate services", async () => {
    expect((await lookup("network", "nat")).price).toMatchObject({
      service: "nat-gateway",
      price_per_unit: 0.05,
    });
    expect((await lookup("nat_gateway", "nat")).price).toMatchObject({ price_per_unit: 0.05 });
    expect((await lookup("load_balancer", "application")).price).toMatchObject({
      service: "load-balancer",
      price_per_unit: 0.03,
    });
    expect((await lookup("gpu", "a10")).price).toMatchObject({ price_per_unit: 2, unit: "Hrs" });
    const compute = await lookup("compute", "t3.large");
    expect(compute.coverage).toEqual({ complete: true });
    expect(compute.price).not.toHaveProperty("description");
  });

  it("says direct lookups are local only when no row matches", async () => {
    const result = await lookup("compute", "Standard_B1s", "azure", "eastus");
    expect(result).toEqual({
      price: null,
      coverage: { complete: false },
      warning: "Direct rates are local only. Supply an authorized match in CLOUDCOST_RATES_FILE.",
    });
  });
});
