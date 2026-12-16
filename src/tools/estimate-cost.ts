import { z } from "zod";
import type { CloudCostConfig } from "../types/config.js";
import type { PricingEngine } from "../pricing/pricing-engine.js";
import { parseTerraform } from "../parsers/index.js";
import { forRegion } from "../parsers/region.js";
import { mapRegion } from "../mapping/region-mapper.js";
import { CostEngine } from "../calculator/cost-engine.js";
import { convertBreakdownCurrency } from "../currency.js";
import { getPricingMetadata } from "../data/loader.js";
import { shortStringSchema } from "../schemas/bounded.js";
import { iacFilesSchema, tfvarsField, providerEnum, currencyField } from "../schemas/fragments.js";

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

export const estimateCostSchema = z.object({
  files: iacFilesSchema,
  tfvars: tfvarsField,
  provider: providerEnum.describe("Target cloud provider to estimate costs for"),
  region: shortStringSchema
    .optional()
    .describe(
      "Target region for pricing lookup. Defaults to the source region mapped to the target provider.",
    ),
  currency: currencyField,
});

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

/**
 * Parse the supplied Terraform files, map resources to the target provider,
 * and return a full CostBreakdown for that provider.
 */
export async function estimateCost(
  params: z.infer<typeof estimateCostSchema>,
  pricingEngine: PricingEngine,
  config: CloudCostConfig,
): Promise<object> {
  const inventory = forRegion(await parseTerraform(params.files, params.tfvars), params.region);

  const targetProvider = params.provider;

  // Resolve the target region: use the explicit override if supplied,
  // otherwise map the source region to the nearest equivalent on the target
  // provider.
  const targetRegion =
    params.region ?? mapRegion(inventory.region, inventory.provider, targetProvider);

  const costEngine = new CostEngine(pricingEngine, config);
  const breakdown = await costEngine.calculateBreakdown(
    inventory.resources,
    targetProvider,
    targetRegion,
    inventory.parse_warnings,
  );

  // Surface parse warnings alongside the cost breakdown so callers have a
  // complete picture of data quality for this estimate.
  const parseWarnings = inventory.parse_warnings ?? [];
  const allWarnings = [...new Set([...parseWarnings, ...(breakdown.warnings ?? [])])];

  const currency = params.currency ?? "USD";
  const converted = currency !== "USD" ? convertBreakdownCurrency(breakdown, currency) : breakdown;

  // Strip per-resource fields that are redundant at the breakdown level or
  // trivially derivable (provider, region, currency match top-level values;
  // yearly_cost === monthly_cost * 12). Also omit empty notes and breakdown
  // arrays to keep payload size minimal.
  const byResource = converted.by_resource.map((r) => {
    const {
      provider: _p,
      region: _r,
      currency: _c,
      yearly_cost: _y,
      ...rest
    } = r as typeof r & {
      provider: unknown;
      region: unknown;
      currency: unknown;
      yearly_cost: unknown;
    };
    const trimmed: Record<string, unknown> = { ...rest };
    if (Array.isArray(trimmed.notes) && (trimmed.notes as unknown[]).length === 0) {
      delete trimmed.notes;
    }
    if (Array.isArray(trimmed.breakdown) && (trimmed.breakdown as unknown[]).length === 0) {
      delete trimmed.breakdown;
    }
    return trimmed;
  });

  // Omit generated_at and the separate parse_warnings field; warnings is the
  // deduplicated union already.

  const { generated_at: _ga, ...convertedRest } = converted as typeof converted & {
    generated_at: unknown;
  };

  return {
    ...convertedRest,
    ...(breakdown.coverage?.complete === false
      ? {
          known_monthly: converted.total_monthly,
          known_yearly: converted.total_yearly,
          total_monthly: null,
          total_yearly: null,
        }
      : {}),
    by_resource: byResource,
    warnings: allWarnings,
    pricing_metadata: getPricingMetadata(breakdown),
  };
}
