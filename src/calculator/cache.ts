import { component, Unavailable } from "../pricing/policy.js";
import type { ParsedResource } from "../types/resources.js";
import { makeCostEstimate } from "./estimate-factory.js";
import type { CloudProvider } from "../types/resources.js";
import type { CostEstimate, CostLineItem } from "../types/pricing.js";

const MONTHLY_HOURS = 730;

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------

/**
 * Calculates the monthly cost for an AWS ElastiCache cluster or replication group.
 *
 * Cost = node_hourly_price * monthly_hours * num_cache_nodes
 */
export function calculateElastiCacheCost(
  resource: ParsedResource,
  targetProvider: CloudProvider,
  targetRegion: string,
): CostEstimate {
  const notes: string[] = [];
  const breakdown: CostLineItem[] = [];

  // A node that joins a replication group takes its type from the group, which
  // this tool cannot see. The type is declared or the node is left unpriced.
  const nodeType = resource.attributes.instance_type;
  if (!nodeType) throw new Unavailable("Declare the cache node type. None is assumed.");
  const numNodes = resource.attributes.node_count ?? 1;
  const engine = resource.attributes.engine ?? "redis";

  const basePrice = component("ELASTICACHE_NODE_PRICES:" + nodeType.toLowerCase());
  let totalMonthly = 0;
  const pricingSource = "local" as const;

  const nodeCost = basePrice * MONTHLY_HOURS;
  const clusterCost = nodeCost * numNodes;
  totalMonthly = clusterCost;

  breakdown.push({
    description: `ElastiCache ${engine} ${nodeType} x${numNodes} (${MONTHLY_HOURS}h/month)`,
    unit: "Hrs",
    quantity: numNodes * MONTHLY_HOURS,
    unit_price: basePrice,
    monthly_cost: clusterCost,
  });

  notes.push(`ElastiCache ${engine} cluster: ${numNodes} x ${nodeType}`);

  return makeCostEstimate({
    resource,
    provider: targetProvider,
    region: targetRegion,
    monthlyCost: totalMonthly,
    breakdown,
    confidence: basePrice !== undefined ? "medium" : "low",
    notes,
    pricingSource: pricingSource,
  });
}

// ---------------------------------------------------------------------------
// Azure Redis Cache pricing
// ---------------------------------------------------------------------------

// Format: "sku:capacity" -> hourly price

/**
 * Calculates the monthly cost for an Azure Redis Cache instance.
 *
 * Pricing depends on SKU (Basic/Standard/Premium) and capacity (C0..C6 / P1..P5).
 */
export function calculateAzureRedisCacheCost(
  resource: ParsedResource,
  targetProvider: CloudProvider,
  targetRegion: string,
): CostEstimate {
  const notes: string[] = [];
  const breakdown: CostLineItem[] = [];

  const sku = (resource.attributes.sku ?? "Standard").toLowerCase();
  const family = ((resource.attributes.family as string | undefined) ?? "C").toLowerCase();
  const capacity = (resource.attributes.capacity as number | undefined) ?? 1;

  // Build lookup key: "standard:c1"
  const capacityStr = `${family}${capacity}`;
  const lookupKey = `${sku}:${capacityStr}`;

  const hourlyPrice = component("AZURE_REDIS_PRICES:" + lookupKey);
  let totalMonthly = 0;
  const pricingSource = "local" as const;

  totalMonthly = hourlyPrice * MONTHLY_HOURS;

  breakdown.push({
    description: `Azure Redis Cache ${sku} ${capacityStr.toUpperCase()} (${MONTHLY_HOURS}h/month)`,
    unit: "Hrs",
    quantity: MONTHLY_HOURS,
    unit_price: hourlyPrice,
    monthly_cost: totalMonthly,
  });

  notes.push(`Azure Redis Cache: ${sku} tier, ${capacityStr.toUpperCase()} capacity`);

  return makeCostEstimate({
    resource,
    provider: targetProvider,
    region: targetRegion,
    monthlyCost: totalMonthly,
    breakdown,
    confidence: hourlyPrice !== undefined ? "medium" : "low",
    notes,
    pricingSource: pricingSource,
  });
}

// ---------------------------------------------------------------------------
// GCP Memorystore (Redis) pricing
// ---------------------------------------------------------------------------

// Price per GB per hour

/**
 * Calculates the monthly cost for a GCP Memorystore Redis instance.
 *
 */
export function calculateGcpRedisCost(
  resource: ParsedResource,
  targetProvider: CloudProvider,
  targetRegion: string,
): CostEstimate {
  const notes: string[] = [];
  const breakdown: CostLineItem[] = [];

  const tier = (resource.attributes.tier ?? "BASIC").toLowerCase();
  const memorySizeGb = (resource.attributes.memory_size as number | undefined) ?? 1;

  // A declared tier is BASIC or STANDARD_HA. Other text is not priced as basic.
  if (tier !== "basic" && tier !== "standard_ha")
    throw new Unavailable("Cannot read the Memorystore tier. Set BASIC or STANDARD_HA.");
  const normalizedTier = tier;
  const pricePerGbHour = component("GCP_REDIS_PRICES:" + normalizedTier);

  const totalMonthly = pricePerGbHour * memorySizeGb * MONTHLY_HOURS;

  breakdown.push({
    description: `GCP Redis ${normalizedTier.toUpperCase()} (${memorySizeGb}GB, ${MONTHLY_HOURS}h/month)`,
    unit: "GB-Hr",
    quantity: memorySizeGb * MONTHLY_HOURS,
    unit_price: pricePerGbHour,
    monthly_cost: totalMonthly,
  });

  notes.push(
    `GCP Memorystore Redis: ${normalizedTier} tier, ${memorySizeGb}GB — $${pricePerGbHour}/GB/hr`,
  );

  return makeCostEstimate({
    resource,
    provider: targetProvider,
    region: targetRegion,
    monthlyCost: totalMonthly,
    breakdown,
    confidence: "medium",
    notes,
    pricingSource: "local",
  });
}

// ---------------------------------------------------------------------------
// AWS CloudFront pricing
// ---------------------------------------------------------------------------

const DEFAULT_CLOUDFRONT_TRANSFER_GB = 100;

/**
 * Calculates the monthly cost for an AWS CloudFront distribution.
 *
 * Assumes 100GB/month transfer if unspecified.
 */
export function calculateCloudFrontCost(
  resource: ParsedResource,
  targetProvider: CloudProvider,
  targetRegion: string,
): CostEstimate {
  const notes: string[] = [];
  const breakdown: CostLineItem[] = [];

  const transferGb =
    (resource.attributes.monthly_transfer_gb as number | undefined) ??
    DEFAULT_CLOUDFRONT_TRANSFER_GB;
  const priceClass = (resource.attributes.price_class as string | undefined) ?? "PriceClass_All";

  // First 10TB tier
  const firstTierGb = Math.min(transferGb, 10 * 1024);
  const firstTierCost = firstTierGb * component("CLOUDFRONT_DATA_FIRST_10TB_PER_GB");

  // Next 40TB tier (lower rate)
  const secondTierGb = Math.max(0, transferGb - 10 * 1024);
  const secondTierCost = secondTierGb === 0 ? 0 : secondTierGb * component("CLOUDFRONT_NEXT_GB");

  const totalMonthly = firstTierCost + secondTierCost;

  if (firstTierGb > 0) {
    breakdown.push({
      description: `CloudFront data transfer first 10TB (${firstTierGb.toFixed(0)}GB/month)`,
      unit: "GB",
      quantity: firstTierGb,
      unit_price: component("CLOUDFRONT_DATA_FIRST_10TB_PER_GB"),
      monthly_cost: firstTierCost,
    });
  }

  if (secondTierGb > 0) {
    breakdown.push({
      description: `CloudFront data transfer 10-50TB (${secondTierGb.toFixed(0)}GB/month)`,
      unit: "GB",
      quantity: secondTierGb,
      unit_price: component("CLOUDFRONT_NEXT_GB"),
      monthly_cost: secondTierCost,
    });
  }

  if (!resource.attributes.monthly_transfer_gb) {
    notes.push(
      `Default data transfer assumption: ${DEFAULT_CLOUDFRONT_TRANSFER_GB}GB/month — ` +
        "provide monthly_transfer_gb attribute for accuracy",
    );
  }

  notes.push(
    `CloudFront ${priceClass} — HTTPS request charges excluded (runtime traffic data required)`,
  );

  return makeCostEstimate({
    resource,
    provider: targetProvider,
    region: targetRegion,
    monthlyCost: totalMonthly,
    breakdown,
    confidence: "medium",
    notes,
    pricingSource: "local",
  });
}
