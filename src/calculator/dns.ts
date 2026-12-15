import { component } from "../pricing/policy.js";
import type { ParsedResource } from "../types/resources.js";
import { makeCostEstimate } from "./estimate-factory.js";
import type { CloudProvider } from "../types/resources.js";
import type { CostEstimate, CostLineItem } from "../types/pricing.js";

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------

// Default query volume when not specified in resource attributes
const DEFAULT_QUERIES_PER_MONTH = 1_000_000;

/**
 * Calculates the monthly cost for a DNS zone resource.
 *
 * Cost = zone_fee + (queries_per_month / 1_000_000) * per_million_query_price
 *
 * Each provider has a flat per-zone fee plus a per-million-query charge.
 * GCP Cloud DNS has a lower zone fee than AWS and Azure.
 */
export function calculateDnsCost(
  resource: ParsedResource,
  targetProvider: CloudProvider,
  targetRegion: string,
): CostEstimate {
  const notes: string[] = [];
  const breakdown: CostLineItem[] = [];

  const queriesPerMonth =
    (resource.attributes.queries_per_month as number | undefined) ?? DEFAULT_QUERIES_PER_MONTH;

  const hasExplicitQueries = resource.attributes.queries_per_month !== undefined;

  if (!hasExplicitQueries) {
    notes.push(
      `No queries_per_month specified; assuming ${DEFAULT_QUERIES_PER_MONTH.toLocaleString()} queries/month`,
    );
  }

  let zonePrice: number;
  let queryPrice: number;
  let serviceLabel: string;

  if (targetProvider === "aws") {
    zonePrice = component("AWS_ROUTE53_PER_ZONE");
    queryPrice = component("AWS_ROUTE53_PER_MILLION_QUERIES");
    serviceLabel = "Route 53";
  } else if (targetProvider === "azure") {
    zonePrice = component("AZURE_DNS_PER_ZONE");
    queryPrice = component("AZURE_DNS_PER_MILLION_QUERIES");
    serviceLabel = "Azure DNS";
  } else {
    // gcp
    zonePrice = component("GCP_CLOUD_DNS_PER_ZONE");
    queryPrice = component("GCP_CLOUD_DNS_PER_MILLION_QUERIES");
    serviceLabel = "Cloud DNS";
  }

  // Flat zone fee
  breakdown.push({
    description: `${serviceLabel} hosted zone`,
    unit: "zone/Mo",
    quantity: 1,
    unit_price: zonePrice,
    monthly_cost: zonePrice,
  });

  // Query charges
  const millionsOfQueries = queriesPerMonth / 1_000_000;
  const queryCost = queryPrice * millionsOfQueries;
  breakdown.push({
    description: `${serviceLabel} DNS queries (${queriesPerMonth.toLocaleString()} queries/month)`,
    unit: "million queries",
    quantity: millionsOfQueries,
    unit_price: queryPrice,
    monthly_cost: queryCost,
  });

  const totalMonthly = zonePrice + queryCost;

  return makeCostEstimate({
    resource,
    provider: targetProvider,
    region: targetRegion,
    monthlyCost: totalMonthly,
    breakdown,
    confidence: hasExplicitQueries ? "high" : "medium",
    notes,
    pricingSource: "local",
  });
}
