import { z } from "zod";
import type { CloudProvider } from "../types/resources.js";
import type { CloudCostConfig } from "../types/config.js";
import type { CostEstimate } from "../types/pricing.js";
import type { PricingEngine } from "../pricing/pricing-engine.js";
import { parseTerraform } from "../parsers/index.js";
import { mapRegion } from "../mapping/region-mapper.js";
import { CostEngine } from "../calculator/cost-engine.js";
import { generateOptimizations } from "../calculator/optimizer.js";
import { requireComplete } from "../pricing/policy.js";
import { getPricingMetadata } from "../data/loader.js";
import { iacFilesSchema, tfvarsField, providerEnum } from "../schemas/fragments.js";

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

export const optimizeCostSchema = z.object({
  files: iacFilesSchema,
  tfvars: tfvarsField,
  providers: z
    .array(providerEnum)
    .default(["aws", "azure", "gcp"])
    .describe("Providers to calculate costs against for cross-provider recommendations"),
});

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

/**
 * Parse the supplied Terraform files, calculate costs across all requested
 * providers, and return optimisation recommendations together with reserved
 * pricing comparisons.
 */
export async function optimizeCost(
  params: z.infer<typeof optimizeCostSchema>,
  pricingEngine: PricingEngine,
  config: CloudCostConfig,
): Promise<object> {
  const inventory = await parseTerraform(params.files, params.tfvars);
  const sourceProvider = inventory.provider;
  const costEngine = new CostEngine(pricingEngine, config);

  // Collect all cost estimates across every requested provider so the
  // optimizer can issue switch_provider recommendations when appropriate.
  const coverage = [];
  const allEstimates: CostEstimate[] = [];

  for (const provider of params.providers as CloudProvider[]) {
    const targetRegion = mapRegion(inventory.region, sourceProvider, provider);
    const breakdown = await costEngine.calculateBreakdown(
      inventory.resources,
      provider,
      targetRegion,
    );
    requireComplete(breakdown, inventory.parse_warnings);
    coverage.push({
      provider,
      ...breakdown.coverage,
      pricing_metadata: getPricingMetadata(breakdown),
    });
    allEstimates.push(...breakdown.by_resource);
  }

  const recommendations = generateOptimizations(allEstimates, inventory.resources);

  const totalPotentialSavings = recommendations.reduce((sum, r) => sum + r.monthly_savings, 0);

  return {
    recommendations,
    coverage,
    reserved_pricing: [],
    warnings: ["No approved reservation discount table. Savings are illustrative."],
    total_potential_savings: Math.round(totalPotentialSavings * 100) / 100,
  };
}
