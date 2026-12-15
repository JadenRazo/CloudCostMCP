import { it } from "vitest";
import assert from "node:assert/strict";
import { MS_PER_DAY } from "../../../src/data/freshness.js";
import { getPricingMetadata } from "../../../src/data/loader.js";
import type { CostBreakdown } from "../../../src/types/pricing.js";

const ago = (days: number) => new Date(Date.now() - days * MS_PER_DAY).toISOString();
function evidence(source: string, days: number | null, retrievedDaysAgo = 0): CostBreakdown {
  const as_of = days === null ? null : ago(days);
  return {
    by_resource: [{ provenance: [{ source, as_of, retrieved_at: ago(retrievedDaysAgo) }] }],
  } as CostBreakdown;
}

it("uses the oldest evidence and marks absent and undated evidence stale", () => {
  assert.equal(MS_PER_DAY, 86_400_000);
  assert.equal(getPricingMetadata().staleness, "stale");
  assert.equal(getPricingMetadata().source, "unavailable");
  const recent = evidence("local", 1);
  const undated = getPricingMetadata(recent, evidence("aws-live", null));
  assert.equal(undated.as_of, null);
  assert.equal(undated.age_days, null);
  assert.equal(undated.staleness, "stale");
  for (const [days, state] of [
    [13, "fresh"],
    [14, "aging"],
    [44, "aging"],
    [45, "stale"],
  ] as const) {
    const old = evidence("local", days);
    const summary = getPricingMetadata(recent, old);
    assert.equal(summary.source, "local");
    assert.equal(summary.age_days, days);
    assert.equal(summary.staleness, state);
    assert.equal(summary.as_of, old.by_resource[0].provenance![0].as_of);
    assert.equal(summary.retrieved_at, undefined);
    // Mixed with a live lookup made now, operator rates still set the age.
    const mixed = getPricingMetadata(evidence("aws-live", 2), old);
    assert.equal(mixed.source, "aws-live+local");
    assert.equal(mixed.age_days, days);
    assert.equal(mixed.staleness, state);
  }
});

it("ages a live lookup from its retrieval and still reports when its price took effect", () => {
  // A provider's current price can have been in effect for years.
  const current = getPricingMetadata(evidence("azure-live", 400));
  assert.equal(current.source, "azure-live");
  assert.equal(current.age_days, 0);
  assert.equal(current.staleness, "fresh");
  assert.equal(Date.parse(current.as_of!) < Date.now() - 399 * MS_PER_DAY, true);
  assert.equal(Date.now() - Date.parse(current.retrieved_at!) < MS_PER_DAY, true);
  // A result replayed long after the lookup is as old as the lookup.
  for (const [days, state] of [
    [13, "fresh"],
    [14, "aging"],
    [45, "stale"],
  ] as const) {
    const replayed = getPricingMetadata(evidence("azure-live", 400, days));
    assert.equal(replayed.age_days, days);
    assert.equal(replayed.staleness, state);
  }
  // The oldest of several live lookups and the oldest effective date are the ones reported.
  const several = getPricingMetadata(evidence("aws-live", 10, 3), evidence("azure-live", 30, 20));
  assert.equal(several.age_days, 20);
  assert.equal(several.staleness, "aging");
  assert.equal(Math.round((Date.now() - Date.parse(several.as_of!)) / MS_PER_DAY), 30);
});
