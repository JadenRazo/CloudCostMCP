import { describe, expect, it } from "vitest";
import { parseTerraform } from "../../../src/parsers/index.js";
import { analyzePlan, analyzePlanSchema } from "../../../src/tools/analyze-plan.js";
import { estimateCost, estimateCostSchema } from "../../../src/tools/estimate-cost.js";
import { parts, price, rate, rated, type RateRow } from "../../helpers/rates.js";

// What the guide says is left unpriced holds for every input format, not only
// Terraform. Each case goes from the source text to the price. Prices are invented.

async function priced(path: string, content: string, rows: RateRow[]) {
  const inventory = await parseTerraform([{ path, content }]);
  expect(inventory.resources).toHaveLength(1);
  return { ...(await price(rated(rows), inventory.resources[0])), inventory };
}
const cfn = (Type: string, Properties: object, rows: RateRow[], extra: object = {}) =>
  priced(
    "stack.json",
    JSON.stringify({
      AWSTemplateFormatVersion: "2010-09-09",
      Resources: { X: { Type, Properties, ...extra } },
    }),
    rows,
  );
const pulumi = (type: string, inputs: object, rows: RateRow[]) =>
  priced(
    "stack.json",
    JSON.stringify({
      version: 3,
      deployment: { resources: [{ urn: "urn:pulumi:p::x::" + type + "::x", type, inputs }] },
    }),
    rows,
  );
const arm = (resource: object, rows: RateRow[]) =>
  priced(
    "azuredeploy.json",
    JSON.stringify({
      $schema: "https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#",
      resources: [{ apiVersion: "2023-04-02", name: "x", location: "eastus", ...resource }],
    }),
    rows,
  );

const dynamo = parts("aws", {
  DYNAMO_PROVISIONED_WCU_PER_HR: 1,
  DYNAMO_PROVISIONED_RCU_PER_HR: 1,
  DYNAMO_STORAGE_PER_GB: 1,
});
const large = [rate("aws", "compute", "t3.large", 1)];
const INDEXES = "Global secondary indexes on a PROVISIONED table are not priced.";
const REPLICAS = "DynamoDB global tables are not priced. Only tables without a replica are.";
const CLASS = "This DynamoDB table class is not priced. Only STANDARD is.";
const TENANCY = "Dedicated tenancy is not priced. Only default tenancy is.";
const ARCHITECTURES = "Cannot read the Lambda architectures. Set a literal list.";

describe("CloudFormation", () => {
  it("leaves the same DynamoDB tables unpriced", async () => {
    const table = {
      BillingMode: "PROVISIONED",
      ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 },
    };
    const type = "AWS::DynamoDB::Table";
    const indexed = await cfn(type, { ...table, GlobalSecondaryIndexes: [{}] }, dynamo);
    expect(indexed.missing).toBe(INDEXES);
    const infrequent = { ...table, TableClass: "STANDARD_INFREQUENT_ACCESS" };
    expect((await cfn(type, infrequent, dynamo)).missing).toBe(CLASS);
  });

  it("leaves dedicated tenancy and unread architectures unpriced", async () => {
    const instance = { InstanceType: "t3.large", Tenancy: "dedicated" };
    expect((await cfn("AWS::EC2::Instance", instance, large)).missing).toBe(TENANCY);
    const shared = await cfn("AWS::EC2::Instance", { InstanceType: "t3.large" }, large);
    expect(shared.estimate.monthly_cost).toBe(730);
    const fn = { Architectures: { Ref: "Arch" } };
    expect((await cfn("AWS::Lambda::Function", fn, large)).missing).toBe(ARCHITECTURES);
  });

  it("reads a FIFO queue, an arm64 function and warns about a condition", async () => {
    const queue = await cfn("AWS::SQS::Queue", { FifoQueue: true }, large);
    expect(queue.inventory.resources[0].attributes.fifo_queue).toBe(true);
    const fn = await cfn("AWS::Lambda::Function", { Architectures: ["arm64"] }, large);
    expect(fn.inventory.resources[0].attributes.architecture).toBe("arm64");
    const extra = { Condition: "IsProd" };
    const conditional = await cfn("AWS::EC2::Instance", { InstanceType: "t3.large" }, large, extra);
    expect(conditional.inventory.parse_warnings).toEqual([
      'CloudFormation resource "X" has a condition, which is not evaluated. It is counted.',
    ]);
  });
});

describe("Pulumi", () => {
  it("leaves the same DynamoDB tables and instances unpriced", async () => {
    const type = "aws:dynamodb/table:Table";
    const table = { billingMode: "PROVISIONED", readCapacity: 5, writeCapacity: 5 };
    const missing = async (extra: object) =>
      (await pulumi(type, { ...table, ...extra }, dynamo)).missing;
    expect(await missing({ replicas: [{ regionName: "us-west-2" }] })).toBe(REPLICAS);
    expect(await missing({ globalSecondaryIndexes: [{}] })).toBe(INDEXES);
    expect(await missing({ tableClass: "STANDARD_INFREQUENT_ACCESS" })).toBe(CLASS);
    const empty = { replicas: [], globalSecondaryIndexes: [], tableClass: "" };
    for (const reason of [REPLICAS, INDEXES, CLASS]) expect(await missing(empty)).not.toBe(reason);
    const instance = { instanceType: "t3.large", tenancy: "host" };
    expect((await pulumi("aws:ec2/instance:Instance", instance, large)).missing).toBe(TENANCY);
  });

  it("leaves a setting held as a secret unpriced", async () => {
    const secret = { "4dabf18193072939515e22adb298388d": "x", ciphertext: "y" };
    for (const extra of [{ tenancy: secret }, { instanceType: secret }]) {
      const inputs = { instanceType: "t3.large", ...extra };
      const { estimate, inventory } = await pulumi("aws:ec2/instance:Instance", inputs, large);
      expect(estimate).toBeUndefined();
      expect(inventory.parse_warnings).toHaveLength(1);
    }
  });

  it("prices an AKS cluster's default pool", async () => {
    const rows = [
      rate("azure", "kubernetes", "standard", 1),
      rate("azure", "compute", "Standard_D2s_v3", 2),
    ];
    const { estimate } = await pulumi(
      "azure:containerservice:KubernetesCluster",
      { defaultNodePool: { vmSize: "Standard_D2s_v3", nodeCount: 3 } },
      rows,
    );
    expect(estimate.monthly_cost).toBe(730 + 3 * 1460);
  });
});

describe("ARM", () => {
  it("prices an App Service plan by its capacity", async () => {
    const plan = { type: "Microsoft.Web/serverfarms", sku: { name: "P1v3", capacity: 3 } };
    const { inventory } = await arm(plan, large);
    expect(inventory.resources[0].attributes.capacity).toBe(3);
    const unread = { type: plan.type, sku: { name: "P1v3", capacity: "[variables('n')]" } };
    expect((await arm(unread, large)).missing).toMatch(/^Cannot read capacity\./);
  });

  it("leaves Cosmos DB in more than one region unpriced", async () => {
    const reason = "Cosmos DB in more than one region is not priced. Only one geo_location is.";
    const account = (locations: unknown) =>
      arm({ type: "Microsoft.DocumentDB/databaseAccounts", properties: { locations } }, large);
    expect((await account([{}, {}])).missing).toBe(reason);
    expect((await account("[variables('places')]")).missing).toBe(reason);
    expect((await account([{}])).missing).not.toBe(reason);
  });

  it("reads a serverless Cosmos DB account", async () => {
    const account = (capabilities: unknown) =>
      arm({ type: "Microsoft.DocumentDB/databaseAccounts", properties: { capabilities } }, large);
    const { inventory } = await account([{ name: "EnableServerless" }]);
    expect(inventory.resources[0].attributes.capabilities).toEqual(["EnableServerless"]);
    expect((await account("[variables('c')]")).missing).toMatch(/^Cannot read capabilities\./);
  });
});

describe("Terraform", () => {
  it("prices an AKS node pool by its node count", async () => {
    const { estimate } = await priced(
      "main.tf",
      'resource "azurerm_kubernetes_cluster_node_pool" "p" {\n  vm_size = "Standard_D2s_v3"\n  node_count = 4\n}\n',
      [rate("azure", "compute", "Standard_D2s_v3", 2)],
    );
    expect(estimate.monthly_cost).toBe(4 * 1460);
  });

  it("is complete once the caller passes the region a variable left out", async () => {
    const content =
      'variable "region" {}\nprovider "aws" {\n  region = var.region\n}\n' +
      'resource "aws_instance" "web" {\n  instance_type = "t3.large"\n}\n';
    const rows = [...large, rate("aws", "compute", "t3.large", 2, undefined, "eu-west-1")];
    const run = async (region?: string) => {
      const engine = rated(rows);
      const params = { files: [{ path: "main.tf", content }], provider: "aws", region };
      return (await estimateCost(
        estimateCostSchema.parse(params),
        engine.pricing,
        engine.config,
      )) as { total_monthly: number | null };
    };
    expect((await run()).total_monthly).toBeNull();
    expect((await run("eu-west-1")).total_monthly).toBe(1460);
  });

  it("stays incomplete when an aliased provider's region is unread, whatever is passed", async () => {
    const content =
      'provider "aws" {\n  region = "us-east-1"\n}\n' +
      'provider "aws" {\n  alias = "dr"\n  region = local.dr\n}\n' +
      'resource "aws_instance" "dr" {\n  provider = aws.dr\n  instance_type = "t3.large"\n}\n';
    const engine = rated(large);
    const files = [{ path: "main.tf", content }];
    const result = (await estimateCost(
      estimateCostSchema.parse({ files, provider: "aws", region: "us-east-1" }),
      engine.pricing,
      engine.config,
    )) as { total_monthly: number | null };
    expect(result.total_monthly).toBeNull();
  });

  it("prices a plan that only deletes in its own region", async () => {
    const engine = rated([...large, rate("aws", "compute", "t3.large", 2, undefined, "eu-west-1")]);
    const plan_json = JSON.stringify({
      format_version: "1.2",
      configuration: {
        provider_config: {
          aws: { name: "aws", expressions: { region: { constant_value: "eu-west-1" } } },
        },
      },
      resource_changes: [
        {
          address: "aws_instance.web",
          type: "aws_instance",
          name: "web",
          provider_name: "registry.terraform.io/hashicorp/aws",
          change: { actions: ["delete"], before: { instance_type: "t3.large" }, after: null },
        },
      ],
    });
    const result = await analyzePlan(
      analyzePlanSchema.parse({ plan_json }),
      engine.pricing,
      engine.config,
    );
    expect(result.region).toBe("eu-west-1");
    expect(result.total_before_monthly).toBe(1460);
    expect(result.total_delta_monthly).toBe(-1460);
  });
});
