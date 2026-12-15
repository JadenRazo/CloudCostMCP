import type { CloudProvider, ParsedResource } from "../types/resources.js";
import type { CostEstimate, CostLineItem } from "../types/pricing.js";
import type { PricingEngine } from "../pricing/pricing-engine.js";
import { Unavailable } from "../pricing/policy.js";
import { makeCostEstimate, noteAssumption } from "./estimate-factory.js";

// Default egress volume (GB/month) for data transfer cost estimates when no
// explicit traffic figure is available in the resource attributes.
export const DEFAULT_EGRESS_GB = 100;

/**
 * Internet egress for one provider and region.
 *
 * An operator EGRESS_GB component row is a flat per-GB rate. Without one, an
 * allowed live lookup applies the provider's published tiers to the quantity.
 * An explicit zero quantity or a zero rate is a real zero, not a missing value.
 */
export async function calculateEgressCost(
  resource: ParsedResource,
  provider: CloudProvider,
  targetRegion: string,
  pricingEngine: PricingEngine,
): Promise<CostEstimate> {
  const notes: string[] = [];
  const breakdown: CostLineItem[] = [];

  const declared = resource.attributes.monthly_egress_gb as number | undefined;
  if (declared !== undefined && !(Number.isFinite(declared) && declared >= 0))
    throw new Unavailable("Invalid monthly_egress_gb. Use a number from zero.");
  const egressGb = declared ?? DEFAULT_EGRESS_GB;

  if (declared === undefined || resource.source_file === "synthetic") {
    notes.push(
      `Data transfer cost estimated at ${egressGb} GB/month egress; ` +
        `actual costs depend on traffic volume and destination`,
    );
  }

  const price = await pricingEngine
    .getProvider(provider)
    .getUsagePrice("EGRESS_GB", targetRegion, egressGb);
  const ratePerGb = price.price_per_unit;
  const totalMonthly = ratePerGb * egressGb;

  breakdown.push({
    description: `Internet egress (${egressGb} GB/month, estimated)`,
    unit: "GB",
    quantity: egressGb,
    unit_price: ratePerGb,
    monthly_cost: totalMonthly,
  });

  noteAssumption(notes, price);
  notes.push("Internet egress only. Internal transfers excluded.");

  return makeCostEstimate({
    resource,
    provider,
    region: targetRegion,
    monthlyCost: totalMonthly,
    breakdown,
    confidence: "low",
    notes,
    pricingSource: "local",
  });
}
