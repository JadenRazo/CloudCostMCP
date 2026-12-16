import { describe, expect, it } from "vitest";
import { parseTerraform } from "../../../src/parsers/index.js";
import { PulumiParser } from "../../../src/parsers/pulumi/pulumi-parser.js";
import { ArmParser } from "../../../src/parsers/bicep/arm-parser.js";
import { parseTerraformPlan } from "../../../src/parsers/terraform/plan-parser.js";
import { parseTerraformState } from "../../../src/parsers/terraform/state-parser.js";
import {
  SEVERAL_REGIONS,
  UNREAD_REGION,
  forRegion,
  regionOf,
} from "../../../src/parsers/region.js";

const hcl = (content: string) => parseTerraform([{ path: "main.tf", content }]);
const block = (head: string, body: Record<string, string>) =>
  head +
  " {\n" +
  Object.entries(body)
    .map(([key, value]) => "  " + key + " = " + value + "\n")
    .join("") +
  "}\n";
const disk = (place: string, name = "d") =>
  block('resource "azurerm_managed_disk" "' + name + '"', { location: place, disk_size_gb: "10" });

describe("regionOf", () => {
  it("reads a literal place and nothing else", () => {
    expect(regionOf("aws", "availability_zone", "us-east-1a")).toBe("us-east-1");
    expect(regionOf("aws", "availability_zone", "us-west-2-lax-1a")).toBe("us-west-2");
    expect(regionOf("aws", "region", "us-gov-west-1")).toBe("us-gov-west-1");
    expect(regionOf("aws", "arn", "arn:aws:lambda:eu-west-1:0:function:f")).toBe("eu-west-1");
    expect(regionOf("aws", "arn", "arn:aws:iam::0:role/r")).toBeUndefined();
    expect(regionOf("azure", "location", "West US 2")).toBe("westus2");
    expect(regionOf("azure", "location", "global")).toBeUndefined();
    expect(regionOf("gcp", "location", "EUROPE-WEST1")).toBe("europe-west1");
    expect(regionOf("gcp", "zone", "https://x/projects/p/zones/europe-west1-b")).toBe(
      "europe-west1",
    );
    for (const place of ["US", "EU", "NAM4", "global"])
      expect(regionOf("gcp", "location", place)).toBeUndefined();
  });
});

describe("region of a configuration", () => {
  it("warns when an Azure location is a local or an unset variable", async () => {
    for (const place of ["local.location", "var.location"]) {
      const inventory = await hcl(
        'variable "location" {}\n' +
          block('resource "azurerm_resource_group" "rg"', { name: '"rg"', location: place }) +
          disk("azurerm_resource_group.rg.location"),
      );
      expect(inventory.region).toBe("eastus");
      expect(inventory.parse_warnings).toContain(UNREAD_REGION);
      expect(forRegion(inventory, "westeurope").parse_warnings).not.toContain(UNREAD_REGION);
      expect(forRegion(inventory).parse_warnings).toContain(UNREAD_REGION);
    }
  });

  it("warns when a location is taken from something this configuration does not name", async () => {
    const inventory = await hcl(disk("data.azurerm_resource_group.rg.location"));
    expect(inventory.parse_warnings).toEqual([UNREAD_REGION]);
  });

  it("ignores a global location", async () => {
    const inventory = await hcl(disk('"westeurope"') + disk('"global"', "g"));
    expect(inventory.region).toBe("westeurope");
    expect(inventory.parse_warnings).toEqual([]);
  });

  it("reads a Google location, and ignores a multi-region one", async () => {
    const bucket = (place: string) =>
      block('resource "google_storage_bucket" "b"', { name: '"b"', location: place });
    const one = await hcl(bucket('"EUROPE-WEST1"'));
    expect(one.region).toBe("europe-west1");
    const provider = block('provider "google"', { region: '"us-central1"' });
    expect((await hcl(provider + bucket('"US"'))).parse_warnings).toEqual([]);
    expect((await hcl(provider + bucket('"europe-west1"'))).parse_warnings).toEqual([
      SEVERAL_REGIONS,
    ]);
  });

  it("does not warn about a looked-up zone when the provider names the region", async () => {
    const volume = block('resource "aws_ebs_volume" "v"', {
      availability_zone: "data.aws_availability_zones.all.names[0]",
      size: "10",
    });
    const named = await hcl(block('provider "aws"', { region: '"eu-west-1"' }) + volume);
    expect(named.region).toBe("eu-west-1");
    expect(named.parse_warnings).toEqual([]);
    expect((await hcl(volume)).parse_warnings).toEqual([UNREAD_REGION]);
  });

  it("uses the provider block without an alias, and warns when an alias places a resource", async () => {
    const providers =
      block('provider "aws"', { alias: '"west"', region: '"us-west-2"' }) +
      block('provider "aws"', { region: '"eu-west-1"' });
    const volume = (extra: Record<string, string>) =>
      block('resource "aws_ebs_volume" "v"', { size: "10", ...extra });
    const plain = await hcl(providers + volume({}));
    expect(plain.region).toBe("eu-west-1");
    expect(plain.parse_warnings).toEqual([]);
    const aliased = await hcl(providers + volume({ provider: "aws.west" }));
    expect(aliased.region).toBe("eu-west-1");
    expect(aliased.parse_warnings).toEqual([SEVERAL_REGIONS]);
  });
});

describe("region of a plan", () => {
  const change = (type: string, after: object, name = "x") => ({
    address: type + "." + name,
    type,
    name,
    provider_name: "registry.terraform.io/hashicorp/aws",
    change: { actions: ["create"], before: null, after },
  });
  const plan = (changes: object[], extra: object = {}) =>
    parseTerraformPlan(
      JSON.stringify({
        format_version: "1.2",
        terraform_version: "1.9.0",
        resource_changes: changes,
        ...extra,
      }),
    ).after;
  const configured = (region: object, more: object = {}) => ({
    configuration: {
      provider_config: { aws: { name: "aws", expressions: { region } }, ...more },
    },
  });
  const db = change("aws_db_instance", { instance_class: "db.t3.micro", engine: "mysql" });

  it("does not take the default from the first resource when another names a region", () => {
    const inventory = plan([db, change("aws_ebs_volume", { availability_zone: "eu-west-1a" })]);
    expect(inventory.region).toBe("eu-west-1");
    expect(inventory.parse_warnings).toEqual([]);
  });

  it("reads the provider region as a constant or a root variable", () => {
    expect(plan([db], configured({ constant_value: "eu-west-1" })).region).toBe("eu-west-1");
    const byVariable = plan([db], {
      ...configured({ references: ["var.region"] }),
      variables: { region: { value: "ap-south-1" } },
    });
    expect(byVariable.region).toBe("ap-south-1");
    expect(byVariable.resources[0].region).toBe("ap-south-1");
    expect(byVariable.parse_warnings).toEqual([]);
  });

  it("warns when the provider region cannot be read", () => {
    for (const references of [["local.region"], ["var.region"], ["var.a", "var.b"]])
      expect(plan([db], configured({ references })).parse_warnings).toEqual([UNREAD_REGION]);
  });

  it("warns when resources are in more than one region", () => {
    const volumes = ["eu-west-1a", "us-west-2a"].map((zone, i) =>
      change("aws_ebs_volume", { availability_zone: zone }, "v" + i),
    );
    expect(plan(volumes).parse_warnings).toEqual([SEVERAL_REGIONS]);
  });

  it("warns when a resource uses an aliased provider in another region", () => {
    const config = configured(
      { constant_value: "eu-west-1" },
      {
        "aws.west": {
          name: "aws",
          alias: "west",
          expressions: { region: { constant_value: "us-west-2" } },
        },
      },
    );
    expect(plan([db], config).parse_warnings).toEqual([]);
    const used = {
      configuration: {
        ...config.configuration,
        root_module: {
          module_calls: { m: { module: { resources: [{ provider_config_key: "aws.west" }] } } },
        },
      },
    };
    expect(plan([db], used).parse_warnings).toEqual([SEVERAL_REGIONS]);
  });

  it("does not read a nested block as a generic attribute", () => {
    const [resource] = plan([
      change("azurerm_app_service_plan", {
        sku: [{ tier: "Standard", size: "S1", capacity: 3 }],
      }),
    ]).resources;
    expect(resource.attributes).toEqual({ sku_tier: "Standard", sku_size: "S1", capacity: 3 });
  });
});

describe("region of a state file", () => {
  const state = (instances: [string, object][]) =>
    parseTerraformState(
      JSON.stringify({
        version: 4,
        resources: instances.map(([type, attributes], i) => ({
          mode: "managed",
          type,
          name: "r" + i,
          provider: 'provider["registry.terraform.io/hashicorp/aws"]',
          instances: [{ attributes }],
        })),
      }),
    );

  it("reads the region from an ARN, past a global resource that comes first", () => {
    const inventory = state([
      ["aws_iam_role", { arn: "arn:aws:iam::0:role/r" }],
      ["aws_lambda_function", { arn: "arn:aws:lambda:eu-west-1:0:function:f" }],
    ]);
    expect(inventory.region).toBe("eu-west-1");
    expect(inventory.parse_warnings).toEqual([]);
  });

  it("warns when resources are in more than one region", () => {
    const inventory = state([
      ["aws_lambda_function", { arn: "arn:aws:lambda:eu-west-1:0:function:f" }],
      ["aws_ebs_volume", { availability_zone: "us-west-2a" }],
    ]);
    expect(inventory.parse_warnings).toEqual([SEVERAL_REGIONS]);
  });
});

describe("region of other formats", () => {
  it("reads a Pulumi provider's region", async () => {
    const inventory = await new PulumiParser().parse([
      {
        path: "stack.json",
        content: JSON.stringify({
          version: 3,
          deployment: {
            resources: [
              {
                urn: "urn:pulumi:p::x::pulumi:providers:aws::default",
                type: "pulumi:providers:aws",
                inputs: { region: "eu-west-1" },
              },
              {
                urn: "urn:pulumi:p::x::aws:rds/instance:Instance::db",
                type: "aws:rds/instance:Instance",
                inputs: { instanceClass: "db.t3.micro", engine: "mysql" },
              },
            ],
          },
        }),
      },
    ]);
    expect(inventory.region).toBe("eu-west-1");
    expect(inventory.parse_warnings).toEqual([]);
  });

  it("warns when an ARM location is the resource group's", async () => {
    const template = (location: string, parameters: object = {}) =>
      new ArmParser().parse([
        {
          path: "azuredeploy.json",
          content: JSON.stringify({
            $schema:
              "https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#",
            parameters,
            resources: [
              { type: "Microsoft.Compute/disks", apiVersion: "2023-04-02", name: "d", location },
            ],
          }),
        },
      ]);
    const unread = await template("[resourceGroup().location]");
    expect(unread.parse_warnings).toEqual([UNREAD_REGION]);
    const named = await template("[parameters('place')]", {
      place: { type: "string", defaultValue: "West Europe" },
    });
    expect(named.region).toBe("westeurope");
    expect(named.parse_warnings).toEqual([]);
  });
});

describe("GKE nodes across an inventory", () => {
  const cluster = (extra: Record<string, string> = {}, inner = "") =>
    'resource "google_container_cluster" "c" {\n  location = "us-central1-a"\n  initial_node_count = 1\n' +
    Object.entries(extra)
      .map(([key, value]) => "  " + key + " = " + value + "\n")
      .join("") +
    inner +
    "}\n";
  const pool = block('resource "google_container_node_pool" "p"', {
    location: '"us-central1-a"',
    node_count: "2",
  });
  const find = async (content: string, type: string) =>
    (await hcl(content)).resources.find((r) => r.type === type)!.attributes;

  it("marks a pool whose cluster adds zones, or is not here to ask", async () => {
    const type = "google_container_node_pool";
    expect((await find(cluster() + pool, type)).node_locations).toBeUndefined();
    const added = cluster({ node_locations: '["us-central1-b", "us-central1-c"]' });
    expect((await find(added + pool, type)).node_locations).toBe("cluster");
    expect((await find(pool, type)).node_locations).toBe("cluster");
  });

  it("marks a cluster that declares node pools inside itself", async () => {
    const type = "google_container_cluster";
    const inline = cluster({}, "  node_pool {\n    node_count = 3\n  }\n");
    expect((await find(inline, type)).inline_node_pools).toBe(true);
    expect((await find(cluster(), type)).inline_node_pools).toBeUndefined();
  });

  it("does not count separately managed pools that state also lists in the cluster", () => {
    const entry = (type: string, attributes: object) => ({
      mode: "managed",
      type,
      name: "x",
      provider: 'provider["registry.terraform.io/hashicorp/google"]',
      instances: [{ attributes }],
    });
    const held = { location: "us-central1-a", node_locations: [], node_pool: [{ name: "work" }] };
    const own = { location: "us-central1-a", node_count: 2, node_locations: ["us-central1-a"] };
    const read = (resources: object[]) =>
      parseTerraformState(JSON.stringify({ version: 4, resources })).resources[0].attributes;
    expect(
      read([entry("google_container_cluster", held), entry("google_container_node_pool", own)])
        .inline_node_pools,
    ).toBeUndefined();
    expect(read([entry("google_container_cluster", held)]).inline_node_pools).toBe(true);
  });
});
