import { describe, expect, it } from "vitest";
import { mapInstance } from "../../../src/mapping/instance-mapper.js";
import { mapRegion } from "../../../src/mapping/region-mapper.js";
import { optimizeCost, optimizeCostSchema } from "../../../src/tools/optimize-cost.js";
import { rate, rated, type RateRow } from "../../helpers/rates.js";

// Recommendations computed from synthetic rates on all three providers.

const hcl = (body: string) => 'provider "aws" {\n  region = "us-east-1"\n}\n' + body;
const instance = (type: string, tags = "") =>
  hcl('resource "aws_instance" "web" {\n  instance_type = "' + type + '"\n' + tags + "}\n");
/** The same synthetic instance on every provider, in the regions the tool will ask for. */
function everywhere(type: string, prices: { aws: number; azure: number; gcp: number }): RateRow[] {
  return (["aws", "azure", "gcp"] as const).map((provider) =>
    rate(
      provider,
      "compute",
      mapInstance(type, "aws", provider)!,
      prices[provider],
      undefined,
      mapRegion("us-east-1", "aws", provider),
    ),
  );
}
async function optimize(rows: RateRow[], content: string, providers?: string[]) {
  const engine = rated(rows);
  return (await optimizeCost(
    optimizeCostSchema.parse({
      files: [{ path: "main.tf", content }],
      ...(providers ? { providers } : {}),
    }),
    engine.pricing,
    engine.config,
  )) as {
    recommendations: Record<string, unknown>[];
    coverage: Record<string, unknown>[];
    reserved_pricing: unknown[];
    warnings: string[];
    total_potential_savings: number;
  };
}

describe("optimizeCost", () => {
  it("recommends the cheapest provider when it saves at least a fifth", async () => {
    const result = await optimize(
      everywhere("t3.large", { aws: 1, azure: 0.5, gcp: 0.25 }),
      instance("t3.large"),
    );
    expect(result.recommendations).toEqual([
      {
        resource_id: "aws_instance.web",
        resource_name: "web",
        type: "switch_provider",
        description:
          "GCP offers this resource at $182.50/month vs $730.00/month on AWS, saving approximately 75%.",
        current_monthly_cost: 730,
        estimated_monthly_cost: 182.5,
        monthly_savings: 547.5,
        percentage_savings: 75,
        confidence: "medium",
        provider: "gcp",
      },
    ]);
    expect(result.total_potential_savings).toBe(547.5);
    expect(result.warnings).toEqual([
      "No approved reservation discount table. Savings are illustrative.",
    ]);
    expect(result.reserved_pricing).toEqual([]);
    expect(result.coverage.map((c) => c.provider)).toEqual(["aws", "azure", "gcp"]);
    for (const entry of result.coverage) {
      expect(entry).toMatchObject({ complete: true, priced: 1, requested: 1, missing: [] });
      expect(entry.pricing_metadata).toMatchObject({ source: "local", staleness: "fresh" });
    }
  });

  it("does not recommend a switch for a small saving or within one provider", async () => {
    const close = await optimize(
      everywhere("t3.large", { aws: 1, azure: 0.9, gcp: 0.85 }),
      instance("t3.large"),
    );
    expect(close.recommendations).toEqual([]);
    expect(close.total_potential_savings).toBe(0);
    const only = await optimize(
      everywhere("t3.large", { aws: 1, azure: 0.5, gcp: 0.25 }),
      instance("t3.large"),
      ["aws"],
    );
    expect(only.recommendations).toEqual([]);
    expect(only.coverage.map((c) => c.provider)).toEqual(["aws"]);
  });

  it("suggests right-sizing a large instance unless its tags say it is busy", async () => {
    const rows = [rate("aws", "compute", "t3.xlarge", 2)];
    const idle = await optimize(rows, instance("t3.xlarge"), ["aws"]);
    expect(idle.recommendations).toHaveLength(1);
    expect(idle.recommendations[0]).toMatchObject({
      type: "right_size",
      current_monthly_cost: 1460,
      percentage_savings: 30,
      provider: "aws",
    });
    expect(idle.recommendations[0].monthly_savings).toBeCloseTo(438, 9);
    expect(idle.recommendations[0].estimated_monthly_cost).toBeCloseTo(1022, 9);
    expect(idle.total_potential_savings).toBe(438);
    const busy = await optimize(
      rows,
      instance("t3.xlarge", '  tags = {\n    Environment = "production"\n  }\n'),
      ["aws"],
    );
    expect(busy.recommendations).toEqual([]);
  });

  it("suggests a cooler tier for standard object storage", async () => {
    const result = await optimize(
      [rate("aws", "storage", "STANDARD", 0.25)],
      hcl('resource "aws_s3_bucket" "assets" {}\n'),
      ["aws"],
    );
    expect(result.recommendations).toHaveLength(1);
    expect(result.recommendations[0]).toMatchObject({
      type: "storage_tier",
      current_monthly_cost: 25,
      percentage_savings: 40,
      confidence: "low",
    });
    expect(result.recommendations[0].monthly_savings).toBeCloseTo(10, 9);
    expect(result.total_potential_savings).toBe(10);
  });

  it("makes no recommendation from an incomplete comparison", async () => {
    const rows = everywhere("t3.large", { aws: 1, azure: 0.5, gcp: 0.25 }).filter(
      (r) => r.provider !== "gcp",
    );
    await expect(optimize(rows, instance("t3.large"))).rejects.toThrow(/^Incomplete coverage\./);
    await expect(optimize(rows, instance("t3.large"), ["aws", "azure"])).resolves.toMatchObject({
      total_potential_savings: 365,
    });
  });
});
