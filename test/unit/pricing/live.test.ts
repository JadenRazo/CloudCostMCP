import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PricingEngine } from "../../../src/pricing/pricing-engine.js";
import { PricingCache } from "../../../src/pricing/cache.js";
import { CostEngine } from "../../../src/calculator/cost-engine.js";
import { bandCost, LIVE_CONNECTIONS } from "../../../src/pricing/live.js";
import { DEFAULT_CONFIG } from "../../../src/types/config.js";
import { logger } from "../../../src/logger.js";
import type { ParsedResource } from "../../../src/types/resources.js";

// Every response here is synthetic. Prices are small integers chosen so the
// arithmetic is obvious, and no provider data is copied.

const COLUMNS = [
  "SKU",
  "TermType",
  "EffectiveDate",
  "StartingRange",
  "EndingRange",
  "Unit",
  "PricePerUnit",
  "Currency",
  "Product Family",
  "Location Type",
  "Instance Type",
  "Tenancy",
  "Operating System",
  "usageType",
  "operation",
  "CapacityStatus",
  "Pre Installed S/W",
  "Region Code",
  "Volume API Name",
  "Volume Type",
  "Database Engine",
  "Deployment Option",
  "Deployment Model",
  "Transfer Type",
  "From Region Code",
  "To Location",
] as const;
type Row = Partial<Record<(typeof COLUMNS)[number], string>>;
const base: Row = {
  SKU: "SYNTH",
  TermType: "OnDemand",
  EffectiveDate: "2026-01-01",
  StartingRange: "0",
  EndingRange: "Inf",
  Currency: "USD",
  "Location Type": "AWS Region",
  "Region Code": "eu-west-2",
};
function csv(rows: Row[]) {
  const quote = (value = "") => '"' + value + '"';
  return [
    '"FormatVersion","v1.0"',
    '"Disclaimer","synthetic test fixture"',
    COLUMNS.map((c) => quote(c)).join(","),
    ...rows.map((row) => COLUMNS.map((c) => quote({ ...base, ...row }[c])).join(",")),
    "",
  ].join("\n");
}
const vmRow = (type: string, price: string, extra: Row = {}): Row => ({
  "Product Family": "Compute Instance",
  "Instance Type": type,
  Tenancy: "Shared",
  "Operating System": "Linux",
  CapacityStatus: "Used",
  "Pre Installed S/W": "NA",
  Unit: "Hrs",
  operation: "RunInstances",
  usageType: "EUW2-BoxUsage:" + type,
  PricePerUnit: price,
  ...extra,
});
const ec2 = csv([
  vmRow("t3.micro", "2"),
  vmRow("t3.micro", "99", { Tenancy: "Dedicated" }),
  vmRow("t3.micro", "98", { "Region Code": "us-east-1" }),
  vmRow("t3.micro", "97", { TermType: "Reserved" }),
  vmRow("m5.large", "5"),
  {
    "Product Family": "Storage",
    "Volume API Name": "gp3",
    Unit: "GB-Mo",
    usageType: "EUW2-EBS:VolumeUsage.gp3",
    PricePerUnit: "0.5",
  },
  {
    "Product Family": "Storage",
    "Volume API Name": "gp3",
    Unit: "GB-Mo",
    usageType: "EUW2-EBS:VolumeUsage.MULTI_AZ_1.gp3",
    PricePerUnit: "96",
  },
  {
    "Product Family": "Storage",
    "Volume API Name": "io1",
    Unit: "GB-Mo",
    usageType: "EUW2-EBS:VolumeUsage.piops",
    PricePerUnit: "0.25",
  },
  {
    "Product Family": "NAT Gateway",
    Unit: "Hrs",
    operation: "NatGateway",
    usageType: "EUW2-NatGateway-Hours",
    PricePerUnit: "3",
  },
  {
    "Product Family": "NAT Gateway",
    Unit: "Hrs",
    operation: "RegionalNatGateway",
    usageType: "EUW2-RegionalNatGateway-Hours",
    PricePerUnit: "95",
  },
  {
    "Product Family": "NAT Gateway",
    Unit: "GB",
    operation: "NatGateway",
    usageType: "EUW2-NatGateway-Bytes",
    PricePerUnit: "0.125",
  },
]);
const offers: Record<string, string> = {
  AmazonEC2: ec2,
  AmazonS3: csv(
    [
      ["0", "51200", "4"],
      ["51200", "512000", "3"],
      ["512000", "Inf", "2"],
    ]
      .map(([from, to, price]) => ({
        "Product Family": "Storage",
        Unit: "GB-Mo",
        usageType: "EUW2-TimedStorage-ByteHrs",
        StartingRange: from,
        EndingRange: to,
        PricePerUnit: price,
      }))
      .concat([
        {
          "Product Family": "Storage",
          Unit: "GB-Mo",
          usageType: "Tables-TimedStorage-ByteHrs",
          PricePerUnit: "94",
        },
      ]),
  ),
  AmazonRDS: csv([
    {
      "Product Family": "Database Instance",
      "Instance Type": "db.t3.micro",
      "Database Engine": "PostgreSQL",
      "Deployment Option": "Single-AZ",
      Unit: "Hrs",
      usageType: "EUW2-InstanceUsage:db.t3.micro",
      PricePerUnit: "6",
    },
    {
      "Product Family": "Database Instance",
      "Instance Type": "db.t3.micro",
      "Database Engine": "PostgreSQL",
      "Deployment Option": "Multi-AZ",
      Unit: "Hrs",
      usageType: "EUW2-Multi-AZUsage:db.t3.micro",
      PricePerUnit: "93",
    },
    {
      "Product Family": "Database Instance",
      "Instance Type": "db.t3.micro",
      "Database Engine": "MySQL",
      "Deployment Option": "Single-AZ",
      Unit: "Hrs",
      usageType: "EUW2-InstanceUsage:db.t3.micro",
      PricePerUnit: "4",
    },
    {
      "Product Family": "Database Storage",
      "Volume Type": "General Purpose-GP3",
      "Database Engine": "PostgreSQL",
      "Deployment Option": "Single-AZ",
      Unit: "GB-Mo",
      usageType: "EUW2-RDS:GP3-Storage",
      PricePerUnit: "0.25",
    },
    {
      "Product Family": "Database Storage",
      "Volume Type": "General Purpose-GP3",
      "Database Engine": "Any",
      "Deployment Option": "Single-AZ",
      Unit: "GB-Mo",
      usageType: "EUW2-RDS:GP3-Storage",
      PricePerUnit: "92",
    },
    {
      "Product Family": "Database Storage",
      "Volume Type": "General Purpose-GP3",
      "Database Engine": "PostgreSQL",
      "Deployment Option": "Multi-AZ",
      Unit: "GB-Mo",
      usageType: "EUW2-RDS:Multi-AZ-GP3-Storage",
      PricePerUnit: "91",
    },
    {
      "Product Family": "Database Storage",
      "Volume Type": "General Purpose",
      "Database Engine": "PostgreSQL",
      "Deployment Option": "Single-AZ",
      Unit: "GB-Mo",
      usageType: "EUW2-RDS:GP2-Storage",
      PricePerUnit: "0.75",
    },
    // Each row below shares a usage type with a real answer and differs in one
    // other column, so a lookup that stops checking that column turns ambiguous.
    {
      "Product Family": "Database Storage",
      "Volume Type": "General Purpose-GP3",
      "Database Engine": "PostgreSQL",
      "Deployment Option": "Multi-AZ (readable standbys)",
      Unit: "GB-Mo",
      usageType: "EUW2-RDS:GP3-Storage",
      PricePerUnit: "90",
    },
    {
      "Product Family": "Database Storage",
      "Volume Type": "Provisioned IOPS",
      "Database Engine": "PostgreSQL",
      "Deployment Option": "Single-AZ",
      Unit: "GB-Mo",
      usageType: "EUW2-RDS:GP3-Storage",
      PricePerUnit: "89",
    },
    {
      "Product Family": "Database Storage",
      "Volume Type": "General Purpose-GP3",
      "Database Engine": "PostgreSQL",
      "Deployment Option": "Single-AZ",
      Unit: "GB-Mo",
      usageType: "EUW2-RDS:Multi-AZ-GP3-Storage",
      PricePerUnit: "88",
    },
    {
      "Product Family": "Database Storage",
      "Volume Type": "General Purpose-GP3",
      "Database Engine": "Any",
      "Deployment Option": "Multi-AZ",
      Unit: "GB-Mo",
      usageType: "EUW2-RDS:Multi-AZ-GP3-Storage",
      PricePerUnit: "87",
    },
    // The usage type must match whole, not merely contain the one asked for.
    {
      "Product Family": "Database Storage",
      "Volume Type": "General Purpose-GP3",
      "Database Engine": "PostgreSQL",
      "Deployment Option": "Single-AZ",
      Unit: "GB-Mo",
      usageType: "EUW2-RDS:GP3-Storage-Other",
      PricePerUnit: "86",
    },
    {
      "Product Family": "Database Storage",
      "Volume Type": "General Purpose-GP3",
      "Database Engine": "PostgreSQL",
      "Deployment Option": "Multi-AZ",
      Unit: "GB-Mo",
      usageType: "EUW2-RDS:Multi-AZ-GP3-Storage-Other",
      PricePerUnit: "85",
    },
    // us-east-1 usage types carry no region prefix.
    {
      "Product Family": "Database Storage",
      "Volume Type": "General Purpose-GP3",
      "Database Engine": "MySQL",
      "Deployment Option": "Single-AZ",
      Unit: "GB-Mo",
      usageType: "RDS:GP3-Storage",
      "Region Code": "us-east-1",
      PricePerUnit: "0.125",
    },
    {
      "Product Family": "Database Storage",
      "Volume Type": "General Purpose-GP3",
      "Database Engine": "MySQL",
      "Deployment Option": "Multi-AZ",
      Unit: "GB-Mo",
      usageType: "RDS:Multi-AZ-GP3-Storage",
      "Region Code": "us-east-1",
      PricePerUnit: "0.375",
    },
  ]),
  AWSELB: csv([
    {
      "Product Family": "Load Balancer-Application",
      Unit: "Hrs",
      usageType: "EUW2-LoadBalancerUsage",
      PricePerUnit: "1",
    },
    {
      "Product Family": "Load Balancer-Application",
      Unit: "Hrs",
      usageType: "TS-LoadBalancerUsage",
      PricePerUnit: "92",
    },
    {
      "Product Family": "Load Balancer-Application",
      Unit: "Hrs",
      usageType: "EUW2-Outposts-LoadBalancerUsage",
      "Location Type": "AWS Outposts",
      PricePerUnit: "91",
    },
    {
      "Product Family": "Load Balancer-Network",
      Unit: "Hrs",
      usageType: "EUW2-LoadBalancerUsage",
      PricePerUnit: "8",
    },
  ]),
  AmazonEKS: csv([
    {
      Unit: "Hours",
      operation: "CreateOperation",
      usageType: "EUW2-AmazonEKS-Hours:perCluster",
      PricePerUnit: "0.5",
    },
    {
      Unit: "hours",
      operation: "ExtendedSupport",
      usageType: "EUW2-AmazonEKS-Hours:extendedSupport",
      PricePerUnit: "90",
    },
  ]),
  AWSDataTransfer: csv(
    [
      ["0", "10240", "0.5"],
      ["10240", "Inf", "0.25"],
    ]
      .map(([from, to, price]) => ({
        "Transfer Type": "AWS Outbound",
        "From Region Code": "eu-west-2",
        "To Location": "External",
        "Region Code": "",
        "Location Type": "",
        Unit: "GB",
        usageType: "EUW2-DataTransfer-Out-Bytes",
        StartingRange: from,
        EndingRange: to,
        PricePerUnit: price,
      }))
      .concat([
        {
          "Transfer Type": "AWS Outbound",
          "From Region Code": "",
          "To Location": "External",
          Unit: "GB",
          usageType: "Global-DataTransfer-Out-Bytes",
          StartingRange: "0",
          EndingRange: "100",
          PricePerUnit: "0",
        },
      ]),
  ),
};

type AzureRow = Record<string, string | number>;
const azureRow = (row: AzureRow): AzureRow => ({
  armRegionName: "uksouth",
  armSkuName: "",
  type: "Consumption",
  currencyCode: "USD",
  unitOfMeasure: "1 Hour",
  tierMinimumUnits: 0,
  skuName: "Synthetic",
  effectiveStartDate: "2026-01-01T00:00:00Z",
  ...row,
});
const azureRows: AzureRow[] = [
  azureRow({
    serviceName: "Virtual Machines",
    armSkuName: "Standard_B1s",
    productName: "Virtual Machines BS Series",
    meterName: "B1s",
    retailPrice: 2,
  }),
  azureRow({
    serviceName: "Virtual Machines",
    armSkuName: "Standard_B1s",
    productName: "Virtual Machines BS Series",
    meterName: "B1s Spot",
    retailPrice: 89,
  }),
  azureRow({
    serviceName: "Virtual Machines",
    armSkuName: "Standard_B1s",
    productName: "Virtual Machines BS Series Windows",
    meterName: "B1s",
    retailPrice: 3,
  }),
  azureRow({
    serviceName: "Storage",
    productName: "Premium SSD Managed Disks",
    meterName: "P10 LRS Disk",
    unitOfMeasure: "1/Month",
    retailPrice: 16,
  }),
  azureRow({
    serviceName: "Storage",
    productName: "Premium Page Blob",
    meterName: "P10 LRS Disk",
    unitOfMeasure: "1/Month",
    retailPrice: 88,
  }),
  azureRow({
    serviceName: "Storage",
    productName: "Standard HDD Managed Disks",
    meterName: "S4 LRS Disk",
    unitOfMeasure: "1/Month",
    retailPrice: 8,
  }),
  azureRow({
    serviceName: "Storage",
    productName: "General Block Blob v2",
    meterName: "Hot LRS Data Stored",
    unitOfMeasure: "1 GB/Month",
    retailPrice: 4,
  }),
  azureRow({
    serviceName: "Storage",
    productName: "General Block Blob v2",
    meterName: "Hot LRS Data Stored",
    unitOfMeasure: "1 GB/Month",
    tierMinimumUnits: 51200,
    retailPrice: 3,
  }),
  azureRow({
    serviceName: "Storage",
    productName: "Blob Storage",
    meterName: "Hot LRS Data Stored",
    unitOfMeasure: "1 GB/Month",
    retailPrice: 87,
  }),
  azureRow({
    serviceName: "NAT Gateway",
    armRegionName: "Global",
    productName: "NAT Gateway",
    meterName: "Standard Gateway",
    retailPrice: 3,
  }),
  azureRow({
    serviceName: "NAT Gateway",
    armRegionName: "Global",
    productName: "NAT Gateway",
    meterName: "Standard Data Processed",
    unitOfMeasure: "1 GB",
    retailPrice: 0.125,
  }),
  azureRow({
    serviceName: "Load Balancer",
    armRegionName: "Global",
    productName: "Load Balancer",
    meterName: "Standard Included LB Rules and Outbound Rules",
    retailPrice: 8,
  }),
  azureRow({
    serviceName: "Application Gateway",
    productName: "Application Gateway Standard v2",
    meterName: "Standard Fixed Cost",
    unitOfMeasure: "1/Hour",
    retailPrice: 1,
  }),
  azureRow({
    serviceName: "Azure Kubernetes Service",
    productName: "Azure Kubernetes Service",
    meterName: "Standard Uptime SLA",
    retailPrice: 0.5,
  }),
  azureRow({
    serviceName: "Bandwidth",
    productName: "Rtn Preference: MGN",
    meterName: "Standard Data Transfer Out",
    unitOfMeasure: "1 GB",
    retailPrice: 0,
  }),
  azureRow({
    serviceName: "Bandwidth",
    productName: "Rtn Preference: MGN",
    meterName: "Standard Data Transfer Out",
    unitOfMeasure: "1 GB",
    tierMinimumUnits: 100,
    retailPrice: 0.5,
  }),
  azureRow({
    serviceName: "Bandwidth",
    productName: "Rtn Preference: MGN",
    meterName: "Standard Data Transfer Out",
    unitOfMeasure: "1 GB",
    tierMinimumUnits: 10100,
    retailPrice: 0.25,
  }),
  azureRow({
    serviceName: "Bandwidth",
    productName: "Bandwidth - Routing Preference: Internet",
    meterName: "Standard Data Transfer Out",
    unitOfMeasure: "1 GB",
    retailPrice: 86,
  }),
];
/** Applies the subset of OData the client sends: eq clauses joined by and. */
function azureAnswer(url: string) {
  const filter = new URL(url).searchParams.get("$filter") ?? "";
  const clauses = [...filter.matchAll(/(\w+) eq '([^']*)'/g)].map(([, k, v]) => [k, v]);
  return azureRows.filter((row) =>
    clauses.every(([k, v]) => (k === "priceType" ? row.type === v : row[k] === v)),
  );
}

let calls: string[] = [];
let inFlight = 0;
let peak = 0;
function stubProviders(delayMs = 0) {
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const url = String(input);
    calls.push(url);
    peak = Math.max(peak, ++inFlight);
    try {
      if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
      const offer = /\/aws\/(\w+)\/current\/([a-z0-9-]+)\/index\.csv$/.exec(url);
      if (offer)
        return new Response(offers[offer[1]] ?? "", { status: offers[offer[1]] ? 200 : 404 });
      if (url.startsWith("https://prices.azure.com/"))
        return Response.json({ Items: azureAnswer(url) });
      return new Response("", { status: 404 });
    } finally {
      inFlight--;
    }
  });
}
function engine(live = "aws,azure", channel: "cli" | "mcp" = "cli") {
  vi.stubEnv("CLOUDCOST_LIVE", live);
  return new PricingEngine(new PricingCache(""), DEFAULT_CONFIG, channel);
}
const resource = (type: string, attributes: Record<string, unknown>, id = type): ParsedResource =>
  ({
    id,
    type,
    name: id,
    provider: type.startsWith("azurerm") ? "azure" : "aws",
    region: type.startsWith("azurerm") ? "uksouth" : "eu-west-2",
    attributes,
    tags: {},
    source_file: "main.tf",
  }) as ParsedResource;

beforeEach(() => {
  calls = [];
  inFlight = 0;
  peak = 0;
  // No operator rows, so every price below comes from the stubbed provider.
  vi.stubEnv("CLOUDCOST_RATES_FILE", "");
  vi.stubEnv("CLOUDCOST_OFFLINE", "");
  vi.stubEnv("CLOUDCOST_MCP_DERIVED", "");
  stubProviders();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("bandCost", () => {
  const bands = [
    { from: 0, price: 4 },
    { from: 100, price: 3 },
    { from: 1000, price: 2 },
  ];
  it("charges each unit at its own band", () => {
    expect(bandCost(bands, 0)).toBe(0);
    expect(bandCost(bands, 100)).toBe(400);
    expect(bandCost(bands, 150)).toBe(400 + 150);
    expect(bandCost(bands, 1500)).toBe(400 + 2700 + 1000);
  });
  it("treats a flat rate as one band and keeps a zero rate at zero", () => {
    expect(bandCost([{ from: 0, price: 7 }], 3)).toBe(21);
    expect(bandCost([{ from: 0, price: 0 }], 3)).toBe(0);
  });
});

describe("AWS offer files", () => {
  it("picks the exact shared on-demand row and ignores other tenancy, term and region", async () => {
    const price = await engine().getProvider("aws").getComputePrice("t3.micro", "eu-west-2");
    expect(price.price_per_unit).toBe(2);
    expect(price.attributes.pricing_source).toBe("aws-live");
    expect(price.effective_date).toBe("2026-01-01T00:00:00.000Z");
  });

  it("serves compute, block storage and NAT lookups from one pass over the regional file", async () => {
    const aws = engine().getProvider("aws");
    const [vm, other, disk, piops, nat, natData] = await Promise.all([
      aws.getComputePrice("t3.micro", "eu-west-2"),
      aws.getComputePrice("m5.large", "eu-west-2"),
      aws.getStoragePrice("gp3", "eu-west-2", 50),
      aws.getStoragePrice("io1", "eu-west-2", 50),
      aws.getNatGatewayPrice("eu-west-2"),
      aws.getUsagePrice("NAT_DATA_GB", "eu-west-2", 100),
    ]);
    expect([vm, other, disk, piops, nat, natData].map((p) => p.price_per_unit)).toEqual([
      2, 5, 0.5, 0.25, 3, 0.125,
    ]);
    expect(calls).toHaveLength(1);
    expect(disk.attributes.assumption).toMatch(/capacity only/);
  });

  it("retains nothing: a later lookup reads the provider again", async () => {
    const aws = engine().getProvider("aws");
    await aws.getComputePrice("t3.micro", "eu-west-2");
    await aws.getComputePrice("t3.micro", "eu-west-2");
    expect(calls).toHaveLength(2);
  });

  it("averages S3 tiers over the stored quantity so quantity times price is the tiered cost", async () => {
    const aws = engine().getProvider("aws");
    const small = await aws.getStoragePrice("STANDARD", "eu-west-2", 100);
    expect(small.price_per_unit * 100).toBe(400);
    const large = await aws.getStoragePrice("STANDARD", "eu-west-2", 61200);
    expect(large.price_per_unit * 61200).toBeCloseTo(51200 * 4 + 10000 * 3, 6);
    expect(large.attributes.tiered).toBe("true");
  });

  it("matches the database engine and single-AZ deployment only", async () => {
    const aws = engine().getProvider("aws");
    expect(
      (await aws.getDatabasePrice("db.t3.micro", "eu-west-2", "postgres")).price_per_unit,
    ).toBe(6);
    expect((await aws.getDatabasePrice("db.t3.micro", "eu-west-2", "MySQL")).price_per_unit).toBe(
      4,
    );
    await expect(aws.getDatabasePrice("db.t3.micro", "eu-west-2", "oracle-ee")).rejects.toThrow(
      /does not cover database engine oracle-ee/,
    );
    await expect(aws.getDatabasePrice("db.r9.huge", "eu-west-2", "postgres")).rejects.toThrow(
      /No exact, unambiguous live rate/,
    );
  });

  it("prices database storage from the engine's own RDS storage row, never the EBS rate", async () => {
    const aws = engine().getProvider("aws");
    const use = { database: "postgres" };
    const gp3 = await aws.getStoragePrice("gp3", "eu-west-2", 20, use);
    expect(gp3.price_per_unit).toBe(0.25);
    expect(gp3.attributes.assumption).toMatch(/RDS Single-AZ stored capacity/);
    expect((await aws.getStoragePrice("gp2", "eu-west-2", 20, use)).price_per_unit).toBe(0.75);
    // The same storage type without a database is still the EBS volume rate.
    expect((await aws.getStoragePrice("gp3", "eu-west-2", 20)).price_per_unit).toBe(0.5);
    await expect(aws.getStoragePrice("st1", "eu-west-2", 20, use)).rejects.toThrow(
      /does not cover database storage type st1/,
    );
    await expect(
      aws.getStoragePrice("gp3", "eu-west-2", 20, { database: "oracle-ee" }),
    ).rejects.toThrow(
      /does not cover database engine oracle-ee\. Supply aws\/eu-west-2\/storage\/gp3\/ in CLOUDCOST_RATES_FILE\./,
    );
    expect(
      (await aws.getStoragePrice("gp3", "us-east-1", 20, { database: "mysql" })).price_per_unit,
    ).toBe(0.125);
    // No storage row is published for this engine in the fixture.
    await expect(
      aws.getStoragePrice("gp3", "eu-west-2", 20, { database: "mysql" }),
    ).rejects.toThrow(/No exact, unambiguous live rate/);
  });

  it("prices a Multi-AZ instance's storage from the Multi-AZ row, never the Single-AZ one", async () => {
    const aws = engine().getProvider("aws");
    const use = { database: "postgres", multiAz: true };
    const gp3 = await aws.getStoragePrice("gp3", "eu-west-2", 20, use);
    expect(gp3.price_per_unit).toBe(91);
    expect(gp3.attributes.assumption).toMatch(/RDS Multi-AZ stored capacity/);
    // No Multi-AZ row is published for gp2 in the fixture. The Single-AZ gp2
    // row must not stand in for it, and the message names the row to supply.
    await expect(aws.getStoragePrice("gp2", "eu-west-2", 20, use)).rejects.toThrow(
      /No exact, unambiguous live rate\. Supply aws\/eu-west-2\/storage\/gp2\/ in CLOUDCOST_RATES_FILE\./,
    );
    await expect(
      engine().getProvider("azure").getStoragePrice("Premium_LRS", "uksouth", 20, use),
    ).rejects.toThrow(/Live lookup does not cover this rate/);
    expect(
      (await aws.getStoragePrice("gp3", "us-east-1", 20, { database: "mysql", multiAz: true }))
        .price_per_unit,
    ).toBe(0.375);
  });

  it("prices load balancers and the EKS control plane without trust-store, Outposts or extended-support rows", async () => {
    const aws = engine().getProvider("aws");
    expect((await aws.getLoadBalancerPrice("application", "eu-west-2")).price_per_unit).toBe(1);
    expect((await aws.getLoadBalancerPrice("network", "eu-west-2")).price_per_unit).toBe(8);
    expect((await aws.getKubernetesPrice("eu-west-2")).price_per_unit).toBe(0.5);
    await expect(aws.getLoadBalancerPrice("mystery", "eu-west-2")).rejects.toThrow(
      /does not cover/,
    );
  });

  it("applies regional egress tiers and leaves the account-wide free allowance out", async () => {
    const aws = engine().getProvider("aws");
    const hundred = await aws.getUsagePrice("EGRESS_GB", "eu-west-2", 100);
    expect(hundred.price_per_unit * 100).toBe(50);
    expect(hundred.attributes.assumption).toMatch(/free allowance is not applied/);
    const big = await aws.getUsagePrice("EGRESS_GB", "eu-west-2", 20240);
    expect(big.price_per_unit * 20240).toBeCloseTo(10240 * 0.5 + 10000 * 0.25, 6);
  });

  it("rejects ambiguous, malformed and not-yet-effective rows instead of guessing", async () => {
    const aws = () => engine().getProvider("aws").getComputePrice("t3.micro", "eu-west-2");
    offers.AmazonEC2 = csv([vmRow("t3.micro", "2"), vmRow("t3.micro", "3")]);
    await expect(aws()).rejects.toThrow(/unambiguous/);
    offers.AmazonEC2 = csv([vmRow("t3.micro", "free")]);
    await expect(aws()).rejects.toThrow(/unambiguous/);
    offers.AmazonEC2 = csv([vmRow("t3.micro", "2", { EffectiveDate: "2999-01-01" })]);
    await expect(aws()).rejects.toThrow(/unambiguous/);
    offers.AmazonEC2 = csv([vmRow("t3.micro", "2", { StartingRange: "5" })]);
    await expect(aws()).rejects.toThrow(/unambiguous/);
    offers.AmazonEC2 = "not,a,price,list\n";
    await expect(aws()).rejects.toThrow(/invalid response/);
    offers.AmazonEC2 = ec2;
  });

  it("keeps a published zero as a price and reports no effective date for an undated row", async () => {
    offers.AmazonEC2 = csv([vmRow("t3.micro", "0", { EffectiveDate: "" })]);
    const price = await engine().getProvider("aws").getComputePrice("t3.micro", "eu-west-2");
    expect(price.price_per_unit).toBe(0);
    expect(price.effective_date).toBeUndefined();
    offers.AmazonEC2 = ec2;
  });
});

describe("Azure retail prices", () => {
  it("selects consumption Linux or Windows meters and ignores spot", async () => {
    const azure = engine().getProvider("azure");
    expect((await azure.getComputePrice("Standard_B1s", "uksouth")).price_per_unit).toBe(2);
    expect((await azure.getComputePrice("Standard_B1s", "uksouth", "Windows")).price_per_unit).toBe(
      3,
    );
  });

  it("bills a managed disk as the smallest tier that fits and states the tier", async () => {
    const azure = engine().getProvider("azure");
    const disk = await azure.getStoragePrice("Premium_LRS", "uksouth", 100);
    // 100 GB provisions a 128 GiB P10 disk at 16 per month.
    expect(disk.price_per_unit * 100).toBeCloseTo(16, 9);
    expect(disk.attributes.assumption).toMatch(/P10 \(128 GiB, LRS\)/);
    await expect(azure.getStoragePrice("Premium_LRS", "uksouth")).rejects.toThrow(/size/);
    await expect(azure.getStoragePrice("UltraSSD_LRS", "uksouth", 100)).rejects.toThrow(
      /does not cover/,
    );
    // Standard HDD has no tier below S4, so a 10 GB disk is billed as 32 GiB.
    const hdd = await azure.getStoragePrice("Standard_LRS", "uksouth", 10);
    expect(hdd.price_per_unit * 10).toBeCloseTo(8, 9);
    expect(hdd.attributes.assumption).toMatch(/S4 \(32 GiB, LRS\)/);
    // 32 GB still fits S4. 33 GB needs the next tier, which the fixture does not publish.
    const full = await azure.getStoragePrice("Standard_LRS", "uksouth", 32);
    expect(full.price_per_unit * 32).toBeCloseTo(8, 9);
    await expect(azure.getStoragePrice("Standard_LRS", "uksouth", 33)).rejects.toThrow(
      /No exact, unambiguous live rate/,
    );
  });

  it("applies blob tiers from the general block blob product only", async () => {
    const azure = engine().getProvider("azure");
    const blob = await azure.getStoragePrice("Hot", "uksouth", 61200);
    expect(blob.price_per_unit * 61200).toBeCloseTo(51200 * 4 + 10000 * 3, 6);
  });

  it("uses the global NAT and load balancer meters and regional gateway and AKS meters", async () => {
    const azure = engine().getProvider("azure");
    expect((await azure.getNatGatewayPrice("uksouth")).price_per_unit).toBe(3);
    expect((await azure.getUsagePrice("NAT_DATA_GB", "uksouth", 10)).price_per_unit).toBe(0.125);
    expect((await azure.getLoadBalancerPrice("network", "uksouth")).price_per_unit).toBe(8);
    expect((await azure.getLoadBalancerPrice("application", "uksouth")).price_per_unit).toBe(1);
    expect((await azure.getKubernetesPrice("uksouth")).price_per_unit).toBe(0.5);
  });

  it("makes no request for a database instance, whose meters follow no single rule", async () => {
    const azure = engine().getProvider("azure");
    await expect(
      azure.getDatabasePrice("GP_Standard_D2ds_v5", "uksouth", "postgres"),
    ).rejects.toThrow(
      "Supply azure/uksouth/database/GP_Standard_D2ds_v5/postgres in CLOUDCOST_RATES_FILE." +
        " Live lookup does not cover this rate.",
    );
    // Nor for its storage: a managed disk rate is not a database storage rate.
    await expect(
      azure.getStoragePrice("Premium_LRS", "uksouth", 20, { database: "postgres" }),
    ).rejects.toThrow(
      "Supply azure/uksouth/storage/Premium_LRS/ in CLOUDCOST_RATES_FILE." +
        " Live lookup does not cover this rate.",
    );
    expect(calls).toHaveLength(0);
  });

  it("charges egress from the first paid tier and says the free allowance is not applied", async () => {
    const azure = engine().getProvider("azure");
    const hundred = await azure.getUsagePrice("EGRESS_GB", "uksouth", 100);
    expect(hundred.price_per_unit * 100).toBe(50);
    expect(hundred.attributes.assumption).toMatch(/free allowance is not applied/);
    const big = await azure.getUsagePrice("EGRESS_GB", "uksouth", 20100);
    expect(big.price_per_unit * 20100).toBeCloseTo(10100 * 0.5 + 10000 * 0.25, 6);
  });

  it("refuses an egress schedule with a duplicated tier or with only the free allowance", async () => {
    const tier = (tierMinimumUnits: number, retailPrice: number) =>
      azureRow({
        serviceName: "Bandwidth",
        productName: "Rtn Preference: MGN",
        meterName: "Standard Data Transfer Out",
        unitOfMeasure: "1 GB",
        tierMinimumUnits,
        retailPrice,
      });
    const egress = () => engine().getProvider("azure").getUsagePrice("EGRESS_GB", "uksouth", 100);
    const answers = [
      [tier(0, 0), tier(100, 0.5), tier(100, 0.75), tier(10100, 0.25)],
      [tier(0, 0), tier(0, 0.5), tier(100, 0.25)],
      [tier(0, 0)],
    ];
    for (const Items of answers) {
      vi.stubGlobal("fetch", async () => Response.json({ Items }));
      await expect(egress()).rejects.toThrow(/unambiguous/);
    }
  });

  it("treats a paginated or duplicated answer as ambiguous", async () => {
    vi.stubGlobal("fetch", async () =>
      Response.json({
        Items: azureRows.slice(0, 1),
        NextPageLink: "https://prices.azure.com/next",
      }),
    );
    const price = () => engine().getProvider("azure").getComputePrice("Standard_B1s", "uksouth");
    await expect(price()).rejects.toThrow(/unambiguous/);
    vi.stubGlobal("fetch", async () => Response.json({ Items: [azureRows[0], azureRows[0]] }));
    await expect(price()).rejects.toThrow(/unambiguous/);
  });
});

describe("request coordination", () => {
  it("queues lookups beyond the connection limit instead of failing them", async () => {
    stubProviders(15);
    const azure = engine().getProvider("azure");
    const results = await Promise.all([
      azure.getComputePrice("Standard_B1s", "uksouth"),
      azure.getStoragePrice("Hot", "uksouth", 10),
      azure.getNatGatewayPrice("uksouth"),
      azure.getLoadBalancerPrice("network", "uksouth"),
      azure.getLoadBalancerPrice("application", "uksouth"),
      azure.getKubernetesPrice("uksouth"),
      azure.getUsagePrice("EGRESS_GB", "uksouth", 100),
    ]);
    expect(results).toHaveLength(7);
    expect(calls).toHaveLength(7);
    expect(peak).toBeLessThanOrEqual(LIVE_CONNECTIONS);
    expect(peak).toBeGreaterThan(1);
  });

  it("shares one request between identical concurrent lookups", async () => {
    stubProviders(10);
    const azure = engine().getProvider("azure");
    await Promise.all([
      azure.getKubernetesPrice("uksouth"),
      azure.getKubernetesPrice("uksouth"),
      azure.getKubernetesPrice("uksouth"),
    ]);
    expect(calls).toHaveLength(1);
  });

  it("reports provider failures without echoing the transport error", async () => {
    const price = () => engine().getProvider("azure").getKubernetesPrice("uksouth");
    vi.stubGlobal("fetch", async () => {
      throw new DOMException("secret detail", "TimeoutError");
    });
    await expect(price()).rejects.toThrow(/^Provider timeout\. Retry or use local rates\.$/);
    vi.stubGlobal("fetch", async () => {
      throw new Error("secret detail");
    });
    await expect(price()).rejects.toThrow(/^Provider offline or invalid response/);
    let limited = 0;
    vi.stubGlobal("fetch", async () => {
      limited++;
      return new Response("secret detail", { status: 429, headers: { "retry-after": "60" } });
    });
    await expect(price()).rejects.toThrow(
      "Provider rate limit reached (HTTP 429). Wait a minute and retry, estimate fewer resources or supply local rates.",
    );
    // A rate-limited request is not repeated on the caller's behalf.
    expect(limited).toBe(1);
    vi.stubGlobal("fetch", async () => new Response("secret detail", { status: 503 }));
    await expect(price()).rejects.toThrow(/^Provider HTTP 503\. Check API access/);
    vi.stubGlobal("fetch", async () => new Response("{not json"));
    await expect(price()).rejects.toThrow(/invalid response/);
  });
});

describe("live policy", () => {
  it("makes no request unless the provider is named, and says how to allow it", async () => {
    const none = engine("");
    await expect(none.getProvider("aws").getStoragePrice("gp3", "eu-west-2", 10)).rejects.toThrow(
      /Supply aws\/eu-west-2\/storage\/gp3\/ in CLOUDCOST_RATES_FILE\. Or allow authorized live lookups with CLOUDCOST_LIVE=aws after reading docs\/PRICING_POLICY\.md\./,
    );
    const azureOnly = engine("azure");
    await expect(azureOnly.getProvider("aws").getNatGatewayPrice("eu-west-2")).rejects.toThrow(
      /CLOUDCOST_LIVE=aws/,
    );
    expect(calls).toHaveLength(0);
  });

  it("accepts spacing and case in CLOUDCOST_LIVE and ignores unknown names", async () => {
    const mixed = engine(" AWS , Azure ,oracle");
    expect(mixed.liveProviders()).toEqual(["aws", "azure"]);
    expect((await mixed.getProvider("aws").getKubernetesPrice("eu-west-2")).price_per_unit).toBe(
      0.5,
    );
  });

  it("stays offline when CLOUDCOST_OFFLINE is set, whatever else is configured", async () => {
    vi.stubEnv("CLOUDCOST_OFFLINE", "true");
    const offline = engine("aws,azure");
    expect(offline.liveProviders()).toEqual([]);
    await expect(offline.getProvider("aws").getKubernetesPrice("eu-west-2")).rejects.toThrow(
      /Live lookup is off because CLOUDCOST_OFFLINE is set/,
    );
    expect(calls).toHaveLength(0);
  });

  it("treats a CLOUDCOST_OFFLINE value it does not understand as offline, with a warning", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const unrecognised = expect.stringMatching(/Unrecognised CLOUDCOST_OFFLINE value/);
    for (const value of ["1", "yes", "on", " TRUE "]) {
      vi.stubEnv("CLOUDCOST_OFFLINE", value);
      expect(engine("aws,azure").liveProviders(), value).toEqual([]);
    }
    expect(warn).not.toHaveBeenCalledWith(unrecognised);
    // Blank space is not the same as unset: it is a value nobody understands.
    for (const value of ["enabled", "y", "\t", " "]) {
      warn.mockClear();
      vi.stubEnv("CLOUDCOST_OFFLINE", value);
      expect(engine("aws,azure").liveProviders(), JSON.stringify(value)).toEqual([]);
      expect(warn, JSON.stringify(value)).toHaveBeenCalledWith(unrecognised);
    }
    warn.mockClear();
    for (const value of ["", "0", "false", "No", " off "]) {
      vi.stubEnv("CLOUDCOST_OFFLINE", value);
      expect(engine("aws").liveProviders(), value).toEqual(["aws"]);
    }
    expect(warn).not.toHaveBeenCalledWith(unrecognised);
    expect(calls).toHaveLength(0);
    warn.mockRestore();
  });

  it("needs the extra MCP consent before an MCP process may look anything up", async () => {
    const mcp = engine("aws", "mcp");
    await expect(mcp.getProvider("aws").getKubernetesPrice("eu-west-2")).rejects.toThrow(
      /CLOUDCOST_LIVE=aws and CLOUDCOST_MCP_DERIVED=true/,
    );
    expect(calls).toHaveLength(0);
    vi.stubEnv("CLOUDCOST_MCP_DERIVED", "true");
    expect(
      (await engine("aws", "mcp").getProvider("aws").getKubernetesPrice("eu-west-2"))
        .price_per_unit,
    ).toBe(0.5);
  });

  it("names the services that have no live lookup instead of trying one", async () => {
    vi.stubEnv("GCP_PRICING_API_KEY", "synthetic-key");
    const all = engine("aws,azure,gcp");
    await expect(
      all.getProvider("gcp").getStoragePrice("pd-ssd", "us-central1", 10),
    ).rejects.toThrow(
      /Supply gcp\/us-central1\/storage\/pd-ssd\/ in CLOUDCOST_RATES_FILE\. Live lookup does not cover this rate\./,
    );
    await expect(
      all.getProvider("gcp").getUsagePrice("EGRESS_GB", "us-central1", 100),
    ).rejects.toThrow(/Live lookup does not cover this rate/);
    expect(calls).toHaveLength(0);
  });

  it("never returns a provider-fetched rate from a direct price lookup", async () => {
    const live = engine("aws");
    expect(await live.getPrice("aws", "compute", "t3.micro", "eu-west-2")).toBeNull();
    expect(await live.getPrice("aws", "storage", "gp3", "eu-west-2")).toBeNull();
    expect(calls).toHaveLength(0);
  });
});

describe("estimate with live rates", () => {
  const config = { ...DEFAULT_CONFIG };
  const inventory = [
    resource("aws_instance", {
      instance_type: "t3.micro",
      root_block_device: { volume_type: "gp3", volume_size: 50 },
    }),
    resource("aws_db_instance", {
      instance_class: "db.t3.micro",
      engine: "postgres",
      allocated_storage: 20,
    }),
    resource("aws_s3_bucket", { storage_class: "STANDARD" }),
    resource("aws_nat_gateway", {}),
    resource("aws_lb", { load_balancer_type: "application" }),
    resource("aws_eks_cluster", {}),
  ];

  it("completes an AWS estimate, including default egress, with no rates file and no credentials", async () => {
    const breakdown = await new CostEngine(engine("aws"), config).calculateBreakdown(
      inventory,
      "aws",
      "eu-west-2",
    );
    expect(breakdown.coverage).toMatchObject({
      complete: true,
      priced: 7,
      requested: 7,
      missing: [],
    });
    const cost = Object.fromEntries(
      breakdown.by_resource.map((r) => [r.resource_type, r.monthly_cost]),
    );
    expect(cost).toEqual({
      aws_instance: 2 * 730 + 0.5 * 50,
      aws_db_instance: 6 * 730 + 0.25 * 20,
      aws_s3_bucket: 4 * 100,
      aws_nat_gateway: 3 * 730 + 0.125 * 100,
      aws_lb: 1 * 730,
      aws_eks_cluster: 0.5 * 730,
      aws_data_transfer: 0.5 * 100,
    });
    expect(breakdown.estimated_egress_monthly).toBe(50);
    expect(breakdown.total_monthly).toBe(Object.values(cost).reduce((a, b) => a + b, 0));
    // Provider unit rates never leave the process as line items.
    expect(breakdown.by_resource.every((r) => r.breakdown.length === 0)).toBe(true);
    expect(breakdown.by_resource.every((r) => r.pricing_source === "live")).toBe(true);
    const egress = breakdown.by_resource.find((r) => r.resource_type === "aws_data_transfer")!;
    expect(egress.notes.join(" ")).toMatch(/100 GB\/month egress.*free allowance is not applied/);
    // At most two passes over the big regional file: first lookups, then the root disk.
    const passes = calls.filter((url) => url.includes("AmazonEC2")).length;
    expect(passes).toBeGreaterThanOrEqual(1);
    expect(passes).toBeLessThanOrEqual(2);
    const db = breakdown.by_resource.find((r) => r.resource_type === "aws_db_instance")!;
    expect(db.notes.join(" ")).toMatch(/RDS Single-AZ stored capacity/);
    expect(db.notes.join(" ")).not.toMatch(/block storage rate/);
  });

  it("prices a Multi-AZ database's storage at the Multi-AZ rate and says so", async () => {
    const breakdown = await new CostEngine(engine("aws"), config).calculateBreakdown(
      [
        resource("aws_db_instance", {
          instance_class: "db.t3.micro",
          engine: "postgres",
          allocated_storage: 20,
          multi_az: true,
        }),
      ],
      "aws",
      "eu-west-2",
    );
    expect(breakdown.coverage.complete).toBe(true);
    const db = breakdown.by_resource.find((r) => r.resource_type === "aws_db_instance")!;
    expect(db.monthly_cost).toBe(6 * 730 * 2 + 91 * 20);
    expect(db.notes).toContain("Multi-AZ enabled: instance cost multiplied by 2");
    expect(db.notes.join(" ")).toMatch(/RDS Multi-AZ stored capacity/);
    expect(db.notes.join(" ")).not.toMatch(/Single-AZ stored capacity/);
  });

  it("completes the same inventory on Azure through mapped SKUs", async () => {
    const azureInventory = [
      resource("azurerm_linux_virtual_machine", { vm_size: "Standard_B1s" }),
      resource("azurerm_managed_disk", { storage_type: "Premium_LRS", storage_size_gb: 100 }),
      resource("azurerm_nat_gateway", {}),
      resource("azurerm_kubernetes_cluster", {}),
    ];
    const breakdown = await new CostEngine(engine("azure"), config).calculateBreakdown(
      azureInventory,
      "azure",
      "uksouth",
    );
    expect(breakdown.coverage?.missing).toEqual([]);
    const cost = Object.fromEntries(
      breakdown.by_resource.map((r) => [r.resource_type, r.monthly_cost]),
    );
    expect(cost).toEqual({
      azurerm_linux_virtual_machine: 2 * 730,
      azurerm_managed_disk: 16,
      azurerm_nat_gateway: 3 * 730 + 0.125 * 100,
      azurerm_kubernetes_cluster: 0.5 * 730,
      azurerm_data_transfer: 50,
    });
  });

  it("returns known subtotals and names each missing rate when a service has no live lookup", async () => {
    const breakdown = await new CostEngine(engine("aws"), config).calculateBreakdown(
      [inventory[0], resource("aws_lambda_function", { memory_size: 128 })],
      "aws",
      "eu-west-2",
    );
    expect(breakdown.coverage?.complete).toBe(false);
    expect(breakdown.coverage?.missing).toHaveLength(1);
    expect(breakdown.coverage?.missing[0]).toMatchObject({ resource_id: "aws_lambda_function" });
    expect(breakdown.coverage?.missing[0].reason).toMatch(
      /^Add component .* to CLOUDCOST_RATES_FILE\.$/,
    );
    expect(breakdown.total_monthly).toBe(2 * 730 + 25 + 50);
  });

  it("leaves egress missing, not free, when no egress rate is available", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cloudcost-live-"));
    try {
      const file = join(dir, "rates.json");
      writeFileSync(
        file,
        JSON.stringify({
          version: 1,
          currency: "USD",
          as_of: new Date().toISOString(),
          rates: [
            {
              provider: "aws",
              region: "eu-west-2",
              service: "compute",
              sku: "t3.micro",
              unit: "Hrs",
              price: 7,
            },
          ],
        }),
      );
      vi.stubEnv("CLOUDCOST_RATES_FILE", file);
      const breakdown = await new CostEngine(engine(""), config).calculateBreakdown(
        [resource("aws_instance", { instance_type: "t3.micro" })],
        "aws",
        "eu-west-2",
      );
      expect(breakdown.coverage).toMatchObject({ complete: false, priced: 1, requested: 2 });
      expect(breakdown.coverage?.missing[0].resource_id).toBe(
        "synthetic-data-transfer-aws-eu-west-2",
      );
      expect(breakdown.coverage?.missing[0].reason).toMatch(
        /Supply aws\/eu-west-2\/component\/EGRESS_GB\//,
      );
      expect(breakdown.estimated_egress_monthly).toBeUndefined();
      expect(breakdown.total_monthly).toBe(7 * 730);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
