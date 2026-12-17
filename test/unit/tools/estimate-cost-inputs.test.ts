import { describe, expect, it } from "vitest";
import { estimateCost, estimateCostSchema } from "../../../src/tools/estimate-cost.js";
import { parts, rate, rated, type RateRow } from "../../helpers/rates.js";

// How estimate_cost resolves region, currency and partially declared disks,
// end to end from HCL. Prices are invented.

const rows = [
  rate("aws", "compute", "t3.large", 5),
  rate("aws", "compute", "t3.large", 1, undefined, "eu-west-1"),
  rate("aws", "storage", "gp3", 0.5),
  rate("gcp", "compute", "e2-standard-2", 2),
  rate("gcp", "storage", "pd-ssd", 0.25),
  ...parts("aws", { EGRESS_GB: 0.5 }),
];
const AWS = (extra = "") =>
  'provider "aws" {\n  region = "us-east-1"\n}\nresource "aws_instance" "web" {\n  instance_type = "t3.large"\n' +
  extra +
  "}\n";
type Estimate = {
  total_monthly: number | null;
  total_yearly: number | null;
  known_monthly?: number;
  known_yearly?: number;
  currency: string;
  region: string;
  coverage: {
    complete: boolean;
    priced: number;
    requested: number;
    missing: { resource_id: string; reason: string }[];
  };
  by_resource: {
    resource_id: string;
    monthly_cost: number;
    notes?: string[];
    breakdown?: unknown[];
  }[];
  warnings: string[];
  original_usd?: { total_monthly: number };
  exchange_rate?: { rate: number; rate_as_of: string };
  pricing_metadata: { source: string; staleness: string };
};
async function estimate(
  content: string,
  extra: object = {},
  options: { egress?: boolean; rows?: RateRow[] } = {},
) {
  const engine = rated(options.rows ?? rows, { egress: options.egress });
  return (await estimateCost(
    estimateCostSchema.parse({ files: [{ path: "main.tf", content }], provider: "aws", ...extra }),
    engine.pricing,
    engine.config,
  )) as Estimate;
}

describe("estimateCost inputs", () => {
  it("prices in the configuration's region unless one is given", async () => {
    const detected = await estimate(AWS());
    expect(detected.region).toBe("us-east-1");
    expect(detected.total_monthly).toBe(3650);
    const overridden = await estimate(AWS(), { region: "eu-west-1" });
    expect(overridden.region).toBe("eu-west-1");
    expect(overridden.total_monthly).toBe(730);
    const unrated = await estimate(AWS(), { region: "ap-south-1" });
    expect(unrated.total_monthly).toBeNull();
    expect(unrated.coverage.missing[0].reason).toMatch(
      /^Supply aws\/ap-south-1\/compute\/t3\.large\/ in /,
    );
  });

  it("reports known subtotals in place of totals when a rate is missing", async () => {
    const partial = await estimate(
      AWS() + 'resource "aws_instance" "api" {\n  instance_type = "m5.large"\n}\n',
      {},
      { egress: true },
    );
    expect(partial.total_monthly).toBeNull();
    expect(partial.total_yearly).toBeNull();
    expect(partial.known_monthly).toBe(3700);
    expect(partial.known_yearly).toBe(44400);
    expect(partial.coverage).toMatchObject({ complete: false, priced: 2, requested: 3 });
    expect(partial.coverage.missing.map((m) => m.resource_id)).toEqual(["aws_instance.api"]);
    expect(partial.by_resource.map((r) => r.resource_id)).toEqual([
      "aws_instance.web",
      "synthetic-data-transfer-aws-us-east-1",
    ]);
    const whole = await estimate(AWS(), {}, { egress: true });
    expect(whole.total_monthly).toBe(3700);
    expect(whole).not.toHaveProperty("known_monthly");
  });

  it("converts totals and known subtotals with the static rate and keeps the USD figures", async () => {
    const eur = await estimate(AWS(), { currency: "EUR" });
    expect(eur.currency).toBe("EUR");
    expect(eur.total_monthly).toBeCloseTo(3650 * 0.92, 6);
    expect(eur.original_usd).toMatchObject({ total_monthly: 3650 });
    expect(eur.exchange_rate).toEqual({ rate: 0.92, rate_as_of: "2026-03" });
    const partial = await estimate(
      AWS() + 'resource "aws_instance" "api" {\n  instance_type = "m5.large"\n}\n',
      { currency: "EUR" },
    );
    expect(partial.total_monthly).toBeNull();
    expect(partial.known_monthly).toBeCloseTo(3650 * 0.92, 6);
  });

  it("prices a root disk of declared size and undeclared type, and blocks one of unknown size", async () => {
    const sized = await estimate(AWS("  root_block_device {\n    volume_size = 50\n  }\n"));
    expect(sized.total_monthly).toBe(3650 + 25);
    expect(sized.by_resource[0].notes).toContain(
      "Root disk type not declared; priced as gp3 general purpose storage",
    );
    const typed = await estimate(AWS('  root_block_device {\n    volume_type = "gp3"\n  }\n'));
    expect(typed.total_monthly).toBeNull();
    expect(typed.known_monthly).toBe(0);
    expect(typed.coverage.missing[0]).toEqual({
      resource_id: "aws_instance.web",
      reason: "Specify root disk type and positive size.",
    });
  });

  it("prices a GCP boot disk of declared size and undeclared type", async () => {
    const gcp = await estimate(
      'provider "google" {\n  region = "us-central1"\n}\n' +
        'resource "google_compute_instance" "web" {\n  machine_type = "e2-standard-2"\n  zone = "us-central1-a"\n' +
        "  boot_disk {\n    initialize_params {\n      size = 40\n    }\n  }\n}\n",
      { provider: "gcp", region: "us-central1" },
    );
    expect(gcp.total_monthly).toBe(1460 + 10);
    expect(gcp.by_resource[0].notes).toContain(
      "Root disk type not declared; priced as pd-ssd general purpose storage",
    );
  });

  it("leaves a database unpriced while a variable it needs has no value", async () => {
    const dbRows = [
      rate("aws", "compute", "t3.large", 5),
      rate("aws", "database", "db.r5.large", 8, "mysql"),
      rate("aws", "storage", "gp3", 7),
    ];
    const content =
      AWS() +
      'variable "ha" {\n  type = bool\n}\nvariable "size" {\n  type = number\n}\n' +
      'resource "aws_db_instance" "main" {\n  instance_class = "db.r5.large"\n  engine = "mysql"\n' +
      "  allocated_storage = var.size\n  multi_az = var.ha\n}\n";
    // Without values, Single-AZ and no storage would be a guess reported as complete.
    const unset = await estimate(content, {}, { rows: dbRows });
    expect(unset.total_monthly).toBeNull();
    expect(unset.known_monthly).toBe(3650);
    expect(unset.coverage.missing).toEqual([
      {
        resource_id: "aws_db_instance.main",
        reason:
          "Cannot read storage_size_gb, multi_az. Write a literal value or supply its variable.",
      },
    ]);
    expect(unset.warnings).toContain(
      'Resource "aws_db_instance.main" has storage_size_gb, multi_az that could not be read, so it is left unpriced. Write a literal value or supply its variable.',
    );
    const set = await estimate(content, { tfvars: "ha = true\nsize = 100\n" }, { rows: dbRows });
    expect(set.coverage.complete).toBe(true);
    expect(set.total_monthly).toBe(3650 + 8 * 730 * 2 + 700);
  });

  it("returns a null total, not zero, for a configuration with nothing to price", async () => {
    const empty = await estimate('provider "aws" {\n  region = "us-east-1"\n}\n');
    expect(empty.total_monthly).toBeNull();
    expect(empty.known_monthly).toBe(0);
    expect(empty.coverage).toMatchObject({ complete: false, priced: 0, requested: 0 });
    expect(empty.pricing_metadata).toMatchObject({ source: "unavailable", staleness: "stale" });
  });
});
