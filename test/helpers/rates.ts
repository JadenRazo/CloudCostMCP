import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { CostEngine } from "../../src/calculator/cost-engine.js";
import { PricingCache } from "../../src/pricing/cache.js";
import { PricingEngine } from "../../src/pricing/pricing-engine.js";
import { units, type Service } from "../../src/pricing/policy.js";
import { DEFAULT_CONFIG, type CloudCostConfig } from "../../src/types/config.js";
import type { CloudProvider, ParsedResource } from "../../src/types/resources.js";

// Synthetic operator rates for calculator and tool tests. Every price here is
// an invented round number chosen so the expected arithmetic is easy to read.
// None is, or is derived from, a provider price.

export type RateRow = {
  provider: CloudProvider;
  region: string;
  service: Service;
  sku: string;
  unit: string;
  price: number;
  variant?: string;
};

export const REGION: Record<CloudProvider, string> = {
  aws: "us-east-1",
  azure: "eastus",
  gcp: "us-central1",
};

/** One rate row in the provider's default test region. */
export function rate(
  provider: CloudProvider,
  service: Service,
  sku: string,
  price: number,
  variant?: string,
  region = REGION[provider],
): RateRow {
  return {
    provider,
    region,
    service,
    sku,
    unit: units[service],
    price,
    ...(variant ? { variant } : {}),
  };
}

/** Component rows for one provider: `parts("aws", { KEY: price })`. */
export function parts(provider: CloudProvider, prices: Record<string, number>): RateRow[] {
  return Object.entries(prices).map(([sku, price]) => rate(provider, "component", sku, price));
}

// The shared setup file points CLOUDCOST_RATES_FILE at its own rows. A test
// that swaps in other rows gets the shared ones back when it ends.
const dirs: string[] = [];
let shared: { file: string | undefined } | null = null;
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  if (!shared) return;
  if (shared.file === undefined) delete process.env.CLOUDCOST_RATES_FILE;
  else process.env.CLOUDCOST_RATES_FILE = shared.file;
  shared = null;
});

export interface Rated {
  cost: CostEngine;
  pricing: PricingEngine;
  cache: PricingCache;
  config: CloudCostConfig;
}

/**
 * Points CLOUDCOST_RATES_FILE at a fresh synthetic file holding `rows` and
 * returns engines that read it. Live lookups stay off (the shared setup clears
 * CLOUDCOST_LIVE) and egress is excluded unless the test asks for it. Cleaned
 * up after each test.
 */
export function rated(
  rows: RateRow[],
  options: {
    ageDays?: number;
    egress?: boolean;
    pricing?: Partial<CloudCostConfig["pricing"]>;
    budget?: CloudCostConfig["budget"];
    channel?: "cli" | "mcp";
  } = {},
): Rated {
  const dir = mkdtempSync(join(tmpdir(), "cloudcost-rated-"));
  dirs.push(dir);
  const file = join(dir, "rates.json");
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      currency: "USD",
      as_of: new Date(Date.now() - (options.ageDays ?? 0) * 86_400_000).toISOString(),
      rates: rows,
    }),
  );
  shared ??= { file: process.env.CLOUDCOST_RATES_FILE };
  process.env.CLOUDCOST_RATES_FILE = file;
  const config: CloudCostConfig = {
    ...DEFAULT_CONFIG,
    pricing: {
      ...DEFAULT_CONFIG.pricing,
      include_data_transfer: options.egress ?? false,
      ...options.pricing,
    },
    budget: options.budget ?? DEFAULT_CONFIG.budget,
  };
  const cache = new PricingCache(join(dir, "cache.db"));
  const pricing = new PricingEngine(cache, config, options.channel ?? "cli");
  return { cost: new CostEngine(pricing, config), pricing, cache, config };
}

/** A parsed resource of `type` with the provider inferred from the type prefix. */
export function resource(
  type: string,
  attributes: ParsedResource["attributes"] = {},
  overrides: Partial<ParsedResource> = {},
): ParsedResource {
  const provider: CloudProvider = type.startsWith("azurerm_")
    ? "azure"
    : type.startsWith("google_")
      ? "gcp"
      : "aws";
  return {
    id: type + ".test",
    type,
    name: "test",
    provider,
    region: REGION[provider],
    attributes,
    tags: {},
    source_file: "main.tf",
    ...overrides,
  };
}

/** Prices one resource on its own provider and returns the estimate, or the missing reason. */
export async function price(
  engine: Rated,
  item: ParsedResource,
  target: CloudProvider = item.provider,
  region = REGION[target],
) {
  const breakdown = await engine.cost.calculateBreakdown([item], target, region);
  return {
    breakdown,
    estimate: breakdown.by_resource[0],
    missing: breakdown.coverage?.missing[0]?.reason,
  };
}
