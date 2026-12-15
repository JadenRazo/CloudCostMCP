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
import { Unavailable, type Service } from "./policy.js";

/** A published price band: price applies to each unit at or above from. */
export type Band = { from: number; price: number };
/** price is the first band. Use bandCost for a quantity. Notes state assumptions, never rates. */
export type Quote = { price: number; as_of: string | null; bands: Band[]; note?: string };
export type LiveRequest = {
  provider: CloudProvider;
  service: Service;
  sku: string;
  region: string;
  variant: string;
  /** Needed only where the published price depends on size, such as Azure managed disks. */
  quantity?: number;
};
type Tier = { from: number; to?: number; price: number; asOf: string };

const missing = "No exact, unambiguous live rate. Supply this SKU in CLOUDCOST_RATES_FILE.";
/** Variant prefix that asks for a database's own storage rate, followed by the engine. */
export const DATABASE_STORAGE = "database:";
/** Variant suffix for the storage of a Multi-AZ instance, which has a rate of its own. */
export const DATABASE_MULTI_AZ = ":multi-az";
const unsupported = (what: string) =>
  new Unavailable(
    "Live lookup does not cover " + what + ". Supply this row in CLOUDCOST_RATES_FILE.",
  );
export const LIVE_TIMEOUT_MS = { aws: 120000, azure: 45000, gcp: 120000 } as const;
/** Concurrent provider connections. Further lookups wait for a slot. */
export const LIVE_CONNECTIONS = 4;
/** Distinct lookups that may be waiting or running at once. */
export const LIVE_QUEUE = 64;
const BATCH_WINDOW_MS = 25;

/** Cost of a quantity under ascending bands. A flat rate is one band from zero. */
export function bandCost(bands: Band[], quantity: number): number {
  let cost = 0;
  for (const [i, band] of bands.entries()) {
    if (quantity <= band.from) break;
    cost += (Math.min(quantity, bands[i + 1]?.from ?? Infinity) - band.from) * band.price;
  }
  return cost;
}

function schedule(tiers: Tier[], note?: string): Quote | undefined {
  if (!tiers.length) return undefined;
  const sorted = [...tiers].sort((a, b) => a.from - b.from);
  const now = Date.now();
  let oldest: number | null = Infinity;
  for (const [i, t] of sorted.entries()) {
    const next = sorted[i + 1];
    if (
      !Number.isFinite(t.price) ||
      t.price < 0 ||
      !Number.isFinite(t.from) ||
      (i === 0 && t.from !== 0) ||
      (next && next.from <= t.from) ||
      (t.to !== undefined && t.to !== (next ? next.from : Infinity))
    )
      throw new Unavailable(missing);
    const time = Date.parse(t.asOf);
    if (time > now) throw new Unavailable(missing);
    oldest = oldest === null || !Number.isFinite(time) ? null : Math.min(oldest, time);
  }
  return {
    price: sorted[0].price,
    as_of: oldest === null ? null : new Date(oldest).toISOString(),
    bands: sorted.map(({ from, price }) => ({ from, price })),
    ...(note ? { note } : {}),
  };
}

async function request(url: string, signal: AbortSignal, key?: string) {
  const response = await fetch(url, {
    signal,
    cache: "no-store",
    redirect: "error",
    headers: key ? { "x-goog-api-key": key } : {},
  });
  if (!response.ok) {
    await response.body?.cancel();
    // No automatic retry: repeating the request is what a rate limit asks callers not to do.
    if (response.status === 429)
      throw new Unavailable(
        "Provider rate limit reached (HTTP 429). Wait a minute and retry, estimate fewer resources or supply local rates.",
      );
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

// ---------------------------------------------------------------------------
// AWS Price List bulk offer files. One pass over a regional CSV serves every
// lookup that asked for that file. Nothing is kept after the pass.
// ---------------------------------------------------------------------------

type Get = (name: string) => string | undefined;
type Want = { needle: string; test: (get: Get) => boolean; note?: string; tiers: Tier[] };
type AwsLookup = { offer: string; want: Omit<Want, "tiers"> };

// Usage types carry a region prefix outside us-east-1, such as EUW2- or MXC1-.
// TS- marks trust store variants and is never a region.
const usage = (suffix: string) =>
  new RegExp("^(?!TS-)(?:[A-Z]{2,4}\\d{0,2}-)?" + suffix.replace(/[.:]/g, "\\$&") + "$");
const AWS_BLOCK: Record<string, string> = {
  gp2: ".gp2",
  gp3: ".gp3",
  io1: ".piops",
  io2: ".io2",
  st1: ".st1",
  sc1: ".sc1",
  standard: "",
};
const AWS_OBJECT: Record<string, string> = {
  STANDARD: "TimedStorage-ByteHrs",
  STANDARD_IA: "TimedStorage-SIA-ByteHrs",
  ONEZONE_IA: "TimedStorage-ZIA-ByteHrs",
  GLACIER: "TimedStorage-GlacierByteHrs",
  GLACIER_IR: "TimedStorage-GIR-ByteHrs",
  DEEP_ARCHIVE: "TimedStorage-GDA-ByteHrs",
};
// RDS storage: the offer file's volume type and usage type per storage type.
// The usage type follows RDS: for a Single-AZ instance and RDS:Multi-AZ- for a
// Multi-AZ one.
const AWS_DATABASE_STORAGE: Record<string, [string, string]> = {
  gp2: ["General Purpose", "GP2-Storage"],
  gp3: ["General Purpose-GP3", "GP3-Storage"],
  io1: ["Provisioned IOPS", "PIOPS-Storage"],
  io2: ["Provisioned IOPS-IO2", "PIOPS-Storage-IO2"],
  standard: ["Magnetic", "StorageUsage"],
};
const AWS_ENGINE: Record<string, string> = {
  mysql: "MySQL",
  postgres: "PostgreSQL",
  postgresql: "PostgreSQL",
  mariadb: "MariaDB",
};
const AWS_BALANCER: Record<string, string> = {
  application: "Load Balancer-Application",
  network: "Load Balancer-Network",
  gateway: "Load Balancer-Gateway",
  classic: "Load Balancer",
};

function awsLookup({ service, sku, region, variant }: LiveRequest): AwsLookup {
  const regional = (get: Get) =>
    get("regioncode") === region && get("locationtype") === "AWS Region";
  if (service === "compute") {
    const os = variant || "linux";
    if (os !== "linux" && os !== "windows") throw unsupported("this compute variant");
    return {
      offer: "AmazonEC2",
      want: {
        needle: sku,
        test: (get) =>
          get("instancetype") === sku &&
          get("operatingsystem")?.toLowerCase() === os &&
          get("tenancy") === "Shared" &&
          get("capacitystatus") === "Used" &&
          get("productfamily") === "Compute Instance" &&
          get("preinstalledsw") === "NA" &&
          get("unit") === "Hrs" &&
          get("regioncode") === region &&
          /^RunInstances(?::0002)?$/.test(get("operation") ?? ""),
      },
    };
  }
  if (service === "storage" && variant.startsWith(DATABASE_STORAGE)) {
    // A database's storage has its own published rate. The EBS rate is never used for it.
    const rest = variant.slice(DATABASE_STORAGE.length);
    // A Multi-AZ instance's storage is published as its own row and is never
    // priced from the Single-AZ one.
    const multi = rest.endsWith(DATABASE_MULTI_AZ);
    const name = multi ? rest.slice(0, -DATABASE_MULTI_AZ.length) : rest;
    const engine = AWS_ENGINE[name.toLowerCase()];
    if (!engine) throw unsupported("database engine " + (name || "default"));
    if (!Object.hasOwn(AWS_DATABASE_STORAGE, sku))
      throw unsupported("database storage type " + sku);
    const [volume, kind] = AWS_DATABASE_STORAGE[sku];
    const deployment = multi ? "Multi-AZ" : "Single-AZ";
    const suffix = "RDS:" + (multi ? "Multi-AZ-" : "") + kind;
    const type = usage(suffix);
    return {
      offer: "AmazonRDS",
      want: {
        needle: suffix,
        note:
          "RDS " +
          deployment +
          " stored capacity for the engine. Provisioned IOPS, throughput and backups are excluded.",
        test: (get) =>
          get("productfamily") === "Database Storage" &&
          get("volumetype") === volume &&
          get("databaseengine") === engine &&
          get("deploymentoption") === deployment &&
          get("unit") === "GB-Mo" &&
          regional(get) &&
          type.test(get("usagetype") ?? ""),
      },
    };
  }
  if (service === "storage" && Object.hasOwn(AWS_BLOCK, sku)) {
    const type = usage("EBS:VolumeUsage" + AWS_BLOCK[sku]);
    return {
      offer: "AmazonEC2",
      want: {
        needle: "EBS:VolumeUsage",
        note: "EBS capacity only. Provisioned IOPS, throughput and snapshots are excluded.",
        test: (get) =>
          get("productfamily") === "Storage" &&
          get("volumeapiname") === sku &&
          /^GB-(?:Mo|month)$/.test(get("unit") ?? "") &&
          regional(get) &&
          type.test(get("usagetype") ?? ""),
      },
    };
  }
  if (service === "storage" && Object.hasOwn(AWS_OBJECT, sku)) {
    const type = usage(AWS_OBJECT[sku]);
    return {
      offer: "AmazonS3",
      want: {
        needle: AWS_OBJECT[sku],
        note: "S3 stored capacity only. Requests, retrieval and minimum-duration charges are excluded.",
        test: (get) =>
          get("productfamily") === "Storage" &&
          get("unit") === "GB-Mo" &&
          regional(get) &&
          type.test(get("usagetype") ?? ""),
      },
    };
  }
  if (service === "database") {
    const engine = AWS_ENGINE[variant.toLowerCase()];
    if (!engine) throw unsupported("database engine " + (variant || "default"));
    const type = usage("InstanceUsage:" + sku);
    return {
      offer: "AmazonRDS",
      want: {
        needle: sku,
        note: "Single-AZ instance hours for a license-free engine. Storage is priced separately.",
        test: (get) =>
          get("productfamily") === "Database Instance" &&
          get("instancetype") === sku &&
          get("databaseengine") === engine &&
          get("deploymentoption") === "Single-AZ" &&
          !get("deploymentmodel") &&
          get("unit") === "Hrs" &&
          regional(get) &&
          type.test(get("usagetype") ?? ""),
      },
    };
  }
  if (service === "nat-gateway" || (service === "component" && sku === "NAT_DATA_GB")) {
    const hours = service === "nat-gateway";
    const type = usage(hours ? "NatGateway-Hours" : "NatGateway-Bytes");
    return {
      offer: "AmazonEC2",
      want: {
        needle: "NatGateway-",
        test: (get) =>
          get("productfamily") === "NAT Gateway" &&
          get("operation") === "NatGateway" &&
          get("unit") === (hours ? "Hrs" : "GB") &&
          regional(get) &&
          type.test(get("usagetype") ?? ""),
      },
    };
  }
  if (service === "load-balancer") {
    const family = AWS_BALANCER[sku.toLowerCase()];
    if (!family) throw unsupported("load balancer type " + sku);
    const type = usage("LoadBalancerUsage");
    return {
      offer: "AWSELB",
      want: {
        needle: "LoadBalancerUsage",
        test: (get) =>
          get("productfamily") === family &&
          get("unit") === "Hrs" &&
          regional(get) &&
          type.test(get("usagetype") ?? ""),
      },
    };
  }
  if (service === "kubernetes" && sku === "standard") {
    const type = usage("AmazonEKS-Hours:perCluster");
    return {
      offer: "AmazonEKS",
      want: {
        needle: "AmazonEKS-Hours:perCluster",
        note: "Standard-support control plane hours. Extended support is excluded.",
        test: (get) =>
          get("operation") === "CreateOperation" &&
          /^hours$/i.test(get("unit") ?? "") &&
          regional(get) &&
          type.test(get("usagetype") ?? ""),
      },
    };
  }
  if (service === "component" && sku === "EGRESS_GB") {
    const type = usage("DataTransfer-Out-Bytes");
    return {
      offer: "AWSDataTransfer",
      want: {
        needle: "DataTransfer-Out-Bytes",
        note: "Published regional internet egress tiers. The account-wide free allowance is not applied.",
        test: (get) =>
          get("transfertype") === "AWS Outbound" &&
          get("fromregioncode") === region &&
          get("tolocation") === "External" &&
          get("unit") === "GB" &&
          type.test(get("usagetype") ?? ""),
      },
    };
  }
  throw unsupported("aws " + service + " " + sku);
}

async function awsScan(offer: string, region: string, wants: Want[], signal: AbortSignal) {
  const res = await request(
    AWS_PRICING_SOURCE_URL + "/" + offer + "/current/" + region + "/index.csv",
    signal,
  );
  if (!res.body) throw Error();
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let rest = "",
    bytes = 0;
  let columns: string[] = [];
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
        const hits = wants.filter((want) => line.includes(want.needle));
        if (!hits.length) continue;
        const fields = parseCsvLine(line);
        const get: Get = (name) => fields[columns.indexOf(name)];
        if (get("termtype") !== "OnDemand" || get("currency") !== "USD") continue;
        for (const want of hits) {
          if (!want.test(get)) continue;
          const [from, to, price] = [get("startingrange"), get("endingrange"), get("priceperunit")];
          if (
            !/^\d+(?:\.\d+)?$/.test(price ?? "") ||
            !/^\d+$/.test(from ?? "") ||
            !/^(?:\d+|Inf)$/.test(to ?? "")
          )
            throw new Unavailable(missing);
          want.tiers.push({
            from: Number(from),
            to: to === "Inf" ? Infinity : Number(to),
            price: Number(price),
            asOf: get("effectivedate") ?? "",
          });
        }
      }
      if (done) break;
    }
    if (!columns.length) throw Error();
  } finally {
    await reader.cancel();
  }
}

// ---------------------------------------------------------------------------
// Azure Retail Prices. One narrow filtered query per lookup. A paginated
// answer is treated as ambiguous rather than followed.
// ---------------------------------------------------------------------------

type AzureItem = {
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
};
type AzureLookup = {
  filter: string;
  unit: string;
  test: (row: AzureItem) => boolean;
  note?: string;
  /** Converts the published schedule, for example a per-disk price to a per-GB one. */
  adjust?: (tiers: Tier[]) => Tier[];
};
// Managed disk size steps in GiB and their tier numbers. Sizes are published
// product structure, not prices.
const AZURE_DISK_STEPS: [number, number][] = [
  [4, 1],
  [8, 2],
  [16, 3],
  [32, 4],
  [64, 6],
  [128, 10],
  [256, 15],
  [512, 20],
  [1024, 30],
  [2048, 40],
  [4096, 50],
  [8192, 60],
  [16384, 70],
  [32767, 80],
];
const AZURE_DISK: Record<string, [string, string]> = {
  Premium_LRS: ["P", "Premium SSD Managed Disks"],
  StandardSSD_LRS: ["E", "Standard SSD Managed Disks"],
  Standard_LRS: ["S", "Standard HDD Managed Disks"],
};
const AZURE_BLOB = new Set(["Hot", "Cool", "Cold", "Archive"]);

function azureLookup({ service, sku, region, variant, quantity }: LiveRequest): AzureLookup {
  const where = (serviceName: string, armRegion: string, rest: string) =>
    "serviceName eq '" +
    serviceName +
    "' and armRegionName eq '" +
    armRegion +
    "' and priceType eq 'Consumption' and " +
    rest;
  if (service === "compute") {
    const os = variant || "linux";
    if (os !== "linux" && os !== "windows") throw unsupported("this compute variant");
    return {
      filter: where("Virtual Machines", region, "armSkuName eq '" + sku + "'"),
      unit: "1 Hour",
      test: (row) =>
        row.armSkuName === sku &&
        !/spot|low priority|promo|red hat|suse|sql/i.test(
          [row.productName, row.meterName, row.skuName].join(" "),
        ) &&
        /windows/i.test(row.productName) === (os === "windows"),
    };
  }
  if (service === "storage" && variant.startsWith(DATABASE_STORAGE))
    throw unsupported("azure database storage");
  if (service === "storage" && Object.hasOwn(AZURE_DISK, sku)) {
    const size = quantity ?? 0;
    // Standard HDD disks start at S4 (32 GiB). The SSD families start at tier 1.
    const smallest = sku === "Standard_LRS" ? 4 : 1;
    const step = AZURE_DISK_STEPS.find(
      ([gib, tier]) => size > 0 && size <= gib && tier >= smallest,
    );
    if (!step) throw unsupported("a managed disk without a size from 1 to 32767 GiB");
    const [letter, product] = AZURE_DISK[sku];
    const meter = letter + step[1] + " LRS Disk";
    return {
      filter: where("Storage", region, "meterName eq '" + meter + "'"),
      unit: "1/Month",
      test: (row) => row.productName === product && row.meterName === meter,
      note:
        "Billed as managed disk tier " +
        letter +
        step[1] +
        " (" +
        step[0] +
        " GiB, LRS). Transactions and bursting are excluded.",
      // The meter is one whole disk per month. Express it per provisioned GB.
      adjust: (tiers) => tiers.map((t) => ({ ...t, price: t.price / size })),
    };
  }
  if (service === "storage" && AZURE_BLOB.has(sku)) {
    const meter = sku + " LRS Data Stored";
    return {
      filter: where("Storage", region, "meterName eq '" + meter + "'"),
      unit: "1 GB/Month",
      test: (row) => row.productName === "General Block Blob v2" && row.meterName === meter,
      note: "Block blob stored capacity with LRS redundancy. Operations and retrieval are excluded.",
    };
  }
  if (service === "nat-gateway" || (service === "component" && sku === "NAT_DATA_GB")) {
    const meter = service === "nat-gateway" ? "Standard Gateway" : "Standard Data Processed";
    return {
      filter: where("NAT Gateway", "Global", "meterName eq '" + meter + "'"),
      unit: service === "nat-gateway" ? "1 Hour" : "1 GB",
      test: (row) => row.productName === "NAT Gateway" && row.meterName === meter,
      note: "Azure publishes this Standard NAT Gateway meter globally.",
    };
  }
  if (service === "load-balancer") {
    if (sku.toLowerCase() === "application")
      return {
        filter: where("Application Gateway", region, "meterName eq 'Standard Fixed Cost'"),
        unit: "1/Hour",
        test: (row) => row.productName === "Application Gateway Standard v2",
        note: "Application Gateway Standard v2 fixed cost. Capacity units are excluded.",
      };
    const meter = "Standard Included LB Rules and Outbound Rules";
    return {
      filter: where("Load Balancer", "Global", "meterName eq '" + meter + "'"),
      unit: "1 Hour",
      test: (row) => row.productName === "Load Balancer" && row.meterName === meter,
      note: "Standard Load Balancer with up to five rules, published globally. Data processing is excluded.",
    };
  }
  if (service === "kubernetes" && sku === "standard")
    return {
      filter: where("Azure Kubernetes Service", region, "meterName eq 'Standard Uptime SLA'"),
      unit: "1 Hour",
      test: (row) => row.productName === "Azure Kubernetes Service",
      note: "AKS Standard tier control plane hours.",
    };
  if (service === "component" && sku === "EGRESS_GB")
    return {
      filter: where("Bandwidth", region, "meterName eq 'Standard Data Transfer Out'"),
      unit: "1 GB",
      test: (row) => row.productName === "Rtn Preference: MGN",
      note: "Published internet egress tiers via the Microsoft network. The account-wide free allowance is not applied.",
      // The schedule starts with the monthly free allowance. Charge those units at
      // the first paid rate so both providers are estimated the same way.
      adjust: (tiers) => {
        const sorted = [...tiers].sort((a, b) => a.from - b.from);
        if (!sorted.length || sorted[0].from !== 0 || sorted[0].price !== 0) return sorted;
        // Only the free allowance was published, so there is no paid rate to charge.
        if (sorted.length < 2) throw new Unavailable(missing);
        return [{ ...sorted[1], from: 0 }, ...sorted.slice(2)];
      },
    };
  throw unsupported("azure " + service + " " + sku);
}

async function azure(req: LiveRequest, signal: AbortSignal) {
  const lookup = azureLookup(req);
  const serviceName = /serviceName eq '([^']*)'/.exec(lookup.filter)![1];
  const armRegion = /armRegionName eq '([^']*)'/.exec(lookup.filter)![1];
  const data = await page<{ Items: AzureItem[]; NextPageLink?: string }>(
    AZURE_PRICING_SOURCE_URL + "?" + new URLSearchParams({ $filter: lookup.filter }).toString(),
    signal,
  );
  if (data.NextPageLink || !Array.isArray(data.Items)) throw new Unavailable(missing);
  const tiers: Tier[] = [];
  for (const row of data.Items) {
    if (
      row.armRegionName !== armRegion ||
      row.serviceName !== serviceName ||
      row.type !== "Consumption" ||
      row.currencyCode !== "USD" ||
      row.unitOfMeasure !== lookup.unit ||
      !row.productName ||
      !row.meterName ||
      !lookup.test(row)
    )
      continue;
    if (typeof row.retailPrice !== "number" || typeof row.tierMinimumUnits !== "number")
      throw new Unavailable(missing);
    tiers.push({
      from: row.tierMinimumUnits,
      price: row.retailPrice,
      asOf: row.effectiveStartDate,
    });
  }
  if (!lookup.adjust) return schedule(tiers, lookup.note);
  // Check the published rows first, so an adjustment cannot drop a duplicate unseen.
  schedule(tiers);
  return schedule(lookup.adjust(tiers), lookup.note);
}

async function gcp({ service, sku, region, variant }: LiveRequest, signal: AbortSignal) {
  if (service !== "compute") throw unsupported("gcp " + service + " " + sku);
  const apiKey = process.env.GCP_PRICING_API_KEY?.trim();
  if (!apiKey)
    throw new Unavailable("Set a restricted GCP_PRICING_API_KEY locally or supply local rates.");
  const machines = JSON.parse(readMapping("machines.json")) as Record<string, MachineDefinition>;
  if ((variant || "linux") !== "linux" || !Object.hasOwn(machines, sku))
    throw new Unavailable(missing);
  const required = machineComponents(sku, machines[sku]);
  const rules = parseCatalogMappings(readMapping("mapping.csv"));
  const seen = new Set<string>();
  const matches = new Map<string, Tier>();
  let token = "";
  do {
    if (seen.has(token) || seen.size >= 300) throw Error();
    seen.add(token);
    const query = new URLSearchParams({ currencyCode: "USD", pageSize: "1000" });
    if (token) query.set("pageToken", token);
    const data = await page<{ skus: CatalogSku[]; nextPageToken?: string }>(
      GCP_PRICING_SOURCE_URL + "/6F81-5844-456A/skus?" + query.toString(),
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
      matches.set(id, {
        from: 0,
        price: catalogRate(item, unit),
        asOf: item.pricingInfo.at(-1)!.effectiveTime,
      });
    }
    token = data.nextPageToken ?? "";
    if (typeof token !== "string" || token.length > 4096) throw Error();
  } while (token);
  if (matches.size !== required.length) throw new Unavailable(missing);
  // Validate each component, then compose one whole-machine hourly rate.
  const parts = required.map(([id, n]) => ({ quote: schedule([matches.get(id)!])!, n }));
  const dates = parts.map((part) => part.quote.as_of);
  const price = parts.reduce((sum, part) => sum + part.quote.price * part.n, 0);
  return {
    price,
    // Every component needs a usable date for the composed machine to have one.
    as_of: dates.some((date) => date === null) ? null : (dates as string[]).sort()[0],
    bands: [{ from: 0, price }],
  };
}

/**
 * Coordinates live lookups. Identical concurrent lookups share one unresolved
 * promise and lookups for one AWS regional file share one pass. Completed
 * prices are never retained.
 */
export class LiveRequests {
  private pending = new Map<string, Promise<Quote>>();
  private batches = new Map<string, { wants: Want[]; done: Promise<void> }>();
  private active = 0;
  private waiting: (() => void)[] = [];

  private async slot<T>(run: () => Promise<T>): Promise<T> {
    if (this.active >= LIVE_CONNECTIONS)
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    else this.active++;
    try {
      return await run();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    }
  }

  private async guarded<T>(provider: CloudProvider, run: (signal: AbortSignal) => Promise<T>) {
    const signal = AbortSignal.timeout(LIVE_TIMEOUT_MS[provider]);
    try {
      return await run(signal);
    } catch (error) {
      if (error instanceof Unavailable) throw error;
      throw new Unavailable(
        signal.aborted || (error instanceof Error && error.name === "TimeoutError")
          ? "Provider timeout. Retry or use local rates."
          : "Provider offline or invalid response. Retry or use local rates.",
      );
    }
  }

  private async aws(req: LiveRequest): Promise<Quote | undefined> {
    const { offer, want: spec } = awsLookup(req);
    const want: Want = { ...spec, tiers: [] };
    const key = offer + "/" + req.region;
    let batch = this.batches.get(key);
    if (!batch) {
      const wants: Want[] = [];
      batch = {
        wants,
        done: (async () => {
          // Lookups that arrive while waiting join this pass over the file.
          await new Promise((resolve) => setTimeout(resolve, BATCH_WINDOW_MS));
          await this.slot(() => {
            this.batches.delete(key);
            return this.guarded("aws", (signal) => awsScan(offer, req.region, wants, signal));
          });
        })(),
      };
      this.batches.set(key, batch);
    }
    batch.wants.push(want);
    await batch.done;
    return schedule(want.tiers, want.note);
  }

  async quote(req: LiveRequest): Promise<Quote> {
    if (
      !/^[A-Za-z0-9_.-]{1,120}$/.test(req.sku) ||
      !/^[a-z0-9-]{1,48}$/.test(req.region) ||
      !/^[A-Za-z0-9_.:-]{0,100}$/.test(req.variant) ||
      (req.quantity !== undefined && !(Number.isFinite(req.quantity) && req.quantity >= 0))
    )
      throw new Unavailable(missing);
    const key = JSON.stringify([
      req.provider,
      req.service,
      req.sku,
      req.region,
      req.variant.toLowerCase(),
      // Only size-dependent meters need a separate lookup per quantity.
      req.provider === "azure" && req.service === "storage" && Object.hasOwn(AZURE_DISK, req.sku)
        ? req.quantity
        : 0,
    ]);
    const existing = this.pending.get(key);
    if (existing) return existing;
    if (this.pending.size >= LIVE_QUEUE)
      throw new Unavailable(
        "Live request limit reached. Estimate a smaller inventory or supply local rates.",
      );
    const promise = (async () => {
      const result =
        req.provider === "aws"
          ? await this.aws(req)
          : await this.slot(() =>
              this.guarded(req.provider, (signal) =>
                req.provider === "azure" ? azure(req, signal) : gcp(req, signal),
              ),
            );
      if (!result) throw new Unavailable(missing);
      return result;
    })();
    this.pending.set(key, promise);
    try {
      return await promise;
    } finally {
      this.pending.delete(key);
    }
  }
}
