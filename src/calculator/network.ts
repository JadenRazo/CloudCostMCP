import { Unavailable } from "../pricing/policy.js";
import type { ParsedResource } from "../types/resources.js";
import { makeCostEstimate, noteAssumption } from "./estimate-factory.js";
import type { CloudProvider } from "../types/resources.js";
import type { CostEstimate, CostLineItem } from "../types/pricing.js";
import type { PricingEngine } from "../pricing/pricing-engine.js";

// Assumed data processing volume (GB/month) for NAT gateway cost estimates
// when no explicit traffic figure is available in the resource attributes.
const DEFAULT_NAT_DATA_GB = 100;

/**
 * Calculates the monthly cost for a NAT gateway resource.
 *
 * Cost = hourly_price * monthly_hours + per_gb_price * data_gb
 *
 * The data processing component uses an estimate when the Terraform resource
 * does not specify a traffic volume.
 */
export async function calculateNatGatewayCost(
  resource: ParsedResource,
  targetProvider: CloudProvider,
  targetRegion: string,
  pricingEngine: PricingEngine,
  monthlyHours: number = 730,
): Promise<CostEstimate> {
  const notes: string[] = [];
  const breakdown: CostLineItem[] = [];

  const natPrice = await pricingEngine.getProvider(targetProvider).getNatGatewayPrice(targetRegion);

  let totalMonthly = 0;
  const natPricingSource = "local" as const;

  if (natPrice) {
    const hourlyCharge = natPrice.price_per_unit * monthlyHours;
    breakdown.push({
      description: `NAT Gateway hourly charge (${monthlyHours}h/month)`,
      unit: "Hrs",
      quantity: monthlyHours,
      unit_price: natPrice.price_per_unit,
      monthly_cost: hourlyCharge,
    });
    totalMonthly += hourlyCharge;
    noteAssumption(notes, natPrice);

    // Data processing component. An explicit zero volume is a real zero.
    const declaredGb = resource.attributes.data_processed_gb as number | undefined;
    if (declaredGb !== undefined && !(Number.isFinite(declaredGb) && declaredGb >= 0))
      throw new Unavailable("Invalid data_processed_gb. Use a number from zero.");
    const dataGb = declaredGb ?? DEFAULT_NAT_DATA_GB;
    const dataPrice = await pricingEngine
      .getProvider(targetProvider)
      .getUsagePrice("NAT_DATA_GB", targetRegion, dataGb);
    const perGbPrice = dataPrice.price_per_unit;
    noteAssumption(notes, dataPrice);
    if (declaredGb === undefined) {
      notes.push(
        `Data processing cost estimated at ${dataGb} GB/month; provide data_processed_gb attribute for accuracy`,
      );
    }

    const dataCharge = perGbPrice * dataGb;
    breakdown.push({
      description: `NAT Gateway data processing (${dataGb} GB/month)`,
      unit: "GB",
      quantity: dataGb,
      unit_price: perGbPrice,
      monthly_cost: dataCharge,
    });
    totalMonthly += dataCharge;
  } else {
    notes.push(`No pricing data found for ${resource.type} in ${targetRegion}`);
  }

  return makeCostEstimate({
    resource,
    provider: targetProvider,
    region: targetRegion,
    monthlyCost: totalMonthly,
    breakdown,
    confidence: natPrice ? "medium" : "low",
    notes,
    pricingSource: natPricingSource,
  });
}

/**
 * Calculates the monthly cost for a load balancer resource.
 *
 * Cost = hourly_price * monthly_hours (fixed component only; LCU/RCU-based
 * traffic charges are excluded as they require runtime traffic data).
 */
const IMPLIED_LB_TYPE: Record<string, string> = {
  aws_lb: "application",
  aws_alb: "application",
  azurerm_application_gateway: "application",
};

export async function calculateLoadBalancerCost(
  resource: ParsedResource,
  targetProvider: CloudProvider,
  targetRegion: string,
  pricingEngine: PricingEngine,
  monthlyHours: number = 730,
): Promise<CostEstimate> {
  const notes: string[] = [];
  const breakdown: CostLineItem[] = [];

  // aws_lb and aws_alb default to an application load balancer, and an
  // Application Gateway is one. Other load balancer resources declare no type
  // this tool reads, and are not priced as something they may not be.
  const declared: unknown = resource.attributes.load_balancer_type;
  if (declared !== undefined && declared !== null && (typeof declared !== "string" || !declared))
    throw new Unavailable("Cannot read the load balancer type.");
  const lbType = typeof declared === "string" ? declared : IMPLIED_LB_TYPE[resource.type];
  if (!lbType)
    throw new Unavailable(
      "This load balancer's type cannot be read. It is not priced as an application load balancer.",
    );

  const lbPrice = await pricingEngine
    .getProvider(targetProvider)
    .getLoadBalancerPrice(lbType, targetRegion);

  let totalMonthly = 0;
  const lbPricingSource = "local" as const;

  if (lbPrice) {
    totalMonthly = lbPrice.price_per_unit * monthlyHours;
    noteAssumption(notes, lbPrice);
    breakdown.push({
      description: `Load Balancer hourly charge (${monthlyHours}h/month)`,
      unit: "Hrs",
      quantity: monthlyHours,
      unit_price: lbPrice.price_per_unit,
      monthly_cost: totalMonthly,
    });
    notes.push(
      "Traffic-based charges (LCU/data processing) are excluded; this is the fixed hourly component only",
    );
  } else {
    notes.push(`No pricing data found for ${resource.type} in ${targetRegion}`);
  }

  return makeCostEstimate({
    resource,
    provider: targetProvider,
    region: targetRegion,
    monthlyCost: totalMonthly,
    breakdown,
    confidence: lbPrice ? "medium" : "low",
    notes,
    pricingSource: lbPricingSource,
  });
}
