import { describe, expect, it } from "vitest";
import { detectAnomalies, detectAnomaliesSchema } from "../../../src/tools/detect-anomalies.js";
import { rate, rated } from "../../helpers/rates.js";

// Budget, concentration and oversizing findings on synthetic rates.

const rows = [
  rate("aws", "compute", "m5.4xlarge", 3),
  rate("aws", "compute", "t3.nano", 1),
  rate("azure", "compute", "Standard_D8s_v3", 4),
  rate("azure", "compute", "Standard_D2s_v3", 1),
  rate("gcp", "compute", "n2-standard-8", 4),
  rate("gcp", "compute", "e2-standard-2", 1),
];
const aws = (...instances: [string, string][]) =>
  'provider "aws" {\n  region = "us-east-1"\n}\n' +
  instances
    .map(
      ([name, type]) =>
        'resource "aws_instance" "' + name + '" {\n  instance_type = "' + type + '"\n}\n',
    )
    .join("");
const BOTH = aws(["big", "m5.4xlarge"], ["small", "t3.nano"]);
async function detect(content: string, extra: object = {}, path = "main.tf") {
  const engine = rated(rows);
  return detectAnomalies(
    detectAnomaliesSchema.parse({ files: [{ path, content }], provider: "aws", ...extra }),
    engine.pricing,
    engine.cache,
    engine.config,
  );
}

describe("detectAnomalies", () => {
  it("flags the resource that dominates spend and the oversized instance", async () => {
    const result = await detect(BOTH);
    expect(result.total_monthly).toBe(2920);
    expect(result.coverage).toEqual({ complete: true });
    expect(result.pricing_metadata).toMatchObject({ source: "local", staleness: "fresh" });
    expect(result.anomalies).toEqual([
      {
        type: "cost_concentration",
        severity: "medium",
        resource: "aws_instance.big",
        resource_type: "aws_instance",
        message: "Resource aws_instance.big accounts for 75.0% of total cost (concentration risk)",
        details: { current_cost: 2190, cost_share_percent: 75 },
      },
      {
        type: "potential_oversizing",
        severity: "low",
        resource: "aws_instance.big",
        resource_type: "aws_instance",
        message: "Instance aws_instance.big uses m5.4xlarge which may be over-provisioned",
        details: { current_cost: 2190 },
      },
    ]);
    expect(result.summary).toEqual({
      total_resources: 2,
      anomaly_count: 2,
      high_severity: 0,
      medium_severity: 1,
      low_severity: 1,
    });
    expect(result.recommendations).toHaveLength(2);
  });

  it("flags a breached total budget and each resource over its own limit", async () => {
    const result = await detect(BOTH, { budget_monthly: 2000, budget_per_resource: 1000 });
    const budget = result.anomalies.filter((a) => a.type === "budget_exceeded");
    expect(budget).toEqual([
      {
        type: "budget_exceeded",
        severity: "high",
        resource: "_total",
        resource_type: "aggregate",
        message: "Total monthly cost $2920.00 exceeds budget of $2000.00",
        details: { current_cost: 2920, threshold: 2000 },
      },
      {
        type: "budget_exceeded",
        severity: "high",
        resource: "aws_instance.big",
        resource_type: "aws_instance",
        message:
          "Resource aws_instance.big costs $2190.00/mo, exceeding per-resource budget of $1000.00",
        details: { current_cost: 2190, threshold: 1000 },
      },
    ]);
    expect(result.summary).toMatchObject({
      anomaly_count: 4,
      high_severity: 2,
      medium_severity: 1,
      low_severity: 1,
    });
    expect(result.recommendations[0]).toBe(
      "Total monthly cost exceeds budget by $920.00. Consider right-sizing or removing unused resources.",
    );
    expect(new Set(result.recommendations).size).toBe(result.recommendations.length);
  });

  it("stays quiet within budget and for a single modest resource", async () => {
    const within = await detect(BOTH, { budget_monthly: 2920, budget_per_resource: 2190 });
    expect(within.anomalies.some((a) => a.type === "budget_exceeded")).toBe(false);
    const single = await detect(aws(["small", "t3.nano"]));
    expect(single.total_monthly).toBe(730);
    expect(single.anomalies).toEqual([]);
    expect(single.summary).toMatchObject({ total_resources: 1, anomaly_count: 0 });
    expect(single.recommendations).toEqual([]);
  });

  it("judges oversizing by each provider's naming", async () => {
    const azure = await detect(
      'resource "azurerm_linux_virtual_machine" "big" {\n  size = "Standard_D8s_v3"\n  location = "eastus"\n}\n' +
        'resource "azurerm_linux_virtual_machine" "small" {\n  size = "Standard_D2s_v3"\n  location = "eastus"\n}\n',
      { provider: "azure", region: "eastus" },
    );
    expect(
      azure.anomalies.filter((a) => a.type === "potential_oversizing").map((a) => a.resource),
    ).toEqual(["azurerm_linux_virtual_machine.big"]);
    const gcp = await detect(
      'resource "google_compute_instance" "big" {\n  machine_type = "n2-standard-8"\n  zone = "us-central1-a"\n}\n' +
        'resource "google_compute_instance" "small" {\n  machine_type = "e2-standard-2"\n  zone = "us-central1-a"\n}\n',
      { provider: "gcp", region: "us-central1" },
    );
    expect(
      gcp.anomalies.filter((a) => a.type === "potential_oversizing").map((a) => a.resource),
    ).toEqual(["google_compute_instance.big"]);
  });

  it("refuses to judge an incomplete or empty estimate", async () => {
    await expect(detect(aws(["api", "m5.large"]), { budget_monthly: 1_000_000 })).rejects.toThrow(
      /^Incomplete coverage\./,
    );
    await expect(detect('provider "aws" {\n  region = "us-east-1"\n}\n')).rejects.toThrow(
      /Incomplete coverage/,
    );
  });
});
