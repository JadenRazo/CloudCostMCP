import type { ParsedResource } from "../../types/resources.js";
import { reader, noteUnreadable, type Reader } from "../extractors/helpers.js";
import type { ArmResource } from "./arm-types.js";
import { sanitizeForMessage } from "../../util/sanitize.js";
import { noteRegion, regionEvidence, type RegionEvidence } from "../region.js";

/** Map from ARM resource type (case-insensitive key) to internal Terraform-style type. */
const ARM_TYPE_MAP: Record<string, string> = {
  "microsoft.compute/virtualmachines": "azurerm_linux_virtual_machine",
  "microsoft.compute/disks": "azurerm_managed_disk",
  "microsoft.dbforpostgresql/flexibleservers": "azurerm_postgresql_flexible_server",
  "microsoft.dbformysql/flexibleservers": "azurerm_mysql_flexible_server",
  "microsoft.sql/servers": "azurerm_mssql_database",
  "microsoft.storage/storageaccounts": "azurerm_storage_account",
  "microsoft.network/loadbalancers": "azurerm_lb",
  "microsoft.network/natgateways": "azurerm_nat_gateway",
  "microsoft.containerservice/managedclusters": "azurerm_kubernetes_cluster",
  "microsoft.web/serverfarms": "azurerm_app_service_plan",
  "microsoft.web/sites": "azurerm_function_app",
  "microsoft.keyvault/vaults": "azurerm_key_vault",
  "microsoft.network/dnszones": "azurerm_dns_zone",
  "microsoft.containerregistry/registries": "azurerm_container_registry",
  "microsoft.documentdb/databaseaccounts": "azurerm_cosmosdb_account",
};

/**
 * Map a single ARM resource to the internal ParsedResource format.
 * Returns null for unsupported resource types (and pushes a warning).
 */
export function mapArmResource(
  resource: ArmResource,
  region: string,
  parameters: Record<string, unknown>,
  filePath: string,
  warnings: string[],
  regions: RegionEvidence = regionEvidence(),
): ParsedResource | null {
  const internalType = ARM_TYPE_MAP[resource.type.toLowerCase()];
  if (!internalType) {
    warnings.push(
      `Unsupported ARM resource type: ${sanitizeForMessage(resource.type, 128)} (${sanitizeForMessage(resource.name, 128)})`,
    );
    return null;
  }

  // None of these is evaluated, and each changes how many resources exist.
  const name = sanitizeForMessage(String(resource.name), 128);
  if (resource.copy !== undefined)
    warnings.push(
      `ARM resource "${name}" uses a copy loop, which is not applied. It is counted once.`,
    );
  if (resource.condition !== undefined && resource.condition !== true)
    warnings.push(`ARM resource "${name}" has a condition, which is not evaluated. It is counted.`);
  if (Array.isArray(resource.resources) && resource.resources.length > 0)
    warnings.push(`ARM resource "${name}" has nested resources, which are not read.`);
  const pools = (resource.properties ?? {}).agentPoolProfiles;
  if (Array.isArray(pools) && pools.length > 1)
    warnings.push(
      `ARM resource "${name}" declares ${pools.length} agent pools. Only the first is priced.`,
    );

  const props = resource.properties ?? {};
  const location = resolveParam(resource.location, parameters);
  const effectiveRegion = noteRegion("azure", { location }, regions) ?? region;

  const inputs = reader();
  const attributes = extractAttributes(
    resource.type.toLowerCase(),
    props,
    resource,
    parameters,
    inputs,
  );
  noteUnreadable(attributes, inputs.unreadable, resource.name, warnings);

  return {
    id: resource.name,
    type: internalType,
    name: resource.name,
    provider: "azure",
    region: effectiveRegion,
    attributes,
    tags: resource.tags ?? {},
    source_file: filePath,
  };
}

/**
 * Resolve a simple ARM parameter reference like `[parameters('name')]`.
 * Returns the resolved value if the pattern matches, or the original value.
 */
function resolveParam(value: unknown, parameters: Record<string, unknown>): unknown {
  if (typeof value !== "string") return value;
  const match = value.match(/^\[parameters\('([^']+)'\)]$/);
  if (match) {
    const paramName = match[1];
    return paramName in parameters ? parameters[paramName] : value;
  }
  return value;
}

/** Cosmos DB capability names. EnableServerless changes how the account is billed. */
function capabilityNames(
  value: unknown,
  parameters: Record<string, unknown>,
  inputs: Reader,
): unknown[] | undefined {
  const resolved = resolveParam(value, parameters);
  if (resolved === undefined || resolved === null) return undefined;
  const names = (Array.isArray(resolved) ? resolved : [resolved]).map((entry: unknown) =>
    entry && typeof entry === "object"
      ? resolveParam((entry as Record<string, unknown>).name, parameters)
      : undefined,
  );
  if (names.some((name) => typeof name !== "string" || name.startsWith("[")))
    inputs.unreadable.push("capabilities");
  return names;
}

function extractAttributes(
  armTypeLower: string,
  props: Record<string, unknown>,
  resource: ArmResource,
  parameters: Record<string, unknown>,
  inputs: Reader,
): Record<string, unknown> {
  switch (armTypeLower) {
    case "microsoft.compute/virtualmachines": {
      const hw = props.hardwareProfile as Record<string, unknown> | undefined;
      const rawSize = hw?.vmSize;
      const vmSize = resolveParam(rawSize, parameters);
      return {
        vm_size: typeof vmSize === "string" ? vmSize : undefined,
      };
    }

    case "microsoft.compute/disks": {
      const diskProps = props;
      return {
        sku: resource.sku?.name,
        storage_size_gb: inputs.number(
          "storage_size_gb",
          resolveParam(diskProps.diskSizeGB, parameters),
        ),
      };
    }

    case "microsoft.dbforpostgresql/flexibleservers": {
      const storage = props.storage as Record<string, unknown> | undefined;
      return {
        sku: resource.sku?.name,
        storage_size_gb: inputs.number(
          "storage_size_gb",
          resolveParam(storage?.storageSizeGB, parameters),
        ),
      };
    }

    case "microsoft.dbformysql/flexibleservers":
      return {
        sku: resource.sku?.name,
      };

    case "microsoft.sql/servers":
      return {};

    case "microsoft.storage/storageaccounts":
      return {
        sku: resource.sku?.name,
        kind: resource.kind,
      };

    case "microsoft.network/loadbalancers":
      return {
        sku: resource.sku?.name,
      };

    case "microsoft.network/natgateways":
      return {};

    case "microsoft.containerservice/managedclusters": {
      const pools = props.agentPoolProfiles as Array<Record<string, unknown>> | undefined;
      const firstPool = pools?.[0];
      return {
        node_count: inputs.number("node_count", resolveParam(firstPool?.count, parameters)),
        min_node_count: inputs.number(
          "min_node_count",
          resolveParam(firstPool?.minCount, parameters),
        ),
        vm_size: typeof firstPool?.vmSize === "string" ? firstPool.vmSize : undefined,
      };
    }

    case "microsoft.web/serverfarms":
      return {
        sku: resource.sku?.name,
        tier: resource.sku?.tier,
        capacity: inputs.number("capacity", resolveParam(resource.sku?.capacity, parameters)),
      };

    case "microsoft.web/sites":
      return {
        kind: resource.kind,
      };

    case "microsoft.keyvault/vaults":
      return {
        sku: resource.sku?.name,
      };

    case "microsoft.network/dnszones":
      return {};

    case "microsoft.containerregistry/registries":
      return {
        sku: resource.sku?.name,
      };

    case "microsoft.documentdb/databaseaccounts": {
      const dbProps = props;
      return {
        kind: resource.kind,
        // Each region is billed. An expression is kept as written, and not priced.
        geo_location_count: Array.isArray(dbProps.locations)
          ? dbProps.locations.length
          : dbProps.locations,
        capabilities: capabilityNames(dbProps.capabilities, parameters, inputs),
        database_account_offer_type:
          typeof dbProps.databaseAccountOfferType === "string"
            ? dbProps.databaseAccountOfferType
            : undefined,
      };
    }

    default:
      return {};
  }
}
