import { component, Unavailable } from "../pricing/policy.js";
import type { ParsedResource } from "../types/resources.js";
import { makeCostEstimate } from "./estimate-factory.js";
import type { CloudProvider } from "../types/resources.js";
import type { CostEstimate, CostLineItem } from "../types/pricing.js";

// ---------------------------------------------------------------------------
// Default usage assumptions
// ---------------------------------------------------------------------------

const DEFAULT_INSTANCE_COUNT = 1;
const DEFAULT_VOLUME_SIZE_GB = 10;

// ---------------------------------------------------------------------------

// Per-hour rates for common instance types.
// ---------------------------------------------------------------------------

const MONTHLY_HOURS = 730;

// ---------------------------------------------------------------------------
// Calculator
// ---------------------------------------------------------------------------

/**
 * Calculates the monthly cost for an OpenSearch/Elasticsearch domain.
 *
 * Cost = instance_count * hourly_rate * 730h + volume_size_gb * storage_rate
 *

 */
export function calculateSearchCost(
  resource: ParsedResource,
  targetProvider: CloudProvider,
  targetRegion: string,
): CostEstimate {
  const notes: string[] = [];
  const breakdown: CostLineItem[] = [];

  const instanceType = resource.attributes.instance_type;
  const instanceCount =
    (resource.attributes.instance_count as number | undefined) ?? DEFAULT_INSTANCE_COUNT;
  const volumeSizeGb =
    (resource.attributes.volume_size as number | undefined) ??
    resource.attributes.storage_size_gb ??
    DEFAULT_VOLUME_SIZE_GB;
  const engineVersion = resource.attributes.engine_version;

  let totalMonthly = 0;

  if (targetProvider === "aws") {
    // Instance types are not priced alike, so none is assumed.
    if (!instanceType)
      throw new Unavailable("Declare the OpenSearch instance type. None is assumed.");
    // Instance cost
    const hourlyRate = component("AWS_OPENSEARCH_HOURLY_RATES:" + instanceType);
    const instanceMonthlyCost = instanceCount * hourlyRate * MONTHLY_HOURS;
    breakdown.push({
      description: `OpenSearch ${instanceType} (${instanceCount} instance${
        instanceCount !== 1 ? "s" : ""
      } x ${MONTHLY_HOURS}h/month)`,
      unit: "Hrs",
      quantity: instanceCount * MONTHLY_HOURS,
      unit_price: hourlyRate,
      monthly_cost: instanceMonthlyCost,
    });
    totalMonthly += instanceMonthlyCost;

    // EBS storage cost
    if (volumeSizeGb > 0) {
      const storageType = (resource.attributes.volume_type as string | undefined) ?? "gp3";
      // Only gp2 and gp3 have rates here. Another type is not priced as gp3.
      if (storageType !== "gp2" && storageType !== "gp3")
        throw new Unavailable("This OpenSearch volume type is not priced. Only gp2 and gp3 are.");
      const storageRate =
        storageType === "gp2"
          ? component("AWS_OPENSEARCH_EBS_GP2_PER_GB")
          : component("AWS_OPENSEARCH_EBS_GP3_PER_GB");

      const storageCost = volumeSizeGb * instanceCount * storageRate;
      breakdown.push({
        description: `OpenSearch EBS ${storageType} storage (${volumeSizeGb} GB x ${instanceCount} instance${
          instanceCount !== 1 ? "s" : ""
        })`,
        unit: "GB-Mo",
        quantity: volumeSizeGb * instanceCount,
        unit_price: storageRate,
        monthly_cost: storageCost,
      });
      totalMonthly += storageCost;
    }

    if (engineVersion) {
      notes.push(`Engine version: ${engineVersion}`);
    }
  } else if (targetProvider === "azure") {
    // Azure Cognitive Search / Azure AI Search equivalent

    const azureTierMonthly = component("AZURE_SEARCH_MONTH"); // Standard S1 as default
    breakdown.push({
      description: "Azure AI Search Standard S1",
      unit: "Mo",
      quantity: 1,
      unit_price: azureTierMonthly,
      monthly_cost: azureTierMonthly,
    });
    totalMonthly = azureTierMonthly;
    notes.push(
      "Azure equivalent: Azure AI Search Standard S1 tier (approximate cross-provider mapping)",
    );
  } else {
    // GCP does not have a direct managed OpenSearch equivalent.
    // Estimate based on a comparable GKE-hosted Elasticsearch.
    const gcpEquivalentMonthly = component("GCP_SEARCH_MONTH");
    breakdown.push({
      description: "Estimated OpenSearch-equivalent on GCP",
      unit: "Mo",
      quantity: 1,
      unit_price: gcpEquivalentMonthly,
      monthly_cost: gcpEquivalentMonthly,
    });
    totalMonthly = gcpEquivalentMonthly;
    notes.push(
      "GCP has no direct managed OpenSearch service; estimate based on comparable compute cost",
    );
  }

  return makeCostEstimate({
    resource,
    provider: targetProvider,
    region: targetRegion,
    monthlyCost: totalMonthly,
    breakdown,
    confidence: targetProvider === "aws" ? "medium" : "low",
    notes,
    pricingSource: "local",
  });
}
