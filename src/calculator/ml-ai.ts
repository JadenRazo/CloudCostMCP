import { Unavailable } from "../pricing/policy.js";
import { component } from "../pricing/policy.js";
import type { ParsedResource } from "../types/resources.js";
import { makeCostEstimate } from "./estimate-factory.js";
import type { CloudProvider } from "../types/resources.js";
import type { CostEstimate, CostLineItem } from "../types/pricing.js";

const MONTHLY_HOURS = 730;

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Calculator
// ---------------------------------------------------------------------------

/**
 * Calculates the monthly cost for an ML/AI inference endpoint.
 *
 * AWS SageMaker: pricing by ml.* instance type
 * GCP Vertex AI: pricing by machine type
 *
 * ML/AI pricing is highly variable — confidence is always "low" for fallback
 * estimates since actual costs depend on auto-scaling, spot/preemptible usage,
 * and real-time inference patterns.
 */
export function calculateMlAiCost(
  resource: ParsedResource,
  targetProvider: CloudProvider,
  targetRegion: string,
): CostEstimate {
  const notes: string[] = [];
  const breakdown: CostLineItem[] = [];

  let totalMonthly = 0;

  if (targetProvider === "aws") {
    // Instance types are not priced alike, so none is assumed.
    const instanceType = resource.attributes.instance_type;
    if (!instanceType)
      throw new Unavailable("Declare the SageMaker instance type. None is assumed.");
    const instanceCount = (resource.attributes.instance_count as number | undefined) ?? 1;

    const hourlyPrice = component("SAGEMAKER_INSTANCE_PRICES:" + instanceType.toLowerCase());

    const perInstanceMonthly = hourlyPrice * MONTHLY_HOURS;
    totalMonthly = perInstanceMonthly * instanceCount;

    breakdown.push({
      description: `SageMaker endpoint ${instanceType} x${instanceCount} (${MONTHLY_HOURS}h/month)`,
      unit: "Hrs",
      quantity: instanceCount * MONTHLY_HOURS,
      unit_price: hourlyPrice,
      monthly_cost: totalMonthly,
    });

    notes.push(`SageMaker endpoint: ${instanceCount} x ${instanceType}`);

    notes.push(
      "ML/AI endpoint pricing is highly variable — actual costs depend on auto-scaling and traffic patterns",
    );
  } else if (targetProvider === "gcp") {
    // Machine types are not priced alike, so none is assumed.
    const machineType = resource.attributes.machine_type;
    if (!machineType) throw new Unavailable("Declare the Vertex AI machine type. None is assumed.");
    const instanceCount = (resource.attributes.instance_count as number | undefined) ?? 1;

    const hourlyPrice = component("VERTEX_AI_MACHINE_PRICES:" + machineType.toLowerCase());

    const perInstanceMonthly = hourlyPrice * MONTHLY_HOURS;
    totalMonthly = perInstanceMonthly * instanceCount;

    breakdown.push({
      description: `Vertex AI endpoint ${machineType} x${instanceCount} (${MONTHLY_HOURS}h/month)`,
      unit: "Hrs",
      quantity: instanceCount * MONTHLY_HOURS,
      unit_price: hourlyPrice,
      monthly_cost: totalMonthly,
    });

    notes.push(`Vertex AI endpoint: ${instanceCount} x ${machineType}`);

    notes.push(
      "ML/AI endpoint pricing is highly variable — actual costs depend on auto-scaling and traffic patterns",
    );
  } else {
    throw new Unavailable("Unsupported Azure ML resource. Review manually.");
  }

  return makeCostEstimate({
    resource,
    provider: targetProvider,
    region: targetRegion,
    monthlyCost: totalMonthly,
    breakdown,
    confidence: "low",
    notes,
    pricingSource: "local",
  });
}
