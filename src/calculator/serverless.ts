import { component, Unavailable } from "../pricing/policy.js";
import type { ParsedResource } from "../types/resources.js";
import { makeCostEstimate } from "./estimate-factory.js";
import type { CloudProvider } from "../types/resources.js";
import type { CostEstimate, CostLineItem } from "../types/pricing.js";

// ---------------------------------------------------------------------------
// Default usage assumptions when Terraform attributes are not specified.
// ---------------------------------------------------------------------------

const DEFAULT_LAMBDA_INVOCATIONS_MONTHLY = 1_000_000;
const DEFAULT_LAMBDA_DURATION_MS = 200;
const DEFAULT_LAMBDA_MEMORY_MB = 128;

const DEFAULT_SQS_MESSAGES_MONTHLY = 1_000_000;

const DEFAULT_DYNAMO_READS_MONTHLY = 1_000_000;
const DEFAULT_DYNAMO_WRITES_MONTHLY = 1_000_000;
const DEFAULT_DYNAMO_STORAGE_GB = 1;

// ---------------------------------------------------------------------------
// AWS Lambda pricing (us-east-1 on-demand, April 2026)
// ---------------------------------------------------------------------------

// GB-second pricing varies by architecture

/**
 * Calculates the monthly cost for an AWS Lambda function.
 *
 *
 * GB-seconds = invocations * duration_seconds * memory_gb
 */
export function calculateLambdaCost(
  resource: ParsedResource,
  targetProvider: CloudProvider,
  targetRegion: string,
): CostEstimate {
  const notes: string[] = [];
  const breakdown: CostLineItem[] = [];

  const memoryMb =
    (resource.attributes.memory_size as number | undefined) ?? DEFAULT_LAMBDA_MEMORY_MB;
  const timeoutSec = (resource.attributes.timeout as number | undefined) ?? 3;
  // Architectures written but unreadable, such as an unresolved variable, are
  // not priced as x86_64.
  const architectures: unknown = resource.attributes.architectures;
  if (
    architectures !== undefined &&
    !(Array.isArray(architectures) && architectures.every((name) => typeof name === "string"))
  )
    throw new Unavailable("Cannot read the Lambda architectures. Set a literal list.");
  const architecture = (resource.attributes.architecture as string | undefined) ?? "x86_64";

  const invocationsPerMonth =
    (resource.attributes.monthly_invocations as number | undefined) ??
    DEFAULT_LAMBDA_INVOCATIONS_MONTHLY;

  const avgDurationMs =
    (resource.attributes.avg_duration_ms as number | undefined) ?? DEFAULT_LAMBDA_DURATION_MS;

  const memoryGb = memoryMb / 1024;
  const durationSeconds = avgDurationMs / 1000;

  notes.push(
    `Estimated ${invocationsPerMonth.toLocaleString()} invocations/month, ` +
      `${avgDurationMs}ms avg duration, ${memoryMb}MB memory (${architecture})`,
  );

  // Request charges
  const requestCost =
    (invocationsPerMonth / 1_000_000) * component("LAMBDA_REQUEST_PRICE_PER_MILLION");
  breakdown.push({
    description: `Lambda requests (${(invocationsPerMonth / 1_000_000).toFixed(1)}M/month)`,
    unit: "1M requests",
    quantity: invocationsPerMonth / 1_000_000,
    unit_price: component("LAMBDA_REQUEST_PRICE_PER_MILLION"),
    monthly_cost: requestCost,
  });

  // Compute charges (GB-seconds)
  const gbSecondsPerMonth = invocationsPerMonth * durationSeconds * memoryGb;
  const gbSecondPrice = component("LAMBDA_GB_SECOND_PRICE:" + architecture);
  const computeCost = gbSecondsPerMonth * gbSecondPrice;

  breakdown.push({
    description: `Lambda compute (${gbSecondsPerMonth.toFixed(0)} GB-seconds/month)`,
    unit: "GB-second",
    quantity: gbSecondsPerMonth,
    unit_price: gbSecondPrice,
    monthly_cost: computeCost,
  });

  if (!resource.attributes.monthly_invocations) {
    notes.push(
      `Default invocation assumption: ${DEFAULT_LAMBDA_INVOCATIONS_MONTHLY.toLocaleString()}/month — ` +
        "provide monthly_invocations attribute for accuracy",
    );
  }

  const totalMonthly = requestCost + computeCost;
  void timeoutSec; // captured for reference; not directly used in pricing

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
// AWS DynamoDB pricing
// ---------------------------------------------------------------------------

const MONTHLY_HOURS = 730;

/**
 * Calculates the monthly cost for an AWS DynamoDB table.
 *
 */
export function calculateDynamoDbCost(
  resource: ParsedResource,
  targetProvider: CloudProvider,
  targetRegion: string,
): CostEstimate {
  const notes: string[] = [];
  const breakdown: CostLineItem[] = [];

  // Undeclared is PROVISIONED, the provider default.
  const billingMode = (
    (resource.attributes.billing_mode as string | undefined) ?? "PROVISIONED"
  ).toUpperCase();
  if (billingMode !== "PROVISIONED" && billingMode !== "PAY_PER_REQUEST")
    throw new Unavailable(
      "Cannot read the DynamoDB billing mode. Set PROVISIONED or PAY_PER_REQUEST.",
    );
  // Each replica region is billed, and that is not modeled.
  const replicas: unknown = resource.attributes.replica_count;
  if (replicas !== undefined && replicas !== 0)
    throw new Unavailable(
      "DynamoDB global tables are not priced. Only tables without a replica are.",
    );
  const tableClass: unknown = resource.attributes.table_class;
  if (
    tableClass !== undefined &&
    (typeof tableClass !== "string" || tableClass.toUpperCase() !== "STANDARD")
  )
    throw new Unavailable("This DynamoDB table class is not priced. Only STANDARD is.");

  const readCapacity: unknown = resource.attributes.read_capacity;
  const writeCapacity: unknown = resource.attributes.write_capacity;
  const storageGb = resource.attributes.storage_size_gb ?? DEFAULT_DYNAMO_STORAGE_GB;

  let totalMonthly = 0;

  if (billingMode === "PAY_PER_REQUEST") {
    const readsMonthly =
      (resource.attributes.monthly_reads as number | undefined) ?? DEFAULT_DYNAMO_READS_MONTHLY;
    const writesMonthly =
      (resource.attributes.monthly_writes as number | undefined) ?? DEFAULT_DYNAMO_WRITES_MONTHLY;

    const writeCost = (writesMonthly / 1_000_000) * component("DYNAMO_ON_DEMAND_WRITE_PER_MILLION");
    const readCost = (readsMonthly / 1_000_000) * component("DYNAMO_ON_DEMAND_READ_PER_MILLION");

    breakdown.push({
      description: `DynamoDB on-demand writes (${(writesMonthly / 1_000_000).toFixed(
        1,
      )}M WCU/month)`,
      unit: "1M WCU",
      quantity: writesMonthly / 1_000_000,
      unit_price: component("DYNAMO_ON_DEMAND_WRITE_PER_MILLION"),
      monthly_cost: writeCost,
    });

    breakdown.push({
      description: `DynamoDB on-demand reads (${(readsMonthly / 1_000_000).toFixed(1)}M RCU/month)`,
      unit: "1M RCU",
      quantity: readsMonthly / 1_000_000,
      unit_price: component("DYNAMO_ON_DEMAND_READ_PER_MILLION"),
      monthly_cost: readCost,
    });

    totalMonthly += writeCost + readCost;

    if (!resource.attributes.monthly_reads && !resource.attributes.monthly_writes) {
      notes.push(
        `Default usage assumption: ${DEFAULT_DYNAMO_READS_MONTHLY.toLocaleString()} reads and ` +
          `${DEFAULT_DYNAMO_WRITES_MONTHLY.toLocaleString()} writes/month (on-demand)`,
      );
    }
  } else {
    // PROVISIONED. Capacity is billed whether used or not, so none is assumed.
    if (typeof readCapacity !== "number" || typeof writeCapacity !== "number")
      throw new Unavailable(
        "Declare the read and write capacity of a PROVISIONED table. None is assumed.",
      );
    // Each index has its own provisioned capacity, and that is not modeled.
    const indexes: unknown = resource.attributes.global_secondary_index_count;
    if (indexes !== undefined && indexes !== 0)
      throw new Unavailable("Global secondary indexes on a PROVISIONED table are not priced.");
    const wcuCost = writeCapacity * component("DYNAMO_PROVISIONED_WCU_PER_HR") * MONTHLY_HOURS;
    const rcuCost = readCapacity * component("DYNAMO_PROVISIONED_RCU_PER_HR") * MONTHLY_HOURS;

    breakdown.push({
      description: `DynamoDB provisioned write capacity (${writeCapacity} WCU)`,
      unit: "WCU-Hr",
      quantity: writeCapacity * MONTHLY_HOURS,
      unit_price: component("DYNAMO_PROVISIONED_WCU_PER_HR"),
      monthly_cost: wcuCost,
    });

    breakdown.push({
      description: `DynamoDB provisioned read capacity (${readCapacity} RCU)`,
      unit: "RCU-Hr",
      quantity: readCapacity * MONTHLY_HOURS,
      unit_price: component("DYNAMO_PROVISIONED_RCU_PER_HR"),
      monthly_cost: rcuCost,
    });

    totalMonthly += wcuCost + rcuCost;
    notes.push(`Provisioned billing mode: ${writeCapacity} WCU, ${readCapacity} RCU`);
  }

  // Storage
  const storageCost = storageGb * component("DYNAMO_STORAGE_PER_GB");
  breakdown.push({
    description: `DynamoDB storage (${storageGb} GB)`,
    unit: "GB-Mo",
    quantity: storageGb,
    unit_price: component("DYNAMO_STORAGE_PER_GB"),
    monthly_cost: storageCost,
  });
  totalMonthly += storageCost;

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
// AWS SQS pricing
// ---------------------------------------------------------------------------

/**
 * Calculates the monthly cost for an AWS SQS queue.
 *
 */
export function calculateSqsCost(
  resource: ParsedResource,
  targetProvider: CloudProvider,
  targetRegion: string,
): CostEstimate {
  const notes: string[] = [];
  const breakdown: CostLineItem[] = [];

  const isFifo = Boolean(resource.attributes.fifo_queue);
  const messagesPerMonth =
    (resource.attributes.monthly_messages as number | undefined) ?? DEFAULT_SQS_MESSAGES_MONTHLY;

  const pricePerMillion = isFifo
    ? component("SQS_FIFO_PER_MILLION")
    : component("SQS_STANDARD_PER_MILLION");
  const queueType = isFifo ? "FIFO" : "Standard";
  const totalMonthly = (messagesPerMonth / 1_000_000) * pricePerMillion;

  breakdown.push({
    description: `SQS ${queueType} queue (${(messagesPerMonth / 1_000_000).toFixed(
      1,
    )}M messages/month)`,
    unit: "1M requests",
    quantity: messagesPerMonth / 1_000_000,
    unit_price: pricePerMillion,
    monthly_cost: totalMonthly,
  });

  if (!resource.attributes.monthly_messages) {
    notes.push(
      `Default assumption: ${DEFAULT_SQS_MESSAGES_MONTHLY.toLocaleString()} messages/month — ` +
        "provide monthly_messages attribute for accuracy",
    );
  }

  notes.push(`SQS ${queueType} queue pricing at $${pricePerMillion}/million requests`);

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
