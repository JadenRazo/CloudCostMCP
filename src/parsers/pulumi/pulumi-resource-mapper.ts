import type { CloudProvider, ParsedResource } from "../../types/resources.js";
import {
  countOf,
  firstBlock,
  lambdaArchitecture,
  num as asNumber,
  poolNames,
  reader,
  noteUnreadable,
  type Reader,
} from "../extractors/helpers.js";
import { REGION_DEFAULTS, noteRegion, regionEvidence, type RegionEvidence } from "../region.js";
import { sanitizeForMessage } from "../../util/sanitize.js";
import type { PulumiResource } from "./pulumi-types.js";

/** Map from Pulumi resource type to { internal type, provider }. */
const PULUMI_TYPE_MAP: Record<string, { type: string; provider: CloudProvider }> = {
  // AWS
  "aws:ec2/instance:Instance": { type: "aws_instance", provider: "aws" },
  "aws:rds/instance:Instance": { type: "aws_db_instance", provider: "aws" },
  "aws:s3/bucket:Bucket": { type: "aws_s3_bucket", provider: "aws" },
  "aws:ebs/volume:Volume": { type: "aws_ebs_volume", provider: "aws" },
  "aws:lb/loadBalancer:LoadBalancer": { type: "aws_lb", provider: "aws" },
  "aws:ec2/natGateway:NatGateway": { type: "aws_nat_gateway", provider: "aws" },
  "aws:eks/cluster:Cluster": { type: "aws_eks_cluster", provider: "aws" },
  "aws:lambda/function:Function": { type: "aws_lambda_function", provider: "aws" },
  "aws:dynamodb/table:Table": { type: "aws_dynamodb_table", provider: "aws" },
  "aws:route53/zone:Zone": { type: "aws_route53_zone", provider: "aws" },
  "aws:ecr/repository:Repository": { type: "aws_ecr_repository", provider: "aws" },
  "aws:secretsmanager/secret:Secret": { type: "aws_secretsmanager_secret", provider: "aws" },

  // Azure
  "azure:compute:VirtualMachine": { type: "azurerm_linux_virtual_machine", provider: "azure" },
  "azure:containerservice:KubernetesCluster": {
    type: "azurerm_kubernetes_cluster",
    provider: "azure",
  },
  "azure:sql:Database": { type: "azurerm_mssql_database", provider: "azure" },
  "azure:storage:Account": { type: "azurerm_storage_account", provider: "azure" },
  "azure:keyvault:KeyVault": { type: "azurerm_key_vault", provider: "azure" },
  "azure:dns:Zone": { type: "azurerm_dns_zone", provider: "azure" },

  // GCP
  "gcp:compute:Instance": { type: "google_compute_instance", provider: "gcp" },
  "gcp:sql:DatabaseInstance": { type: "google_sql_database_instance", provider: "gcp" },
  "gcp:storage:Bucket": { type: "google_storage_bucket", provider: "gcp" },
  "gcp:container:Cluster": { type: "google_container_cluster", provider: "gcp" },
  "gcp:cloudfunctions:Function": { type: "google_cloudfunctions_function", provider: "gcp" },
  "gcp:dns:ManagedZone": { type: "google_dns_managed_zone", provider: "gcp" },
};

/**
 * Map a single Pulumi resource to the internal ParsedResource format.
 * Returns null for unsupported or internal resource types (and pushes a warning).
 */
export function mapPulumiResource(
  resource: PulumiResource,
  warnings: string[],
  regions: RegionEvidence = regionEvidence(),
): ParsedResource | null {
  const mapping = PULUMI_TYPE_MAP[resource.type];
  if (!mapping) {
    warnings.push(`Unsupported Pulumi resource type: ${sanitizeForMessage(resource.type, 128)}`);
    return null;
  }

  const name = extractNameFromUrn(resource.urn);
  const merged = mergeInputsOutputs(resource);
  const region =
    noteRegion(
      mapping.provider,
      { ...merged, availability_zone: merged.availabilityZone },
      regions,
    ) ?? REGION_DEFAULTS[mapping.provider];
  const inputs = reader();
  const attributes = extractAttributes(resource.type, merged, inputs);
  noteUnreadable(attributes, inputs.unreadable, resource.id ?? name, warnings);
  const tags = extractTags(merged);

  return {
    id: resource.id ?? name,
    type: mapping.type,
    name,
    provider: mapping.provider,
    region,
    attributes,
    tags,
    source_file: "pulumi-state",
  };
}

/**
 * Extract the logical resource name from a Pulumi URN.
 * URN format: urn:pulumi:<stack>::<project>::<type>::<name>
 */
function extractNameFromUrn(urn: string): string {
  const parts = urn.split("::");
  return parts.length >= 4 ? parts[3] : urn;
}

/**
 * Merge inputs and outputs, preferring outputs (which reflect actual state).
 */
function mergeInputsOutputs(resource: PulumiResource): Record<string, unknown> {
  return { ...(resource.inputs ?? {}), ...(resource.outputs ?? {}) };
}

/**
 * Extract resource attributes, mapping Pulumi camelCase properties to
 * internal snake_case names.
 */
function extractAttributes(
  pulumiType: string,
  props: Record<string, unknown>,
  inputs: Reader,
): Record<string, unknown> {
  switch (pulumiType) {
    case "aws:ec2/instance:Instance":
      return {
        instance_type: inputs.text("instance_type", props.instanceType),
        tenancy: inputs.text("tenancy", props.tenancy) || undefined,
        ami: asString(props.ami),
      };

    case "aws:rds/instance:Instance":
      return {
        instance_type: inputs.text("instance_type", props.instanceClass),
        engine: inputs.text("engine", props.engine),
        storage_type: inputs.text("storage_type", props.storageType),
        storage_size_gb: inputs.number("storage_size_gb", props.allocatedStorage),
        multi_az: inputs.flag("multi_az", props.multiAz),
      };

    case "aws:s3/bucket:Bucket":
      return {};

    case "aws:ebs/volume:Volume":
      return {
        storage_type: inputs.text("storage_type", props.type),
        storage_size_gb: inputs.number("storage_size_gb", props.size),
        iops: asNumber(props.iops),
      };

    case "aws:lb/loadBalancer:LoadBalancer":
      return {
        load_balancer_type:
          inputs.text("load_balancer_type", props.loadBalancerType) ?? "application",
      };

    case "aws:ec2/natGateway:NatGateway":
      return {};

    case "aws:eks/cluster:Cluster":
      return {};

    case "aws:lambda/function:Function":
      return {
        memory_size: inputs.number("memory_size", props.memorySize),
        timeout: inputs.number("timeout", props.timeout),
        ...lambdaArchitecture(props.architectures),
      };

    case "aws:dynamodb/table:Table":
      return {
        billing_mode: inputs.text("billing_mode", props.billingMode) ?? "PROVISIONED",
        read_capacity: inputs.number("read_capacity", props.readCapacity),
        write_capacity: inputs.number("write_capacity", props.writeCapacity),
        table_class: inputs.text("table_class", props.tableClass) || undefined,
        global_secondary_index_count: countOf(props.globalSecondaryIndexes),
        replica_count: countOf(props.replicas),
      };

    case "aws:route53/zone:Zone":
      return {};

    case "aws:ecr/repository:Repository":
      return {};

    case "aws:secretsmanager/secret:Secret":
      return {};

    // Azure
    case "azure:compute:VirtualMachine":
      return {
        vm_size: inputs.text("vm_size", props.vmSize),
      };

    case "azure:containerservice:KubernetesCluster": {
      const pool = firstBlock(props, "defaultNodePool");
      return {
        vm_size: inputs.text("vm_size", pool.vmSize),
        node_count: inputs.number("node_count", pool.nodeCount),
        min_node_count: inputs.number("min_node_count", pool.minCount),
      };
    }

    case "azure:sql:Database":
      return {
        engine: "mssql",
      };

    case "azure:storage:Account":
      return {
        tier: inputs.text("tier", props.accountTier),
        storage_type: inputs.text("storage_type", props.accountReplicationType),
      };

    case "azure:keyvault:KeyVault":
      return {
        sku: inputs.text("sku", props.skuName),
      };

    case "azure:dns:Zone":
      return {};

    // GCP
    case "gcp:compute:Instance":
      return {
        machine_type: inputs.text("machine_type", props.machineType),
      };

    case "gcp:sql:DatabaseInstance":
      return {
        engine: inputs.text("engine", props.databaseVersion),
        tier: inputs.text("tier", (props.settings as Record<string, unknown> | undefined)?.tier),
        availability_type: (props.settings as Record<string, unknown> | undefined)
          ?.availabilityType,
      };

    case "gcp:storage:Bucket":
      return {
        storage_type: inputs.text("storage_type", props.storageClass),
      };

    case "gcp:container:Cluster":
      return {
        machine_type: inputs.text("machine_type", firstBlock(props, "nodeConfig").machineType),
        node_count: inputs.number("node_count", props.initialNodeCount),
        remove_default_node_pool: inputs.flag(
          "remove_default_node_pool",
          props.removeDefaultNodePool,
        ),
        zone: inputs.text("zone", props.location),
        node_locations: props.nodeLocations,
        inline_node_pools: poolNames(props.nodePools),
      };

    case "gcp:cloudfunctions:Function":
      return {
        memory_size: inputs.number("memory_size", props.availableMemoryMb),
        timeout: inputs.number("timeout", props.timeout),
      };

    case "gcp:dns:ManagedZone":
      return {};

    default:
      return {};
  }
}

/**
 * Extract tags from the merged properties. Pulumi uses a flat "tags" object
 * (same as Terraform) for AWS and GCP. Azure uses a similar "tags" property.
 */
function extractTags(props: Record<string, unknown>): Record<string, string> {
  const tags: Record<string, string> = {};
  const raw = props.tags;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof value === "string") {
        tags[key] = value;
      }
    }
  }
  return tags;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
