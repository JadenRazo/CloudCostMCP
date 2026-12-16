import { component, Unavailable } from "../pricing/policy.js";
import type { ParsedResource } from "../types/resources.js";
import { makeCostEstimate } from "./estimate-factory.js";
import type { CloudProvider } from "../types/resources.js";
import type { CostEstimate, CostLineItem } from "../types/pricing.js";

const MONTHLY_HOURS = 730;

// ---------------------------------------------------------------------------
// Azure App Service Plan pricing
// ---------------------------------------------------------------------------

// Hourly price by sku_name (new provider) or tier+size (old provider)

/**
 * Calculates the monthly cost for an Azure App Service Plan.
 *
 * Supports both old (sku block with tier+size) and new (sku_name) provider syntax.
 */
export function calculateAppServicePlanCost(
  resource: ParsedResource,
  targetProvider: CloudProvider,
  targetRegion: string,
): CostEstimate {
  const notes: string[] = [];
  const breakdown: CostLineItem[] = [];

  // Resolve SKU — new provider uses sku_name; old uses sku_tier + sku_size
  const skuName = resource.attributes.sku ?? "";
  const skuTier = ((resource.attributes.sku_tier as string | undefined) ?? "").toLowerCase();
  const skuSize = ((resource.attributes.sku_size as string | undefined) ?? "").toLowerCase();

  // Normalize to a simple lookup key
  let lookupKey = skuName.toLowerCase().replace(/\s+/g, "");

  if (!lookupKey && skuSize) {
    lookupKey = skuSize;
  }

  // Each instance of the plan is billed. Undeclared is one.
  const instances: unknown = resource.attributes.capacity ?? 1;
  if (typeof instances !== "number" || !Number.isInteger(instances) || instances < 1)
    throw new Unavailable(
      "Cannot read the App Service plan instance count. Set a whole number of 1 or more.",
    );

  const hourlyPrice = component("APP_SERVICE_PRICES:" + (lookupKey || skuTier));
  let totalMonthly = 0;
  const pricingSource = "local" as const;

  totalMonthly = hourlyPrice * MONTHLY_HOURS * instances;

  if (totalMonthly === 0) {
    notes.push(`App Service Plan ${skuName || skuSize || skuTier} is on the free tier ($0/month)`);
  } else {
    breakdown.push({
      description: `App Service Plan ${skuName || skuSize || skuTier} x${instances} (${MONTHLY_HOURS}h/month)`,
      unit: "Hrs",
      quantity: MONTHLY_HOURS * instances,
      unit_price: hourlyPrice,
      monthly_cost: totalMonthly,
    });
  }

  notes.push(`Azure App Service Plan: SKU ${skuName || `${skuTier} ${skuSize}`}`);
  notes.push(`${instances} instance${instances === 1 ? "" : "s"} priced`);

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
// Azure Cosmos DB pricing
// ---------------------------------------------------------------------------

const DEFAULT_COSMOS_PROVISIONED_RU = 400;
const DEFAULT_COSMOS_SERVERLESS_RU_MILLION = 1;

/**
 * Calculates the monthly cost for an Azure Cosmos DB account.
 *
 */
export function calculateCosmosDbCost(
  resource: ParsedResource,
  targetProvider: CloudProvider,
  targetRegion: string,
): CostEstimate {
  const notes: string[] = [];
  const breakdown: CostLineItem[] = [];

  const offerType = (
    (resource.attributes.offer_type as string | undefined) ?? "Standard"
  ).toLowerCase();
  const capabilities = resource.attributes.capabilities as string[] | undefined;
  const isServerless = capabilities?.includes("EnableServerless") || offerType === "serverless";

  const throughput = resource.attributes.throughput as number | undefined;

  // Each region is billed, and more than one is not modeled.
  const regions: unknown = resource.attributes.geo_location_count;
  if (regions !== undefined && (typeof regions !== "number" || regions > 1))
    throw new Unavailable(
      "Cosmos DB in more than one region is not priced. Only one geo_location is.",
    );

  let totalMonthly = 0;
  const pricingSource = "local" as const;

  if (isServerless) {
    const ruMillions = DEFAULT_COSMOS_SERVERLESS_RU_MILLION;
    const ruCost = ruMillions * component("COSMOS_SERVERLESS_PER_MILLION_RU");
    totalMonthly = ruCost;

    breakdown.push({
      description: `Cosmos DB serverless (${ruMillions}M RU/month assumed)`,
      unit: "1M RU",
      quantity: ruMillions,
      unit_price: component("COSMOS_SERVERLESS_PER_MILLION_RU"),
      monthly_cost: ruCost,
    });

    notes.push(
      `Cosmos DB serverless — assuming ${DEFAULT_COSMOS_SERVERLESS_RU_MILLION}M RU/month; ` +
        "provide actual usage for accuracy",
    );
  } else {
    const ruS = throughput ?? DEFAULT_COSMOS_PROVISIONED_RU;

    const provisionedCost =
      (ruS / 100) * component("COSMOS_PROVISIONED_PER_100_RU_PER_HR") * MONTHLY_HOURS;
    totalMonthly = provisionedCost;

    breakdown.push({
      description: `Cosmos DB provisioned throughput (${ruS} RU/s)`,
      unit: "100 RU/s-Hr",
      quantity: (ruS / 100) * MONTHLY_HOURS,
      unit_price: component("COSMOS_PROVISIONED_PER_100_RU_PER_HR"),
      monthly_cost: provisionedCost,
    });

    if (!throughput) {
      notes.push(`Default throughput assumption: ${DEFAULT_COSMOS_PROVISIONED_RU} RU/s`);
    }

    notes.push(`Cosmos DB provisioned: ${ruS} RU/s`);
  }

  // Storage estimate
  const storageGb = resource.attributes.storage_size_gb ?? 1;
  const storageCost = storageGb * component("COSMOS_STORAGE_PER_GB");
  if (storageCost > 0) {
    breakdown.push({
      description: `Cosmos DB storage (${storageGb}GB)`,
      unit: "GB-Mo",
      quantity: storageGb,
      unit_price: component("COSMOS_STORAGE_PER_GB"),
      monthly_cost: storageCost,
    });
    totalMonthly += storageCost;
  }

  return makeCostEstimate({
    resource,
    provider: targetProvider,
    region: targetRegion,
    monthlyCost: totalMonthly,
    breakdown,
    confidence: "medium",
    notes,
    pricingSource: pricingSource,
  });
}

// ---------------------------------------------------------------------------
// Azure Function App pricing (Consumption plan)
// ---------------------------------------------------------------------------

const DEFAULT_AZURE_FUNC_EXECUTIONS = 1_000_000;
const DEFAULT_AZURE_FUNC_DURATION_MS = 200;
const DEFAULT_AZURE_FUNC_MEMORY_MB = 128;

/**
 * Calculates the monthly cost for an Azure Function App (Consumption plan).
 *
 */
export function calculateAzureFunctionCost(
  resource: ParsedResource,
  targetProvider: CloudProvider,
  targetRegion: string,
): CostEstimate {
  const notes: string[] = [];
  const breakdown: CostLineItem[] = [];

  const executions =
    (resource.attributes.monthly_executions as number | undefined) ?? DEFAULT_AZURE_FUNC_EXECUTIONS;
  const durationMs =
    (resource.attributes.avg_duration_ms as number | undefined) ?? DEFAULT_AZURE_FUNC_DURATION_MS;
  const memoryMb =
    (resource.attributes.memory_size as number | undefined) ?? DEFAULT_AZURE_FUNC_MEMORY_MB;

  const executionCost = (executions / 1_000_000) * component("AZURE_FUNC_PER_MILLION_EXECUTIONS");
  const gbSeconds = executions * (durationMs / 1000) * (memoryMb / 1024);
  const computeCost = gbSeconds * component("AZURE_FUNC_GB_SECOND_PRICE");

  const totalMonthly = executionCost + computeCost;

  breakdown.push({
    description: `Azure Function executions (${(executions / 1_000_000).toFixed(1)}M/month)`,
    unit: "1M executions",
    quantity: executions / 1_000_000,
    unit_price: component("AZURE_FUNC_PER_MILLION_EXECUTIONS"),
    monthly_cost: executionCost,
  });

  breakdown.push({
    description: `Azure Function compute (${gbSeconds.toFixed(0)} GB-seconds/month)`,
    unit: "GB-second",
    quantity: gbSeconds,
    unit_price: component("AZURE_FUNC_GB_SECOND_PRICE"),
    monthly_cost: computeCost,
  });

  if (!resource.attributes.monthly_executions) {
    notes.push(
      `Default assumption: ${DEFAULT_AZURE_FUNC_EXECUTIONS.toLocaleString()} executions/month, ` +
        `${DEFAULT_AZURE_FUNC_DURATION_MS}ms avg duration, ${DEFAULT_AZURE_FUNC_MEMORY_MB}MB memory`,
    );
  }

  notes.push("Azure Function App on Consumption plan (dedicated plan not priced separately)");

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
// Google Cloud Run pricing
// ---------------------------------------------------------------------------

const DEFAULT_CLOUD_RUN_REQUESTS = 1_000_000;
const DEFAULT_CLOUD_RUN_DURATION_MS = 200;
const DEFAULT_CLOUD_RUN_VCPUS = 1;
const DEFAULT_CLOUD_RUN_MEMORY_GIB = 0.5;

/**
 * Parses a Cloud Run resource limit string like "1000m" (milli-CPUs) or "512Mi" into
 * a floating-point vCPU/GiB number.
 */
function parseCpuLimit(raw: string | undefined): number {
  if (!raw) return DEFAULT_CLOUD_RUN_VCPUS;
  // Kubernetes millicpu: "500m" = 0.5 vCPU. Strip the suffix explicitly so
  // parseFloat never sees non-numeric characters; guards against bare "m" too.
  if (raw.endsWith("m")) {
    const n = parseFloat(raw.slice(0, -1));
    return isNaN(n) ? DEFAULT_CLOUD_RUN_VCPUS : n / 1000;
  }
  const n = parseFloat(raw);
  return isNaN(n) ? DEFAULT_CLOUD_RUN_VCPUS : n;
}

function parseMemoryLimitGiB(raw: string | undefined): number {
  if (!raw) return DEFAULT_CLOUD_RUN_MEMORY_GIB;
  // Strip binary/decimal suffixes explicitly before parsing so that
  // parseFloat never relies on silently ignoring trailing non-numeric chars.
  if (raw.endsWith("Gi")) {
    const n = parseFloat(raw.slice(0, -2));
    return isNaN(n) ? DEFAULT_CLOUD_RUN_MEMORY_GIB : n;
  }
  if (raw.endsWith("Mi")) {
    const n = parseFloat(raw.slice(0, -2));
    return isNaN(n) ? DEFAULT_CLOUD_RUN_MEMORY_GIB : n / 1024;
  }
  if (raw.endsWith("G")) {
    const n = parseFloat(raw.slice(0, -1));
    return isNaN(n) ? DEFAULT_CLOUD_RUN_MEMORY_GIB : n;
  }
  if (raw.endsWith("M")) {
    const n = parseFloat(raw.slice(0, -1));
    return isNaN(n) ? DEFAULT_CLOUD_RUN_MEMORY_GIB : n / 1024;
  }
  // No suffix means bytes.
  const n = parseFloat(raw);
  return isNaN(n) ? DEFAULT_CLOUD_RUN_MEMORY_GIB : n / 1024 ** 3;
}

/**
 * Calculates the monthly cost for a Google Cloud Run service.
 *
 */
export function calculateCloudRunCost(
  resource: ParsedResource,
  targetProvider: CloudProvider,
  targetRegion: string,
): CostEstimate {
  const notes: string[] = [];
  const breakdown: CostLineItem[] = [];

  const cpuRaw = resource.attributes.cpu as string | undefined;
  const memoryRaw = resource.attributes.memory as string | undefined;

  const vcpus = parseCpuLimit(cpuRaw);
  const memoryGib = parseMemoryLimitGiB(memoryRaw);

  const requestsPerMonth =
    (resource.attributes.monthly_requests as number | undefined) ?? DEFAULT_CLOUD_RUN_REQUESTS;
  const avgDurationMs =
    (resource.attributes.avg_duration_ms as number | undefined) ?? DEFAULT_CLOUD_RUN_DURATION_MS;

  const durationSeconds = avgDurationMs / 1000;
  const cpuSeconds = requestsPerMonth * durationSeconds * vcpus;
  const memGibSeconds = requestsPerMonth * durationSeconds * memoryGib;

  const cpuCost = cpuSeconds * component("CLOUD_RUN_VCPU_PER_SECOND");
  const memCost = memGibSeconds * component("CLOUD_RUN_MEMORY_GIB_PER_SECOND");
  const totalMonthly = cpuCost + memCost;

  breakdown.push({
    description: `Cloud Run vCPU time (${cpuSeconds.toFixed(0)} vCPU-seconds/month)`,
    unit: "vCPU-second",
    quantity: cpuSeconds,
    unit_price: component("CLOUD_RUN_VCPU_PER_SECOND"),
    monthly_cost: cpuCost,
  });

  breakdown.push({
    description: `Cloud Run memory time (${memGibSeconds.toFixed(0)} GiB-seconds/month)`,
    unit: "GiB-second",
    quantity: memGibSeconds,
    unit_price: component("CLOUD_RUN_MEMORY_GIB_PER_SECOND"),
    monthly_cost: memCost,
  });

  if (!resource.attributes.monthly_requests) {
    notes.push(
      `Default assumption: ${DEFAULT_CLOUD_RUN_REQUESTS.toLocaleString()} requests/month, ` +
        `${DEFAULT_CLOUD_RUN_DURATION_MS}ms avg duration`,
    );
  }

  notes.push(`Cloud Run: ${vcpus} vCPU, ${memoryGib.toFixed(2)}GiB memory`);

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
// Google BigQuery pricing
// ---------------------------------------------------------------------------

const DEFAULT_BIGQUERY_QUERY_TB = 1;
const DEFAULT_BIGQUERY_STORAGE_GB = 10;

/**
 * Calculates the monthly cost for a Google BigQuery dataset.
 *
 */
export function calculateBigQueryCost(
  resource: ParsedResource,
  targetProvider: CloudProvider,
  targetRegion: string,
): CostEstimate {
  const notes: string[] = [];
  const breakdown: CostLineItem[] = [];

  const queryTbPerMonth =
    (resource.attributes.monthly_query_tb as number | undefined) ?? DEFAULT_BIGQUERY_QUERY_TB;
  const storageGb = resource.attributes.storage_size_gb ?? DEFAULT_BIGQUERY_STORAGE_GB;

  const queryCost = queryTbPerMonth * component("BIGQUERY_QUERY_PER_TB");
  const storageCost = storageGb * component("BIGQUERY_STORAGE_PER_GB");
  const totalMonthly = queryCost + storageCost;

  breakdown.push({
    description: `BigQuery on-demand queries (${queryTbPerMonth}TB/month)`,
    unit: "TB queried",
    quantity: queryTbPerMonth,
    unit_price: component("BIGQUERY_QUERY_PER_TB"),
    monthly_cost: queryCost,
  });

  breakdown.push({
    description: `BigQuery storage (${storageGb}GB)`,
    unit: "GB-Mo",
    quantity: storageGb,
    unit_price: component("BIGQUERY_STORAGE_PER_GB"),
    monthly_cost: storageCost,
  });

  if (!resource.attributes.monthly_query_tb) {
    notes.push(
      `Default assumption: ${DEFAULT_BIGQUERY_QUERY_TB}TB queries/month — ` +
        "provide monthly_query_tb attribute for accuracy",
    );
  }

  if (typeof resource.attributes.location === "string" && resource.attributes.location) {
    notes.push(`BigQuery location: ${resource.attributes.location}`);
  }

  notes.push("BigQuery on-demand pricing; flat-rate/reservations not included");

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
// Google Cloud Functions pricing
// ---------------------------------------------------------------------------

const DEFAULT_GCF_INVOCATIONS = 1_000_000;
const DEFAULT_GCF_DURATION_MS = 200;
const DEFAULT_GCF_MEMORY_MB = 256;

/**
 * Calculates the monthly cost for a Google Cloud Function.
 *
 */
export function calculateGcpFunctionCost(
  resource: ParsedResource,
  targetProvider: CloudProvider,
  targetRegion: string,
): CostEstimate {
  const notes: string[] = [];
  const breakdown: CostLineItem[] = [];

  const invocations =
    (resource.attributes.monthly_invocations as number | undefined) ?? DEFAULT_GCF_INVOCATIONS;
  const durationMs =
    (resource.attributes.avg_duration_ms as number | undefined) ?? DEFAULT_GCF_DURATION_MS;
  const memoryMb = (resource.attributes.memory_size as number | undefined) ?? DEFAULT_GCF_MEMORY_MB;

  const invocationCost = (invocations / 1_000_000) * component("GCF_PER_MILLION_INVOCATIONS");
  const gbSeconds = invocations * (durationMs / 1000) * (memoryMb / 1024);
  const computeCost = gbSeconds * component("GCF_GB_SECOND_PRICE");
  const totalMonthly = invocationCost + computeCost;

  breakdown.push({
    description: `Cloud Functions invocations (${(invocations / 1_000_000).toFixed(1)}M/month)`,
    unit: "1M invocations",
    quantity: invocations / 1_000_000,
    unit_price: component("GCF_PER_MILLION_INVOCATIONS"),
    monthly_cost: invocationCost,
  });

  breakdown.push({
    description: `Cloud Functions compute (${gbSeconds.toFixed(0)} GB-seconds/month)`,
    unit: "GB-second",
    quantity: gbSeconds,
    unit_price: component("GCF_GB_SECOND_PRICE"),
    monthly_cost: computeCost,
  });

  if (!resource.attributes.monthly_invocations) {
    notes.push(
      `Default assumption: ${DEFAULT_GCF_INVOCATIONS.toLocaleString()} invocations/month, ` +
        `${DEFAULT_GCF_DURATION_MS}ms avg, ${DEFAULT_GCF_MEMORY_MB}MB memory`,
    );
  }

  if (typeof resource.attributes.runtime === "string" && resource.attributes.runtime) {
    notes.push(`Cloud Function runtime: ${resource.attributes.runtime}`);
  }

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
