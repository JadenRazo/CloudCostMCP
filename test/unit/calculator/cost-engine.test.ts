import { describe, expect, it } from "vitest";
import { parts, rate, rated, resource } from "../../helpers/rates.js";

// Aggregation, coverage, synthetic egress and budget messages. Prices are
// invented round numbers; see test/helpers/rates.ts.

const rows = [
  rate("aws", "compute", "t3.large", 5),
  rate("aws", "storage", "gp3", 7),
  ...parts("aws", { EGRESS_GB: 0.5 }),
];
const web = () =>
  resource("aws_instance", { instance_type: "t3.large" }, { id: "aws_instance.web", name: "web" });
const disk = () =>
  resource(
    "aws_ebs_volume",
    { storage_type: "gp3", storage_size_gb: 10 },
    { id: "aws_ebs_volume.data", name: "data" },
  );

describe("CostEngine.calculateBreakdown", () => {
  it("totals resources by service and reports complete coverage", async () => {
    const breakdown = await rated(rows).cost.calculateBreakdown(
      [web(), disk()],
      "aws",
      "us-east-1",
    );
    expect(breakdown.provider).toBe("aws");
    expect(breakdown.region).toBe("us-east-1");
    expect(breakdown.currency).toBe("USD");
    expect(breakdown.pricing_model).toBe("on-demand");
    expect(breakdown.total_monthly).toBe(3720);
    expect(breakdown.total_yearly).toBe(44640);
    expect(breakdown.by_service).toEqual({ compute: 3650, block_storage: 70 });
    expect(Object.values(breakdown.by_service).reduce((a, b) => a + b, 0)).toBe(
      breakdown.total_monthly,
    );
    expect(breakdown.by_resource.map((r) => r.resource_id)).toEqual([
      "aws_instance.web",
      "aws_ebs_volume.data",
    ]);
    expect(breakdown.coverage).toEqual({ complete: true, priced: 2, requested: 2, missing: [] });
    expect(new Date(breakdown.generated_at).toISOString()).toBe(breakdown.generated_at);
    expect(breakdown.by_resource[0].provenance).toHaveLength(1);
    expect(breakdown.by_resource[0].provenance![0].source).toBe("local");
  });

  it("keeps known subtotals and names every resource it could not price", async () => {
    const breakdown = await rated(rows).cost.calculateBreakdown(
      [
        web(),
        resource("aws_instance", { instance_type: "m5.large" }, { id: "aws_instance.api" }),
        resource("aws_unknown_thing", {}, { id: "aws_unknown_thing.x" }),
      ],
      "aws",
      "us-east-1",
    );
    expect(breakdown.total_monthly).toBe(3650);
    expect(breakdown.coverage).toMatchObject({ complete: false, priced: 1, requested: 3 });
    expect(breakdown.coverage!.missing).toEqual([
      {
        resource_id: "aws_instance.api",
        reason: expect.stringMatching(
          /^Supply aws\/us-east-1\/compute\/m5\.large\/ in CLOUDCOST_RATES_FILE\./,
        ),
      },
      {
        resource_id: "aws_unknown_thing.x",
        reason: "Unsupported resource type. Review inventory before estimating.",
      },
    ]);
    expect(breakdown.warnings[0]).toBe("Synthetic egress excluded by configuration.");
    expect(breakdown.warnings[1]).toBe(
      "Incomplete coverage. Amounts are known subtotals only. Review missing rates and parser warnings.",
    );
    expect(breakdown.warnings).toContain(
      "aws_unknown_thing.x: Unsupported resource type. Review inventory before estimating.",
    );
  });

  it("is incomplete for an empty inventory and when the parser warned", async () => {
    const empty = await rated(rows).cost.calculateBreakdown([], "aws", "us-east-1");
    expect(empty.total_monthly).toBe(0);
    expect(empty.by_resource).toEqual([]);
    expect(empty.coverage).toEqual({ complete: false, priced: 0, requested: 0, missing: [] });
    expect(empty.estimated_egress_monthly).toBeUndefined();
    const warned = await rated(rows).cost.calculateBreakdown([web()], "aws", "us-east-1", [
      "Unresolved variable var.size",
    ]);
    expect(warned.coverage).toMatchObject({
      complete: false,
      priced: 1,
      requested: 1,
      missing: [],
    });
    expect(warned.warnings).toContain("Unresolved variable var.size");
  });

  it("bounds and cleans resource ids in missing entries", async () => {
    const breakdown = await rated(rows).cost.calculateBreakdown(
      [resource("aws_unknown_thing", {}, { id: "x".repeat(300) + "\x07" })],
      "aws",
      "us-east-1",
    );
    expect(breakdown.coverage!.missing[0].resource_id).toBe("x".repeat(256) + "…");
  });

  it("refuses to estimate with non-positive monthly hours", async () => {
    for (const monthly_hours of [0, -1, Number.NaN]) {
      const breakdown = await rated(rows, { pricing: { monthly_hours } }).cost.calculateBreakdown(
        [web()],
        "aws",
        "us-east-1",
      );
      expect(breakdown.coverage!.missing[0].reason).toBe("Set positive monthly hours.");
      expect(breakdown.total_monthly).toBe(0);
    }
  });
});

describe("synthetic internet egress", () => {
  it("adds one 100 GB line per provider and region and says how much of the total it is", async () => {
    const breakdown = await rated(rows, { egress: true }).cost.calculateBreakdown(
      [web(), disk()],
      "aws",
      "us-east-1",
    );
    expect(breakdown.by_resource.map((r) => r.resource_id)).toEqual([
      "aws_instance.web",
      "aws_ebs_volume.data",
      "synthetic-data-transfer-aws-us-east-1",
    ]);
    expect(breakdown.estimated_egress_monthly).toBe(50);
    expect(breakdown.total_monthly).toBe(3770);
    expect(breakdown.by_service.data_transfer).toBe(50);
    expect(breakdown.coverage).toMatchObject({ complete: true, priced: 3, requested: 3 });
    expect(breakdown.warnings).toEqual([
      "total_monthly includes a synthetic estimate of 100 GB/month internet egress ($50.00/mo, USD) — " +
        "see estimated_egress_monthly. Set CLOUDCOST_INCLUDE_DATA_TRANSFER=false to exclude it.",
    ]);
  });

  it("is left out when disabled, when declared explicitly and when nothing was priced", async () => {
    const disabled = await rated(rows).cost.calculateBreakdown([web()], "aws", "us-east-1");
    expect(disabled.by_resource).toHaveLength(1);
    expect(disabled.estimated_egress_monthly).toBeUndefined();
    expect(disabled.warnings).toEqual(["Synthetic egress excluded by configuration."]);

    const declared = await rated(rows, { egress: true }).cost.calculateBreakdown(
      [
        web(),
        resource("aws_data_transfer", { monthly_egress_gb: 10 }, { id: "aws_data_transfer.site" }),
      ],
      "aws",
      "us-east-1",
    );
    expect(declared.by_resource.map((r) => r.resource_id)).toEqual([
      "aws_instance.web",
      "aws_data_transfer.site",
    ]);
    expect(declared.estimated_egress_monthly).toBe(5);

    const nothing = await rated(rows, { egress: true }).cost.calculateBreakdown(
      [resource("aws_instance", { instance_type: "m5.large" })],
      "aws",
      "us-east-1",
    );
    expect(nothing.by_resource).toEqual([]);
    expect(nothing.coverage).toMatchObject({ priced: 0, requested: 1 });
  });

  it("makes the estimate incomplete, not cheaper, when the egress rate is absent", async () => {
    const breakdown = await rated([rate("aws", "compute", "t3.large", 5)], {
      egress: true,
    }).cost.calculateBreakdown([web()], "aws", "us-east-1");
    expect(breakdown.total_monthly).toBe(3650);
    expect(breakdown.coverage).toMatchObject({ complete: false, priced: 1, requested: 2 });
    expect(breakdown.coverage!.missing[0].resource_id).toBe(
      "synthetic-data-transfer-aws-us-east-1",
    );
    expect(breakdown.coverage!.missing[0].reason).toMatch(
      /^Supply aws\/us-east-1\/component\/EGRESS_GB\/ in /,
    );
  });

  it("counts a zero egress rate as priced", async () => {
    const breakdown = await rated(
      [rate("aws", "compute", "t3.large", 5), ...parts("aws", { EGRESS_GB: 0 })],
      { egress: true },
    ).cost.calculateBreakdown([web()], "aws", "us-east-1");
    expect(breakdown.coverage).toMatchObject({ complete: true, priced: 2, requested: 2 });
    expect(breakdown.total_monthly).toBe(3650);
    expect(breakdown.estimated_egress_monthly).toBeUndefined();
  });
});

describe("budget warnings", () => {
  const run = async (
    budget: { monthly_limit?: number; per_resource_limit?: number; warn_percentage?: number },
    resources = [web()],
  ) =>
    (await rated(rows, { budget }).cost.calculateBreakdown(resources, "aws", "us-east-1"))
      .budget_warnings;

  it("reports a breached monthly limit with the overage", async () => {
    expect(await run({ monthly_limit: 3000 })).toEqual([
      "BUDGET EXCEEDED: Monthly cost $3650 exceeds limit of $3000 by $650 (122%)",
    ]);
  });

  it("warns past the warn percentage and stays quiet below it", async () => {
    expect(await run({ monthly_limit: 4000 })).toEqual([
      "BUDGET WARNING: Monthly cost $3650 is at 91% of $4000 limit",
    ]);
    expect(await run({ monthly_limit: 4000, warn_percentage: 95 })).toBeUndefined();
    expect(await run({ monthly_limit: 10000, warn_percentage: 80 })).toBeUndefined();
    expect(await run({ monthly_limit: 3650, warn_percentage: 100 })).toBeUndefined();
    expect(await run({})).toBeUndefined();
  });

  it("names each resource over the per-resource limit", async () => {
    expect(await run({ per_resource_limit: 1000 }, [web(), disk()])).toEqual([
      "RESOURCE OVER BUDGET: aws_instance.web costs $3650/month, exceeds per-resource limit of $1000",
    ]);
  });

  it("gives no budget verdict on incomplete coverage", async () => {
    const breakdown = await rated(rows, { budget: { monthly_limit: 1 } }).cost.calculateBreakdown(
      [web(), resource("aws_unknown_thing", {})],
      "aws",
      "us-east-1",
    );
    expect(breakdown.coverage!.complete).toBe(false);
    expect(breakdown.budget_warnings).toBeUndefined();
  });
});
