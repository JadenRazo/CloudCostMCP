import { afterAll, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Synthetic integers for deterministic tool tests. No provider access or host keys.
const dir = mkdtempSync(join(tmpdir(), "cloudcost-synthetic-"));
const file = join(dir, "rates.json");
const rates = [];
for (const [provider, region, compute, storage] of [
  [
    "aws",
    "us-east-1",
    [
      "t3.nano",
      "t3.micro",
      "t3.small",
      "t3.medium",
      "t3.large",
      "t3.2xlarge",
      "m5.large",
      "p4d.24xlarge",
      "m5.4xlarge",
    ],
    ["gp3", "gp2", "STANDARD"],
  ],
  ["aws", "eu-west-1", ["t3.large"], ["gp3"]],
  ["azure", "eastus", ["Standard_B1s", "Standard_B1ms", "Standard_D2s_v3"], ["Premium_LRS"]],
  ["gcp", "us-central1", ["e2-standard-2", "n1-standard-2"], ["pd-ssd"]],
  ["gcp", "us-east1", ["e2-micro", "e2-small"], ["pd-ssd"]],
] as const) {
  for (const [index, sku] of compute.entries())
    rates.push({ provider, region, service: "compute", sku, unit: "Hrs", price: index + 1 });
  for (const sku of storage)
    rates.push({ provider, region, service: "storage", sku, unit: "GB-Mo", price: 7 });
  rates.push({ provider, region, service: "component", sku: "EGRESS_GB", unit: "USD", price: 0 });
}
for (const variant of ["mysql", "postgres"])
  rates.push({
    provider: "aws",
    region: "us-east-1",
    service: "database",
    sku: "db.r5.large",
    variant,
    unit: "Hrs",
    price: 8,
  });
writeFileSync(
  file,
  JSON.stringify({ version: 1, currency: "USD", as_of: new Date().toISOString(), rates }),
);
vi.stubEnv("CLOUDCOST_RATES_FILE", file);
vi.stubEnv("CLOUDCOST_LIVE", "");
vi.stubEnv("GCP_PRICING_API_KEY", undefined);
vi.stubGlobal("fetch", async () => {
  throw new Error("Network disabled in tests");
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
