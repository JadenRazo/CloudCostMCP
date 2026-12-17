import type { ParsedResource } from "../types/resources.js";
import { makeCostEstimate, noteAssumption } from "./estimate-factory.js";
import type { CloudProvider } from "../types/resources.js";
import type { CostEstimate, CostLineItem } from "../types/pricing.js";
import type { PricingEngine } from "../pricing/pricing-engine.js";
import { mapStorageType } from "../mapping/storage-mapper.js";
import { logger } from "../logger.js";

// Default size assumption for object storage buckets that have no explicit
// size annotation in the Terraform configuration.
const DEFAULT_OBJECT_STORAGE_GB = 100;

// Well-known Terraform resource types that represent block storage volumes.
const BLOCK_STORAGE_RESOURCE_TYPES = new Set([
  "aws_ebs_volume",
  "azurerm_managed_disk",
  "google_compute_disk",
]);

/**
 * Determines whether a parsed resource represents block storage (e.g. EBS,
 * Managed Disk, Persistent Disk) vs object storage (S3, Blob Storage, GCS).
 */
function isBlockStorage(resource: ParsedResource): boolean {
  return BLOCK_STORAGE_RESOURCE_TYPES.has(resource.type);
}

/**
 * Calculates the monthly storage cost for block or object storage resources.
 *
 * Block storage:  storage_size_gb * price_per_gb_month
 * Object storage: size is taken from attributes if present, otherwise the
 *                 DEFAULT_OBJECT_STORAGE_GB assumption is used and noted.
 */
export async function calculateStorageCost(
  resource: ParsedResource,
  targetProvider: CloudProvider,
  targetRegion: string,
  pricingEngine: PricingEngine,
): Promise<CostEstimate> {
  const notes: string[] = [];
  const breakdown: CostLineItem[] = [];

  const block = isBlockStorage(resource);

  // Resolve storage type from attributes.
  const declaredType =
    resource.attributes.storage_type ??
    (resource.attributes.type as string | undefined) ??
    (resource.attributes.storage_class as string | undefined);
  // An EBS volume with no declared type is gp2, the provider's default.
  const ebsDefault = block && !declaredType && resource.type === "aws_ebs_volume";
  const sourceStorageType = declaredType ?? (block ? (ebsDefault ? "gp2" : "gp3") : "STANDARD");

  const mappedStorageType =
    mapStorageType(sourceStorageType, resource.provider, targetProvider) ?? sourceStorageType;
  if (block && !declaredType)
    notes.push(
      ebsDefault
        ? `No volume type declared; priced as ${mappedStorageType}, from the provider default gp2`
        : `No volume type declared; ${mappedStorageType} assumed`,
    );

  // Resolve size.
  let sizeGb =
    resource.attributes.storage_size_gb ??
    (resource.attributes.disk_size_gb as number | undefined) ??
    (resource.attributes.size as number | undefined);

  if (!sizeGb || sizeGb <= 0) {
    if (block) {
      // Block volumes with no explicit size default to 8 GB (provider minimum).
      sizeGb = 8;
      notes.push("No storage size specified; defaulting to 8 GB for block volume");
    } else {
      sizeGb = DEFAULT_OBJECT_STORAGE_GB;
      notes.push(
        `No storage size specified; assuming ${DEFAULT_OBJECT_STORAGE_GB} GB for object storage cost estimate`,
      );
    }
  }

  const resolvedStorageType = mappedStorageType;
  const storagePrice = await pricingEngine
    .getProvider(targetProvider)
    .getStoragePrice(resolvedStorageType, targetRegion, sizeGb);
  let totalMonthly = 0;
  const pricingSource = "local" as const;

  if (storagePrice) {
    totalMonthly = storagePrice.price_per_unit * sizeGb;
    noteAssumption(notes, storagePrice);
    breakdown.push({
      description: `${block ? "Block" : "Object"} storage ${resolvedStorageType} (${sizeGb} GB)`,
      unit: "GB-Mo",
      quantity: sizeGb,
      unit_price: storagePrice.price_per_unit,
      monthly_cost: totalMonthly,
    });
  } else {
    notes.push(`No pricing data found for ${resource.type} in ${targetRegion}`);
    logger.debug("calculateStorageCost: no price", {
      mappedStorageType,
      targetRegion,
    });
  }

  return makeCostEstimate({
    resource,
    provider: targetProvider,
    region: targetRegion,
    monthlyCost: totalMonthly,
    breakdown,
    confidence: storagePrice ? "high" : "low",
    notes,
    pricingSource: pricingSource,
  });
}
