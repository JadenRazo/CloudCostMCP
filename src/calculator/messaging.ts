import { component, Unavailable } from "../pricing/policy.js";
import type { ParsedResource } from "../types/resources.js";
import { makeCostEstimate } from "./estimate-factory.js";
import type { CloudProvider } from "../types/resources.js";
import type { CostEstimate, CostLineItem } from "../types/pricing.js";

// ---------------------------------------------------------------------------
// Default usage assumptions
// ---------------------------------------------------------------------------

const DEFAULT_MESSAGES_PER_MONTH = 1_000_000;
const DEFAULT_DATA_TRANSFER_GB = 1;
const MONTHLY_HOURS = 730;

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------

const AWS_MQ_DEFAULT_STORAGE_GB = 20;

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Calculator
// ---------------------------------------------------------------------------

/**
 * Calculates the monthly cost for a messaging/notification resource.
 *
 * Azure Service Bus: tier-based pricing (Basic/Standard)
 */
export function calculateMessagingCost(
  resource: ParsedResource,
  targetProvider: CloudProvider,
  targetRegion: string,
): CostEstimate {
  const notes: string[] = [];
  const breakdown: CostLineItem[] = [];

  const messagesPerMonth =
    (resource.attributes.monthly_messages as number | undefined) ?? DEFAULT_MESSAGES_PER_MONTH;

  const hasExplicitMessages = resource.attributes.monthly_messages !== undefined;

  if (!hasExplicitMessages) {
    notes.push(
      `No monthly_messages specified; assuming ${DEFAULT_MESSAGES_PER_MONTH.toLocaleString()} messages/month`,
    );
  }

  let totalMonthly = 0;

  if (targetProvider === "aws") {
    // FIFO topics are billed differently, so they are not priced as standard ones.
    if (resource.attributes.fifo_topic === true)
      throw new Unavailable("SNS FIFO topics are not priced. Only standard topics are.");
    // SNS publish requests
    const billableRequests = Math.max(
      0,
      messagesPerMonth - component("AWS_SNS_FREE_TIER_REQUESTS"),
    );
    const requestCost = (billableRequests / 1_000_000) * component("AWS_SNS_PER_MILLION_REQUESTS");

    breakdown.push({
      description: `SNS publish requests (${messagesPerMonth.toLocaleString()} total, ${billableRequests.toLocaleString()} billable)`,
      unit: "1M requests",
      quantity: billableRequests / 1_000_000,
      unit_price: component("AWS_SNS_PER_MILLION_REQUESTS"),
      monthly_cost: requestCost,
    });
    totalMonthly += requestCost;

    // HTTP/S notification delivery
    const httpDeliveryCost = (messagesPerMonth / 100_000) * component("AWS_SNS_HTTP_PER_100K");
    breakdown.push({
      description: `SNS HTTP/S delivery (${messagesPerMonth.toLocaleString()} notifications)`,
      unit: "100K notifications",
      quantity: messagesPerMonth / 100_000,
      unit_price: component("AWS_SNS_HTTP_PER_100K"),
      monthly_cost: httpDeliveryCost,
    });
    totalMonthly += httpDeliveryCost;

    if (messagesPerMonth <= component("AWS_SNS_FREE_TIER_REQUESTS")) {
      notes.push("All publish requests within AWS SNS free tier");
    } else {
      notes.push(
        `AWS SNS: first ${component(
          "AWS_SNS_FREE_TIER_REQUESTS",
        ).toLocaleString()} publishes free, then $${component(
          "AWS_SNS_PER_MILLION_REQUESTS",
        )}/million`,
      );
    }
  } else if (targetProvider === "azure") {
    const tier = (resource.attributes.sku ?? "basic").toLowerCase();
    // Premium has no rate here and is not priced as Standard. Other text is not
    // priced as Basic.
    if (tier === "premium")
      throw new Unavailable("Service Bus Premium is not priced. Only Basic and Standard are.");
    if (tier !== "basic" && tier !== "standard")
      throw new Unavailable("Cannot read the Service Bus sku. Set Basic, Standard or Premium.");

    if (tier === "standard") {
      // Standard tier
      breakdown.push({
        description: "Service Bus Standard tier base fee",
        unit: "Mo",
        quantity: 1,
        unit_price: component("AZURE_SERVICE_BUS_STANDARD_MONTHLY"),
        monthly_cost: component("AZURE_SERVICE_BUS_STANDARD_MONTHLY"),
      });
      totalMonthly += component("AZURE_SERVICE_BUS_STANDARD_MONTHLY");

      const opsCost =
        (messagesPerMonth / 1_000_000) * component("AZURE_SERVICE_BUS_STANDARD_PER_MILLION_OPS");
      breakdown.push({
        description: `Service Bus operations (${(messagesPerMonth / 1_000_000).toFixed(
          1,
        )}M ops/month)`,
        unit: "1M ops",
        quantity: messagesPerMonth / 1_000_000,
        unit_price: component("AZURE_SERVICE_BUS_STANDARD_PER_MILLION_OPS"),
        monthly_cost: opsCost,
      });
      totalMonthly += opsCost;

      notes.push(
        `Azure Service Bus Standard tier: $${component(
          "AZURE_SERVICE_BUS_STANDARD_MONTHLY",
        )}/month base`,
      );
    } else {
      // Basic tier
      const baseFee = component("AZURE_SERVICE_BUS_BASIC_MONTHLY");
      if (baseFee > 0)
        breakdown.push({
          description: "Service Bus Basic tier base fee",
          unit: "Mo",
          quantity: 1,
          unit_price: baseFee,
          monthly_cost: baseFee,
        });
      totalMonthly += baseFee;
      const opsCost =
        (messagesPerMonth / 1_000_000) * component("AZURE_SERVICE_BUS_BASIC_PER_MILLION_OPS");
      breakdown.push({
        description: `Service Bus Basic operations (${(messagesPerMonth / 1_000_000).toFixed(
          1,
        )}M ops/month)`,
        unit: "1M ops",
        quantity: messagesPerMonth / 1_000_000,
        unit_price: component("AZURE_SERVICE_BUS_BASIC_PER_MILLION_OPS"),
        monthly_cost: opsCost,
      });
      totalMonthly += opsCost;

      notes.push(
        `Azure Service Bus Basic tier: $${component(
          "AZURE_SERVICE_BUS_BASIC_PER_MILLION_OPS",
        )}/million operations`,
      );
    }
  } else {
    // gcp - Pub/Sub
    const dataTransferGb =
      (resource.attributes.monthly_data_gb as number | undefined) ?? DEFAULT_DATA_TRANSFER_GB;

    const billableGib = Math.max(0, dataTransferGb - component("GCP_PUBSUB_FREE_TIER_GIB"));
    // Convert GiB to TiB for pricing
    const billableTib = billableGib / 1024;
    const dataCost = billableTib * component("GCP_PUBSUB_PER_TIB");

    breakdown.push({
      description: `Pub/Sub message delivery (${dataTransferGb} GiB total, ${billableGib.toFixed(
        1,
      )} GiB billable)`,
      unit: "TiB",
      quantity: billableTib,
      unit_price: component("GCP_PUBSUB_PER_TIB"),
      monthly_cost: dataCost,
    });
    totalMonthly += dataCost;

    if (dataTransferGb <= component("GCP_PUBSUB_FREE_TIER_GIB")) {
      notes.push(
        `All data within GCP Pub/Sub free tier (${component(
          "GCP_PUBSUB_FREE_TIER_GIB",
        )} GiB/month)`,
      );
    } else {
      notes.push(
        `GCP Pub/Sub: first ${component("GCP_PUBSUB_FREE_TIER_GIB")} GiB free, then $${component(
          "GCP_PUBSUB_PER_TIB",
        )}/TiB`,
      );
    }

    if (!resource.attributes.monthly_data_gb) {
      notes.push(
        `Default data assumption: ${DEFAULT_DATA_TRANSFER_GB} GiB/month — provide monthly_data_gb for accuracy`,
      );
    }
  }

  return makeCostEstimate({
    resource,
    provider: targetProvider,
    region: targetRegion,
    monthlyCost: totalMonthly,
    breakdown,
    confidence: hasExplicitMessages ? "high" : "medium",
    notes,
    pricingSource: "local",
  });
}

// ---------------------------------------------------------------------------
// AWS MQ Broker
// ---------------------------------------------------------------------------

/**
 * Calculates the monthly cost for an AWS MQ broker.
 *
 * Cost = instance_hourly_price * monthly_hours + storage_gb * storage_rate
 * Supports ActiveMQ and RabbitMQ engines.
 */
export function calculateMqBrokerCost(
  resource: ParsedResource,
  targetProvider: CloudProvider,
  targetRegion: string,
): CostEstimate {
  const notes: string[] = [];
  const breakdown: CostLineItem[] = [];

  // Instance types are not priced alike, so none is assumed.
  const instanceType = resource.attributes.instance_type;
  if (!instanceType) throw new Unavailable("Declare the MQ broker instance type. None is assumed.");
  const engine = (resource.attributes.engine_type as string | undefined) ?? "ActiveMQ";
  // Undeclared is SINGLE_INSTANCE, the provider default. A cluster or unreadable
  // text is not priced as either mode.
  const deploymentMode =
    (resource.attributes.deployment_mode as string | undefined) ?? "SINGLE_INSTANCE";
  if (deploymentMode !== "SINGLE_INSTANCE" && deploymentMode !== "ACTIVE_STANDBY_MULTI_AZ")
    throw new Unavailable(
      "This MQ deployment mode is not priced. Only SINGLE_INSTANCE and ACTIVE_STANDBY_MULTI_AZ are.",
    );
  const storageGb = resource.attributes.storage_size_gb ?? AWS_MQ_DEFAULT_STORAGE_GB;

  const instanceMultiplier = deploymentMode === "ACTIVE_STANDBY_MULTI_AZ" ? 2 : 1;

  const hourlyPrice = component("AWS_MQ_INSTANCE_PRICES:" + instanceType.toLowerCase());
  let totalMonthly = 0;

  const instanceCost = hourlyPrice * MONTHLY_HOURS * instanceMultiplier;
  totalMonthly += instanceCost;

  breakdown.push({
    description: `MQ ${engine} broker ${instanceType} x${instanceMultiplier} (${MONTHLY_HOURS}h/month)`,
    unit: "Hrs",
    quantity: instanceMultiplier * MONTHLY_HOURS,
    unit_price: hourlyPrice,
    monthly_cost: instanceCost,
  });

  notes.push(`AWS MQ ${engine}: ${instanceType}, ${deploymentMode}`);

  // Storage cost
  const storageCost = storageGb * component("AWS_MQ_STORAGE_PER_GB");
  totalMonthly += storageCost;

  breakdown.push({
    description: `MQ EBS storage (${storageGb} GB)`,
    unit: "GB-Mo",
    quantity: storageGb,
    unit_price: component("AWS_MQ_STORAGE_PER_GB"),
    monthly_cost: storageCost,
  });

  return makeCostEstimate({
    resource,
    provider: targetProvider,
    region: targetRegion,
    monthlyCost: totalMonthly,
    breakdown,
    confidence: hourlyPrice !== undefined ? "medium" : "low",
    notes,
    pricingSource: "local",
  });
}

// ---------------------------------------------------------------------------
// Azure Event Hubs
// ---------------------------------------------------------------------------

/**
 * Calculates the monthly cost for an Azure Event Hubs namespace.
 *
 * Pricing is based on throughput units (TUs) or processing units (PUs).
 */
export function calculateEventHubCost(
  resource: ParsedResource,
  targetProvider: CloudProvider,
  targetRegion: string,
): CostEstimate {
  const notes: string[] = [];
  const breakdown: CostLineItem[] = [];

  const sku = (resource.attributes.sku ?? "Standard").toLowerCase();
  const capacity = (resource.attributes.capacity as number | undefined) ?? 1;

  const hourlyPrice = component("AZURE_EVENTHUB_TIER_PRICES:" + sku);
  const unitLabel = sku === "premium" ? "PU" : "TU";

  const totalMonthly = hourlyPrice * capacity * MONTHLY_HOURS;

  breakdown.push({
    description: `Event Hubs ${sku} ${capacity} ${unitLabel}(s) (${MONTHLY_HOURS}h/month)`,
    unit: "Hrs",
    quantity: capacity * MONTHLY_HOURS,
    unit_price: hourlyPrice,
    monthly_cost: totalMonthly,
  });

  notes.push(
    `Azure Event Hubs: ${sku} tier, ${capacity} ${unitLabel}(s) — $${hourlyPrice}/${unitLabel}/hr`,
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
// GCP Pub/Sub Subscription
// ---------------------------------------------------------------------------

/**
 * Calculates the monthly cost for a GCP Pub/Sub subscription.
 *
 * Subscription delivery costs are separate from topic publish costs.
 */
export function calculatePubSubSubscriptionCost(
  resource: ParsedResource,
  targetProvider: CloudProvider,
  targetRegion: string,
): CostEstimate {
  const notes: string[] = [];
  const breakdown: CostLineItem[] = [];

  const messagesPerMonth =
    (resource.attributes.monthly_messages as number | undefined) ?? DEFAULT_MESSAGES_PER_MONTH;
  const hasExplicitMessages = resource.attributes.monthly_messages !== undefined;

  if (!hasExplicitMessages) {
    notes.push(
      `No monthly_messages specified; assuming ${DEFAULT_MESSAGES_PER_MONTH.toLocaleString()} ack operations/month`,
    );
  }

  const opsCost =
    (messagesPerMonth / 1_000_000) * component("GCP_PUBSUB_SUBSCRIPTION_PER_MILLION_OPS");

  breakdown.push({
    description: `Pub/Sub subscription ack operations (${(messagesPerMonth / 1_000_000).toFixed(
      1,
    )}M/month)`,
    unit: "1M ops",
    quantity: messagesPerMonth / 1_000_000,
    unit_price: component("GCP_PUBSUB_SUBSCRIPTION_PER_MILLION_OPS"),
    monthly_cost: opsCost,
  });

  notes.push(
    `GCP Pub/Sub subscription: $${component(
      "GCP_PUBSUB_SUBSCRIPTION_PER_MILLION_OPS",
    )}/million ack operations`,
  );

  return makeCostEstimate({
    resource,
    provider: targetProvider,
    region: targetRegion,
    monthlyCost: opsCost,
    breakdown,
    confidence: hasExplicitMessages ? "high" : "medium",
    notes,
    pricingSource: "local",
  });
}
