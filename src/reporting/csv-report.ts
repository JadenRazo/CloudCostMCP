import { getPricingMetadata } from "../data/loader.js";
import type { ProviderComparison } from "../types/pricing.js";
import type { ParsedResource } from "../types/resources.js";
import type { CloudProvider } from "../types/resources.js";
import type { ReportOptions } from "../types/reports.js";
import { csvEscape } from "./csv-escape.js";

const PROVIDERS: CloudProvider[] = ["aws", "azure", "gcp"];

/**
 * Generates a CSV report comparing monthly costs across all providers for
 * each resource.
 *
 * Default columns: Resource, Type, AWS Monthly, Azure Monthly, GCP Monthly, Cheapest
 *
 * When options.group_by === "tag" and options.group_by_tag_key is set, an
 * additional Tag Group column is appended to each row.
 */
export function generateCsvReport(
  comparison: ProviderComparison,
  resources: ParsedResource[],
  options: Partial<ReportOptions> = {},
): string {
  const lines: string[] = [];

  const tagKey = options.group_by === "tag" ? options.group_by_tag_key : undefined;

  // Comment header: not part of the CSV data but provides context to readers.
  lines.push(
    "# Prices are estimates based on configured pricing. See assumptions in JSON/Markdown reports.",
  );

  const complete = comparison.comparisons.every((b) => b.coverage?.complete !== false);
  for (const b of comparison.comparisons) {
    if (!b.coverage) continue;
    const meta = getPricingMetadata(b);
    lines.push(
      "# " +
        b.provider +
        " " +
        b.currency +
        " " +
        (b.coverage.complete
          ? "complete"
          : "INCOMPLETE - supply missing rates and check parser warnings") +
        " " +
        b.coverage.priced +
        "/" +
        b.coverage.requested +
        " " +
        meta.source +
        " as of " +
        (meta.as_of ?? "unknown") +
        (meta.retrieved_at ? " retrieved " + meta.retrieved_at : "") +
        " (" +
        meta.staleness +
        ")",
    );
  }
  // Column header row — append tag_group column when tag grouping is active.
  const headerRow = tagKey
    ? "Resource,Type,AWS Monthly,Azure Monthly,GCP Monthly,Cheapest,Tag Group"
    : "Resource,Type,AWS Monthly,Azure Monthly,GCP Monthly,Cheapest";
  lines.push(headerRow);

  // Build a lookup: provider -> (resource_id -> monthly_cost).
  const costByProviderAndResource = new Map<string, Map<string, number>>();
  for (const breakdown of comparison.comparisons) {
    const byResource = new Map<string, number>();
    for (const estimate of breakdown.by_resource) {
      byResource.set(estimate.resource_id, estimate.monthly_cost);
    }
    costByProviderAndResource.set(breakdown.provider, byResource);
  }

  // One row per resource.
  for (const resource of resources) {
    const costs: Partial<Record<CloudProvider, number>> = {};
    for (const provider of PROVIDERS) {
      const providerMap = costByProviderAndResource.get(provider);
      if (providerMap) {
        costs[provider] = providerMap.get(resource.id);
      }
    }

    // Find the cheapest provider that has a known cost.
    let cheapest = "N/A";
    let lowestCost = Infinity;
    for (const provider of PROVIDERS) {
      const cost = costs[provider];
      if (complete && cost !== undefined && cost < lowestCost) {
        lowestCost = cost;
        cheapest = provider.toUpperCase();
      }
    }

    const row = [
      csvEscape(resource.name),
      csvEscape(resource.type),
      csvEscape(costs.aws?.toFixed(2) ?? "N/A"),
      csvEscape(costs.azure?.toFixed(2) ?? "N/A"),
      csvEscape(costs.gcp?.toFixed(2) ?? "N/A"),
      csvEscape(cheapest),
    ];

    if (tagKey) {
      const tagVal = resource.tags[tagKey] ?? "Untagged";
      row.push(csvEscape(tagVal));
    }

    lines.push(row.join(","));
  }

  return lines.join("\n");
}
