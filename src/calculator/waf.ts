import { component } from "../pricing/policy.js";
import type { ParsedResource } from "../types/resources.js";
import { makeCostEstimate } from "./estimate-factory.js";
import type { CloudProvider } from "../types/resources.js";
import type { CostEstimate, CostLineItem } from "../types/pricing.js";

// ---------------------------------------------------------------------------
// Default usage assumptions
// ---------------------------------------------------------------------------

const DEFAULT_WAF_RULES = 10;
const DEFAULT_REQUESTS_PER_MONTH = 10_000_000;

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Calculator
// ---------------------------------------------------------------------------

/**
 * Calculates the monthly cost for a WAF resource.
 *
 */
export function calculateWafCost(
  resource: ParsedResource,
  targetProvider: CloudProvider,
  targetRegion: string,
): CostEstimate {
  const notes: string[] = [];
  const breakdown: CostLineItem[] = [];

  const ruleCount = (resource.attributes.rule_count as number | undefined) ?? DEFAULT_WAF_RULES;
  const requestsPerMonth =
    (resource.attributes.monthly_requests as number | undefined) ?? DEFAULT_REQUESTS_PER_MONTH;

  const hasExplicitRules = resource.attributes.rule_count !== undefined;
  const hasExplicitRequests = resource.attributes.monthly_requests !== undefined;

  if (!hasExplicitRules) {
    notes.push(`No rule_count specified; assuming ${DEFAULT_WAF_RULES} rules`);
  }
  if (!hasExplicitRequests) {
    notes.push(
      `No monthly_requests specified; assuming ${DEFAULT_REQUESTS_PER_MONTH.toLocaleString()} requests/month`,
    );
  }

  let totalMonthly = 0;

  if (targetProvider === "aws") {
    // Web ACL fee
    breakdown.push({
      description: "WAFv2 web ACL",
      unit: "ACL/Mo",
      quantity: 1,
      unit_price: component("AWS_WAF_WEB_ACL_MONTHLY"),
      monthly_cost: component("AWS_WAF_WEB_ACL_MONTHLY"),
    });
    totalMonthly += component("AWS_WAF_WEB_ACL_MONTHLY");

    // Rule fees
    const ruleCost = ruleCount * component("AWS_WAF_RULE_MONTHLY");
    breakdown.push({
      description: `WAFv2 rules (${ruleCount} rules)`,
      unit: "rule/Mo",
      quantity: ruleCount,
      unit_price: component("AWS_WAF_RULE_MONTHLY"),
      monthly_cost: ruleCost,
    });
    totalMonthly += ruleCost;

    // Request fees
    const requestCost = (requestsPerMonth / 1_000_000) * component("AWS_WAF_PER_MILLION_REQUESTS");
    breakdown.push({
      description: `WAFv2 request inspection (${(requestsPerMonth / 1_000_000).toFixed(
        1,
      )}M requests/month)`,
      unit: "1M requests",
      quantity: requestsPerMonth / 1_000_000,
      unit_price: component("AWS_WAF_PER_MILLION_REQUESTS"),
      monthly_cost: requestCost,
    });
    totalMonthly += requestCost;

    const scope = (resource.attributes.scope as string | undefined) ?? "REGIONAL";
    notes.push(`AWS WAFv2 scope: ${scope}`);
  } else if (targetProvider === "azure") {
    // Gateway fixed cost
    breakdown.push({
      description: "WAF gateway (Application Gateway WAF v2)",
      unit: "Mo",
      quantity: 1,
      unit_price: component("AZURE_WAF_GATEWAY_MONTHLY"),
      monthly_cost: component("AZURE_WAF_GATEWAY_MONTHLY"),
    });
    totalMonthly += component("AZURE_WAF_GATEWAY_MONTHLY");

    // Rule fees
    const ruleCost = ruleCount * component("AZURE_WAF_RULE_MONTHLY");
    breakdown.push({
      description: `WAF custom rules (${ruleCount} rules)`,
      unit: "rule/Mo",
      quantity: ruleCount,
      unit_price: component("AZURE_WAF_RULE_MONTHLY"),
      monthly_cost: ruleCost,
    });
    totalMonthly += ruleCost;

    // Request fees
    const requestCost =
      (requestsPerMonth / 1_000_000) * component("AZURE_WAF_PER_MILLION_REQUESTS");
    breakdown.push({
      description: `WAF request processing (${(requestsPerMonth / 1_000_000).toFixed(
        1,
      )}M requests/month)`,
      unit: "1M requests",
      quantity: requestsPerMonth / 1_000_000,
      unit_price: component("AZURE_WAF_PER_MILLION_REQUESTS"),
      monthly_cost: requestCost,
    });
    totalMonthly += requestCost;
  } else {
    // GCP does not have a direct WAF equivalent in the same pricing model.
    // Google Cloud Armor is the closest service.

    const policyFee = component("GCP_WAF_POLICY");
    breakdown.push({
      description: "Cloud Armor security policy",
      unit: "policy/Mo",
      quantity: 1,
      unit_price: policyFee,
      monthly_cost: policyFee,
    });
    totalMonthly += policyFee;

    const ruleCost = ruleCount * component("GCP_WAF_RULE");
    breakdown.push({
      description: `Cloud Armor rules (${ruleCount} rules)`,
      unit: "rule/Mo",
      quantity: ruleCount,
      unit_price: component("GCP_WAF_RULE"),
      monthly_cost: ruleCost,
    });
    totalMonthly += ruleCost;

    const requestCost = (requestsPerMonth / 1_000_000) * component("GCP_WAF_MILLION");
    breakdown.push({
      description: `Cloud Armor request evaluation (${(requestsPerMonth / 1_000_000).toFixed(
        1,
      )}M requests/month)`,
      unit: "1M requests",
      quantity: requestsPerMonth / 1_000_000,
      unit_price: component("GCP_WAF_MILLION"),
      monthly_cost: requestCost,
    });
    totalMonthly += requestCost;

    notes.push("GCP equivalent: Cloud Armor security policy");
  }

  return makeCostEstimate({
    resource,
    provider: targetProvider,
    region: targetRegion,
    monthlyCost: totalMonthly,
    breakdown,
    confidence: hasExplicitRules && hasExplicitRequests ? "high" : "medium",
    notes,
    pricingSource: "local",
  });
}
