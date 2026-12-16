import { component, Unavailable } from "../pricing/policy.js";
import type { ParsedResource } from "../types/resources.js";
import { makeCostEstimate } from "./estimate-factory.js";
import type { CloudProvider } from "../types/resources.js";
import type { CostEstimate, CostLineItem } from "../types/pricing.js";

// ---------------------------------------------------------------------------
// Default usage assumptions
// ---------------------------------------------------------------------------

const DEFAULT_REQUESTS_PER_MONTH = 1_000_000;

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Azure API Management pricing (per-tier monthly)
// ---------------------------------------------------------------------------

const AZURE_APIM_DEFAULT_TIER = "consumption";

// ---------------------------------------------------------------------------
// GCP API Gateway pricing
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Calculator
// ---------------------------------------------------------------------------

/**
 * Calculates the monthly cost for an API Gateway resource.
 *
 * Azure API Management: tier-based fixed monthly cost or consumption pricing
 */
export function calculateApiGatewayCost(
  resource: ParsedResource,
  targetProvider: CloudProvider,
  targetRegion: string,
): CostEstimate {
  const notes: string[] = [];
  const breakdown: CostLineItem[] = [];

  const requestsPerMonth =
    (resource.attributes.monthly_requests as number | undefined) ?? DEFAULT_REQUESTS_PER_MONTH;

  const hasExplicitRequests = resource.attributes.monthly_requests !== undefined;

  if (!hasExplicitRequests) {
    notes.push(
      `No monthly_requests specified; assuming ${DEFAULT_REQUESTS_PER_MONTH.toLocaleString()} requests/month`,
    );
  }

  let totalMonthly = 0;

  if (targetProvider === "aws") {
    const apiType = ((resource.attributes.api_type as string | undefined) ?? "REST").toUpperCase();
    // A v2 API is HTTP or WEBSOCKET. Other text, such as an unresolved variable,
    // is not priced as either.
    if (resource.type === "aws_apigatewayv2_api" && apiType !== "HTTP" && apiType !== "WEBSOCKET")
      throw new Unavailable("Cannot read the API protocol type. Set HTTP or WEBSOCKET.");

    if (apiType === "WEBSOCKET") {
      // WebSocket API
      const messageCost =
        (requestsPerMonth / 1_000_000) * component("AWS_WEBSOCKET_PER_MILLION_MESSAGES");
      const connectionMinCost =
        (requestsPerMonth / 1_000_000) * component("AWS_WEBSOCKET_PER_MILLION_CONNECTION_MINUTES");

      breakdown.push({
        description: `API Gateway WebSocket messages (${(requestsPerMonth / 1_000_000).toFixed(
          1,
        )}M/month)`,
        unit: "1M messages",
        quantity: requestsPerMonth / 1_000_000,
        unit_price: component("AWS_WEBSOCKET_PER_MILLION_MESSAGES"),
        monthly_cost: messageCost,
      });
      breakdown.push({
        description: `API Gateway WebSocket connection-minutes`,
        unit: "1M conn-min",
        quantity: requestsPerMonth / 1_000_000,
        unit_price: component("AWS_WEBSOCKET_PER_MILLION_CONNECTION_MINUTES"),
        monthly_cost: connectionMinCost,
      });

      totalMonthly = messageCost + connectionMinCost;
      notes.push("Local pricing applied");
    } else if (apiType === "HTTP") {
      // HTTP API (v2)
      const requestCost =
        (requestsPerMonth / 1_000_000) * component("AWS_HTTP_API_PER_MILLION_REQUESTS");
      breakdown.push({
        description: `API Gateway HTTP API requests (${(requestsPerMonth / 1_000_000).toFixed(
          1,
        )}M/month)`,
        unit: "1M requests",
        quantity: requestsPerMonth / 1_000_000,
        unit_price: component("AWS_HTTP_API_PER_MILLION_REQUESTS"),
        monthly_cost: requestCost,
      });
      totalMonthly = requestCost;
    } else {
      // REST API (default)
      const requestCost =
        (requestsPerMonth / 1_000_000) * component("AWS_REST_API_PER_MILLION_REQUESTS");
      breakdown.push({
        description: `API Gateway REST API requests (${(requestsPerMonth / 1_000_000).toFixed(
          1,
        )}M/month)`,
        unit: "1M requests",
        quantity: requestsPerMonth / 1_000_000,
        unit_price: component("AWS_REST_API_PER_MILLION_REQUESTS"),
        monthly_cost: requestCost,
      });
      totalMonthly = requestCost;
    }
  } else if (targetProvider === "azure") {
    const tier = (resource.attributes.sku ?? AZURE_APIM_DEFAULT_TIER).toLowerCase();

    const fixedCost = tier === "consumption" ? 0 : component("AZURE_APIM_TIER_MONTHLY:" + tier);

    if (tier !== "consumption") {
      breakdown.push({
        description: `API Management ${tier} tier`,
        unit: "Mo",
        quantity: 1,
        unit_price: fixedCost,
        monthly_cost: fixedCost,
      });
      totalMonthly = fixedCost;
      notes.push(`Azure API Management ${tier} tier: fixed monthly pricing`);
    } else {
      // Consumption tier
      const callsIn10K = requestsPerMonth / 10_000;
      const callCost = callsIn10K * component("AZURE_APIM_CONSUMPTION_PER_10K_CALLS");
      breakdown.push({
        description: `API Management consumption (${requestsPerMonth.toLocaleString()} calls/month)`,
        unit: "10K calls",
        quantity: callsIn10K,
        unit_price: component("AZURE_APIM_CONSUMPTION_PER_10K_CALLS"),
        monthly_cost: callCost,
      });
      totalMonthly = callCost;
      notes.push("Local pricing applied");
    }
  } else {
    // gcp
    const billableRequests = Math.max(
      0,
      requestsPerMonth - component("GCP_API_GATEWAY_FREE_TIER_CALLS"),
    );
    const requestCost =
      (billableRequests / 1_000_000) * component("GCP_API_GATEWAY_PER_MILLION_CALLS");

    breakdown.push({
      description: `API Gateway calls (${requestsPerMonth.toLocaleString()} total, ${billableRequests.toLocaleString()} billable)`,
      unit: "1M calls",
      quantity: billableRequests / 1_000_000,
      unit_price: component("GCP_API_GATEWAY_PER_MILLION_CALLS"),
      monthly_cost: requestCost,
    });
    totalMonthly = requestCost;

    if (requestsPerMonth <= component("GCP_API_GATEWAY_FREE_TIER_CALLS")) {
      notes.push("All requests within GCP API Gateway free tier");
    } else {
      notes.push(
        `GCP API Gateway: first ${component(
          "GCP_API_GATEWAY_FREE_TIER_CALLS",
        ).toLocaleString()} calls free, then $${component(
          "GCP_API_GATEWAY_PER_MILLION_CALLS",
        )}/million`,
      );
    }
  }

  return makeCostEstimate({
    resource,
    provider: targetProvider,
    region: targetRegion,
    monthlyCost: totalMonthly,
    breakdown,
    confidence: hasExplicitRequests ? "high" : "medium",
    notes,
    pricingSource: "local",
  });
}
