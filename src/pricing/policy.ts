import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync, statSync } from "node:fs";
import type { CloudProvider } from "../types/resources.js";
import type { CostBreakdown, CostEstimate } from "../types/pricing.js";
import { AGING_MAX_AGE_DAYS, MS_PER_DAY } from "../data/freshness.js";

export class Unavailable extends Error {}
export function reason(error: unknown): string {
  return error instanceof Unavailable
    ? error.message
    : "Calculation failed. Check resource attributes and local rates.";
}
export const units = {
  compute: "Hrs",
  database: "Hrs",
  storage: "GB-Mo",
  "load-balancer": "Hrs",
  "nat-gateway": "Hrs",
  kubernetes: "Hrs",
  component: "USD",
  gpu: "Hrs",
} as const;
export type Service = keyof typeof units;
export type Evidence = { source: string; as_of: string | null; retrieved_at: string };
type Context = { provider: CloudProvider; region: string; book: RateBook; evidence: Evidence[] };
const active = new AsyncLocalStorage<Context>();
export function record(evidence: Evidence) {
  const list = active.getStore()?.evidence;
  if (list && !list.some((e) => e.source === evidence.source && e.as_of === evidence.as_of))
    list.push(evidence);
}

function key(
  provider: CloudProvider,
  region: string,
  service: Service,
  sku: string,
  variant: string,
) {
  return JSON.stringify([provider, region, service, sku, variant.toLowerCase()]);
}
const invalid = "Invalid CLOUDCOST_RATES_FILE. Check schema, dates, units and duplicate rows.";
export const RATES_MAX_AGE_CEILING_DAYS = 365;
/**
 * Days after `as_of` at which operator rates stop being used. The default is
 * the stale boundary. An operator whose rates are fixed for longer, a contract
 * price for instance, can raise it; the results are still labelled stale.
 */
function maxAgeDays(): number {
  const raw = process.env.CLOUDCOST_RATES_MAX_AGE_DAYS;
  if (raw === undefined || raw === "") return AGING_MAX_AGE_DAYS;
  const days = /^\d{1,3}$/.test(raw) ? Number(raw) : NaN;
  if (!(days >= 1 && days <= RATES_MAX_AGE_CEILING_DAYS))
    throw new Unavailable(
      "Invalid CLOUDCOST_RATES_MAX_AGE_DAYS. Use a whole number of days from 1 to " +
        RATES_MAX_AGE_CEILING_DAYS +
        ".",
    );
  return days;
}
export class RateBook {
  private rows = new Map<string, number>();
  private vintage = "";
  private loaded = "";
  private failure = false;
  constructor(path = process.env.CLOUDCOST_RATES_FILE) {
    if (!path) return;
    try {
      const stat = statSync(path);
      if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw Error();
      const doc = JSON.parse(readFileSync(path, "utf8")) as {
        version: number;
        currency: string;
        as_of: string;
        rates: {
          provider: CloudProvider;
          region: string;
          service: Service;
          sku: string;
          unit: string;
          price: number;
          variant?: string;
        }[];
      };
      if (
        doc.version !== 1 ||
        doc.currency !== "USD" ||
        typeof doc.as_of !== "string" ||
        new Date(doc.as_of).toISOString() !== doc.as_of ||
        Date.parse(doc.as_of) > Date.now() ||
        !Array.isArray(doc.rates) ||
        !doc.rates.length ||
        doc.rates.length > 20000 ||
        Object.keys(doc).some((k) => !["version", "currency", "as_of", "rates"].includes(k))
      )
        throw Error();
      for (const row of doc.rates) {
        const { provider, region, service, sku, unit, price, variant = "" } = row;
        if (
          !["aws", "azure", "gcp"].includes(provider) ||
          typeof service !== "string" ||
          !Object.hasOwn(units, service) ||
          !/^[a-z0-9-]{1,48}$/.test(region) ||
          (variant !== "" && service !== "database" && service !== "compute") ||
          (service === "compute" &&
            variant !== "" &&
            !/^(windows|(?:linux|windows):(?:spot|reserved-1yr|reserved-3yr))$/i.test(variant)) ||
          units[service] !== unit ||
          ![region, sku, variant || "default"].every(
            (v) => typeof v === "string" && /^[A-Za-z0-9_.:+/-]{1,180}$/.test(v),
          ) ||
          typeof variant !== "string" ||
          !Number.isFinite(price) ||
          price < 0 ||
          price > 1e12 ||
          Object.keys(row).some(
            (k) =>
              !["provider", "region", "service", "sku", "unit", "price", "variant"].includes(k),
          )
        )
          throw Error();
        const id = key(provider, region, service, sku, variant);
        if (this.rows.has(id)) throw Error();
        this.rows.set(id, price);
      }
      this.vintage = doc.as_of;
      this.loaded = new Date().toISOString();
    } catch {
      this.failure = true;
    }
  }
  lookup(provider: CloudProvider, region: string, service: Service, sku: string, variant = "") {
    if (this.failure) throw new Unavailable(invalid);
    const price = this.rows.get(key(provider, region, service, sku, variant));
    if (price === undefined) return;
    const limit = maxAgeDays();
    if (Date.now() - Date.parse(this.vintage) >= limit * MS_PER_DAY)
      throw new Unavailable(
        "Local rates expired. Review and refresh CLOUDCOST_RATES_FILE, then restart. Its as_of is " +
          limit +
          " or more days old; CLOUDCOST_RATES_MAX_AGE_DAYS sets that limit.",
      );
    const evidence = { source: "local", as_of: this.vintage, retrieved_at: this.loaded };
    record(evidence);
    return { price, evidence };
  }
}
export function component(sku: string): number {
  if (!/^[A-Za-z0-9_.:+/-]{1,180}$/.test(sku))
    throw new Unavailable("Invalid component SKU. Resolve resource attributes.");
  const ctx = active.getStore();
  const match = ctx?.book.lookup(ctx.provider, ctx.region, "component", sku);
  if (!match) throw new Unavailable("Add component " + sku + " to CLOUDCOST_RATES_FILE.");
  return match.price;
}

export async function priced(
  book: RateBook,
  provider: CloudProvider,
  region: string,
  calculate: () => Promise<CostEstimate>,
) {
  const evidence: Evidence[] = [];
  const result = await active.run({ book, provider, region, evidence }, calculate);
  if (
    !evidence.length ||
    !Number.isFinite(result.yearly_cost) ||
    !Number.isFinite(result.monthly_cost) ||
    result.monthly_cost < 0 ||
    result.breakdown.some(
      (b) =>
        !Number.isFinite(b.monthly_cost) ||
        b.monthly_cost < 0 ||
        !Number.isFinite(b.unit_price) ||
        !Number.isFinite(b.quantity) ||
        b.quantity < 0,
    )
  )
    throw new Unavailable("Incomplete resource. Check SKU, quantities and CLOUDCOST_RATES_FILE.");
  const local = evidence.every((e) => e.source === "local");
  // Never expose provider rates in output, including nested line items.
  if (!local) result.breakdown = [];
  return {
    ...result,
    pricing_source: local ? ("local" as const) : ("live" as const),
    provenance: evidence,
  };
}

export function requireComplete(b: CostBreakdown | null, warnings: string[] = []) {
  if (warnings.length || (b && !b.coverage?.complete))
    throw new Unavailable(
      "Incomplete coverage. Resolve parser warnings and missing rates before making decisions. " +
        (b?.warnings?.[0] ?? ""),
    );
}
