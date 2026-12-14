import { parseCsvLine } from "./aws/csv-parser.js";
import {
  catalogMapping,
  catalogRate,
  machineComponents,
  parseCatalogMappings,
  type MachineDefinition,
  type CatalogSku,
} from "./gcp/catalog.js";
import { readMapping } from "../data/loader.js";
import {
  AWS_PRICING_SOURCE_URL,
  AZURE_PRICING_SOURCE_URL,
  GCP_PRICING_SOURCE_URL,
} from "../data/pricing-sources.js";
import type { CloudProvider } from "../types/resources.js";
import { Unavailable } from "./policy.js";

type Quote = { price: number; as_of: string | null };
const missing = "No exact, unambiguous live rate. Supply this SKU in CLOUDCOST_RATES_FILE.";
async function request(url: string, signal: AbortSignal, key?: string) {
  const response = await fetch(url, {
    signal,
    cache: "no-store",
    redirect: "error",
    headers: key ? { "x-goog-api-key": key } : {},
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Unavailable(
      "Provider HTTP " +
        response.status +
        ". Check API access, quota and key restrictions or supply local rates.",
    );
  }
  return response;
}
async function page<T>(url: string, signal: AbortSignal, key?: string) {
  const response = await request(url, signal, key);
  if (!response.body) throw Error();
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((size += value.length) > 16 * 1024 * 1024) throw Error();
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks).toString()) as T;
  } finally {
    await reader.cancel();
  }
}

function quote(price: number, asOf: string): Quote {
  const time = Date.parse(asOf);
  if (!Number.isFinite(price) || price < 0 || time > Date.now()) throw Error();
  return { price, as_of: Number.isFinite(time) ? new Date(time).toISOString() : null };
}

async function aws(sku: string, region: string, os: string, signal: AbortSignal) {
  const res = await request(
    AWS_PRICING_SOURCE_URL + "/AmazonEC2/current/" + region + "/index.csv",
    signal,
  );
  if (!res.body) throw Error();
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let rest = "",
    bytes = 0;
  let columns: string[] = [];
  let match: Quote | undefined;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if ((bytes += value?.length ?? 0) > 1024 ** 3) throw Error();
      const lines = (rest + decoder.decode(value, { stream: !done })).split(/\r?\n/);
      rest = done ? "" : lines.pop()!;
      if (rest.length > 65536) throw Error();
      for (const line of lines) {
        if (!columns.length) {
          const fields = parseCsvLine(line);
          if (fields[0] === "SKU")
            columns = fields.map((v) => v.replace(/[^a-z0-9]/gi, "").toLowerCase());
          continue;
        }
        if (!line.includes(sku)) continue;
        const fields = parseCsvLine(line);
        const get = (name: string) => fields[columns.indexOf(name)];
        if (
          get("instancetype") !== sku ||
          get("operatingsystem")?.toLowerCase() !== os ||
          get("termtype") !== "OnDemand" ||
          get("tenancy") !== "Shared" ||
          get("capacitystatus") !== "Used" ||
          get("productfamily") !== "Compute Instance" ||
          get("preinstalledsw") !== "NA" ||
          get("unit") !== "Hrs" ||
          get("currency") !== "USD" ||
          get("regioncode") !== region ||
          !/^RunInstances(?::0002)?$/.test(get("operation"))
        )
          continue;
        if (match || !/^\d+(?:\.\d+)?$/.test(get("priceperunit"))) throw new Unavailable(missing);
        match = quote(Number(get("priceperunit")), get("effectivedate"));
      }
      if (done) break;
    }
    return match;
  } finally {
    await reader.cancel();
  }
}
async function azure(sku: string, region: string, os: string, signal: AbortSignal) {
  const filter =
    "serviceName eq 'Virtual Machines' and armRegionName eq '" +
    region +
    "' and armSkuName eq '" +
    sku +
    "' and priceType eq 'Consumption'";
  const data = await page<{
    Items: {
      armRegionName: string;
      armSkuName: string;
      type: string;
      currencyCode: string;
      serviceName: string;
      unitOfMeasure: string;
      tierMinimumUnits: number;
      productName: string;
      meterName: string;
      skuName: string;
      retailPrice: number;
      effectiveStartDate: string;
    }[];
    NextPageLink?: string;
  }>(AZURE_PRICING_SOURCE_URL + "?" + new URLSearchParams({ $filter: filter }), signal);
  if (data.NextPageLink || !Array.isArray(data.Items)) throw new Unavailable(missing);
  let match: Quote | undefined;
  for (const row of data.Items) {
    if (
      row.armRegionName !== region ||
      row.armSkuName !== sku ||
      row.type !== "Consumption" ||
      row.currencyCode !== "USD" ||
      row.serviceName !== "Virtual Machines" ||
      row.unitOfMeasure !== "1 Hour" ||
      row.tierMinimumUnits !== 0 ||
      !row.productName ||
      !row.meterName ||
      /spot|low priority|promo|red hat|suse|sql/i.test(
        [row.productName, row.meterName, row.skuName].join(" "),
      ) ||
      /windows/i.test(row.productName) !== (os === "windows")
    )
      continue;
    if (match) throw new Unavailable(missing);
    match = quote(row.retailPrice, row.effectiveStartDate);
  }
  return match;
}
async function gcp(sku: string, region: string, os: string, signal: AbortSignal) {
  const apiKey = process.env.GCP_PRICING_API_KEY?.trim();
  if (!apiKey)
    throw new Unavailable("Set a restricted GCP_PRICING_API_KEY locally or supply local rates.");
  const machines = JSON.parse(readMapping("machines.json")) as Record<string, MachineDefinition>;
  if (os !== "linux" || !Object.hasOwn(machines, sku)) throw new Unavailable(missing);
  const required = machineComponents(sku, machines[sku]);
  const rules = parseCatalogMappings(readMapping("mapping.csv"));
  const seen = new Set<string>();
  const matches = new Map<string, Quote>();
  let token = "";
  do {
    if (seen.has(token) || seen.size >= 300) throw Error();
    seen.add(token);
    const query = new URLSearchParams({ currencyCode: "USD", pageSize: "1000" });
    if (token) query.set("pageToken", token);
    const data = await page<{ skus: CatalogSku[]; nextPageToken?: string }>(
      GCP_PRICING_SOURCE_URL + "/6F81-5844-456A/skus?" + query,
      signal,
      apiKey,
    );
    if (!Array.isArray(data.skus) || !data.skus.length) throw Error();
    for (const item of data.skus) {
      if (item.category.usageType !== "OnDemand" || !item.serviceRegions.includes(region)) continue;
      const id = catalogMapping(item, rules);
      if (!id || !required.some(([key]) => key === id)) continue;
      if (matches.has(id)) throw new Unavailable(missing);
      const unit = id.startsWith("gce.compute.ram.")
        ? "GiBy.h"
        : id.startsWith("gce.compute.")
        ? "h"
        : "GiBy.mo";
      matches.set(id, quote(catalogRate(item, unit), item.pricingInfo.at(-1)!.effectiveTime));
    }
    token = data.nextPageToken ?? "";
    if (typeof token !== "string" || token.length > 4096) throw Error();
  } while (token);
  if (matches.size !== required.length) throw new Unavailable(missing);
  return quote(
    required.reduce((sum, [id, n]) => sum + matches.get(id)!.price * n, 0),
    [...matches.values()].map((v) => v.as_of!).sort()[0],
  );
}

// Deduplicate concurrent identical requests only. Never retain completed prices.
export class LiveRequests {
  private pending = new Map<string, Promise<Quote>>();
  async compute(provider: CloudProvider, sku: string, region: string, os: string) {
    if (
      !/^[A-Za-z0-9_.-]{1,120}$/.test(sku) ||
      !/^([a-z0-9-]{1,48})$/.test(region) ||
      !["windows", "linux"].includes(os)
    )
      throw new Unavailable(missing);
    const key = JSON.stringify([provider, sku, region, os]);
    const existing = this.pending.get(key);
    if (existing) return existing;
    if (this.pending.size >= 4)
      throw new Unavailable("Live request limit reached. Use a smaller inventory or local rates.");
    const signal = AbortSignal.timeout(provider === "gcp" ? 120000 : 45000);
    const promise = (async () => {
      try {
        const result = await { aws, azure, gcp }[provider](sku, region, os, signal);
        if (!result) throw new Unavailable(missing);
        return result;
      } catch (error) {
        if (error instanceof Unavailable) throw error;
        throw new Unavailable(
          signal.aborted || (error instanceof Error && error.name === "TimeoutError")
            ? "Provider timeout. Retry or use local rates."
            : "Provider offline or invalid response. Retry or use local rates.",
        );
      }
    })();
    this.pending.set(key, promise);
    try {
      return await promise;
    } finally {
      this.pending.delete(key);
    }
  }
}
