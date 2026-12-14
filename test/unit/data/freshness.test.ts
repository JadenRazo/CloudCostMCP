import { it } from "vitest";
import assert from "node:assert/strict";
import { MS_PER_DAY } from "../../../src/data/freshness.js";
import { getPricingMetadata } from "../../../src/data/loader.js";
import type { CostBreakdown } from "../../../src/types/pricing.js";

function evidence(source: string, days: number | null): CostBreakdown {
  const as_of = days === null ? null : new Date(Date.now() - days * MS_PER_DAY).toISOString();
  return {
    by_resource: [{ provenance: [{ source, as_of, retrieved_at: new Date().toISOString() }] }],
  } as CostBreakdown;
}

it("uses the oldest evidence and marks absent and undated evidence stale", () => {
  assert.equal(MS_PER_DAY, 86_400_000);
  assert.equal(getPricingMetadata().staleness, "stale");
  const recent = evidence("local", 1);
  assert.equal(getPricingMetadata(recent, evidence("aws-live", null)).as_of, null);
  for (const [days, state] of [
    [13, "fresh"],
    [14, "aging"],
    [44, "aging"],
    [45, "stale"],
  ] as const) {
    const summary = getPricingMetadata(recent, evidence("aws-live", days));
    assert.equal(summary.source, "local+aws-live");
    assert.equal(summary.age_days, days);
    assert.equal(summary.staleness, state);
  }
});
