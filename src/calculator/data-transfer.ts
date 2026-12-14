import type { CloudProvider, ParsedResource } from "../types/resources.js";
import type { CostEstimate, CostLineItem } from "../types/pricing.js";
import { component } from "../pricing/policy.js";
import { makeCostEstimate } from "./estimate-factory.js";

// Default egress volume (GB/month) for data transfer cost estimates when no
// explicit traffic figure is available in the resource attributes.
export const DEFAULT_EGRESS_GB = 100;

export function calculateEgressCost(
  resource: ParsedResource,
  provider: CloudProvider,
  targetRegion: string,
): CostEstimate {
  const notes: string[] = [];
  const breakdown: CostLineItem[] = [];

  const egressGb =
    (resource.attributes.monthly_egress_gb as number | undefined) ?? DEFAULT_EGRESS_GB;

  if (
    !resource.attributes.monthly_egress_gb ||
    (resource.attributes.monthly_egress_gb as number) <= 0
  ) {
    notes.push(
      `Data transfer cost estimated at ${egressGb} GB/month egress; ` +
        `actual costs depend on traffic volume and destination`,
    );
  }

  const ratePerGb = component("EGRESS_GB");
  const totalMonthly = ratePerGb * egressGb;

  breakdown.push({
    description: `Internet egress (${egressGb} GB/month, estimated)`,
    unit: "GB",
    quantity: egressGb,
    unit_price: ratePerGb,
    monthly_cost: totalMonthly,
  });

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

// ---------------------------------------------------------------------------
// Backwards-compatible per-provider wrappers.
// ---------------------------------------------------------------------------

/** Calculates estimated monthly data transfer (egress) cost for AWS resources. */
export function calculateAwsDataTransferCost(
  resource: ParsedResource,
  targetRegion: string,
): CostEstimate {
  return calculateEgressCost(resource, "aws", targetRegion);
}

/** Calculates estimated monthly data transfer (egress) cost for Azure resources. */
export function calculateAzureDataTransferCost(
  resource: ParsedResource,
  targetRegion: string,
): CostEstimate {
  return calculateEgressCost(resource, "azure", targetRegion);
}

/** Calculates estimated monthly data transfer (egress) cost for GCP resources. */
export function calculateGcpDataTransferCost(
  resource: ParsedResource,
  targetRegion: string,
): CostEstimate {
  return calculateEgressCost(resource, "gcp", targetRegion);
}
