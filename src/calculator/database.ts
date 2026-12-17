import type { ParsedResource } from "../types/resources.js";
import { makeCostEstimate, noteAssumption } from "./estimate-factory.js";
import type { CloudProvider } from "../types/resources.js";
import type { CostEstimate, CostLineItem } from "../types/pricing.js";
import type { PricingEngine } from "../pricing/pricing-engine.js";
import { mapInstance } from "../mapping/instance-mapper.js";
import { mapStorageType } from "../mapping/storage-mapper.js";
import { logger } from "../logger.js";
import { Unavailable } from "../pricing/policy.js";

// Resource types that name their engine.
const IMPLIED_ENGINE: Record<string, string> = {
  azurerm_postgresql_flexible_server: "postgres",
  azurerm_mysql_flexible_server: "mysql",
  azurerm_mssql_database: "mssql",
};

/**
 * Reads multi_az as written. A what-if change or a parser can leave text here,
 * and text must not turn Multi-AZ on merely by being non-empty.
 */
function readMultiAz(value: unknown): boolean {
  if (value === undefined || value === null || value === false) return false;
  if (value === true) return true;
  const text =
    typeof value === "string" || typeof value === "number"
      ? String(value).trim().toLowerCase()
      : "";
  if (text === "true" || text === "1") return true;
  if (text === "false" || text === "0") return false;
  throw new Unavailable("Cannot read multi_az. Set it to true or false.");
}

// AWS RDS instance classes use the "db." prefix. For spec-based mapping to
// Azure/GCP we strip the prefix, find the nearest compute equivalent, and
// then translate back to a DB tier identifier.
function normalizeDbInstanceClass(instanceClass: string): string {
  return instanceClass.startsWith("db.") ? instanceClass.slice(3) : instanceClass;
}

/**
 * Calculates the monthly cost for a managed database instance on a target
 * provider.
 *
 * Handles:
 *  - AWS RDS (db.* instance classes)
 *  - Azure Flexible Server / SQL MI tiers
 *  - GCP Cloud SQL (db-custom-* tiers)
 *  - Multi-AZ: doubles the instance cost for AWS, uses ha_multiplier for GCP
 *  - Allocated storage pricing
 */
export async function calculateDatabaseCost(
  resource: ParsedResource,
  targetProvider: CloudProvider,
  targetRegion: string,
  pricingEngine: PricingEngine,
  monthlyHours: number = 730,
): Promise<CostEstimate> {
  const notes: string[] = [];
  const breakdown: CostLineItem[] = [];

  // Resolve source DB instance class across provider attribute conventions.
  const sourceInstanceClass =
    (resource.attributes.instance_class as string | undefined) ??
    resource.attributes.instance_type ??
    resource.attributes.vm_size ??
    resource.attributes.tier ??
    "";

  const isMultiAz = readMultiAz(resource.attributes.multi_az);
  // Cloud SQL regional availability bills a standby, which is not modeled.
  // Anything but ZONAL, an unresolved value included, is not priced as zonal.
  const availability: unknown = resource.attributes.availability_type;
  if (
    availability !== undefined &&
    availability !== null &&
    (typeof availability !== "string" || availability.trim().toUpperCase() !== "ZONAL")
  )
    throw new Unavailable(
      "Cloud SQL regional availability is not priced. Only ZONAL instances are.",
    );
  const allocatedStorageGb =
    (resource.attributes.allocated_storage as number | undefined) ??
    resource.attributes.storage_size_gb ??
    0;
  // The engine is declared, or the resource type implies it. It is never
  // guessed: a replica or a restored database takes its engine from a source
  // this tool cannot see, and engines are not priced alike.
  const engine =
    (typeof resource.attributes.engine === "string" ? resource.attributes.engine.trim() : "") ||
    IMPLIED_ENGINE[resource.type] ||
    "";

  // Map instance class to target provider equivalent.
  // Strip the "db." prefix for AWS classes before feeding into the generic
  // instance mapper, then try to map back with the db. prefix for the target.
  const normalised = normalizeDbInstanceClass(sourceInstanceClass);

  let mappedInstance: string | null = null;

  if (targetProvider === "gcp") {
    // GCP uses db-custom-* naming; try direct map first, then find nearest.
    mappedInstance = mapInstance(sourceInstanceClass, resource.provider, "gcp");
    if (!mappedInstance) {
      // Try stripping db. prefix and mapping from normalized class.
      mappedInstance = mapInstance(normalised, resource.provider, "gcp");
    }
    // Prefer a db-custom-* type for GCP databases.
    if (mappedInstance && !mappedInstance.startsWith("db-")) {
      // If we got a compute machine type, try to find the db equivalent.
      const dbMapped = mapInstance(sourceInstanceClass, resource.provider, "gcp");
      if (dbMapped) mappedInstance = dbMapped;
    }
  } else if (targetProvider === "aws") {
    // Ensure the result has the db. prefix for RDS.
    mappedInstance = mapInstance(sourceInstanceClass, resource.provider, "aws");
    if (!mappedInstance && normalised !== sourceInstanceClass) {
      mappedInstance = mapInstance(normalised, resource.provider, "aws");
    }
    if (mappedInstance && !mappedInstance.startsWith("db.")) {
      mappedInstance = `db.${mappedInstance}`;
    }
  } else {
    // Azure: use the instance mapper directly.
    mappedInstance = mapInstance(sourceInstanceClass, resource.provider, targetProvider);
    if (!mappedInstance) {
      mappedInstance = mapInstance(normalised, resource.provider, targetProvider);
    }
  }

  const effectiveInstance = mappedInstance ?? sourceInstanceClass;

  if (!mappedInstance) {
    notes.push(
      `No DB instance mapping found for ${sourceInstanceClass} (${resource.provider} -> ${targetProvider}); using source class`,
    );
  }

  if (!engine && effectiveInstance)
    throw new Unavailable("Declare the database engine. None is assumed.");

  // Fetch DB price.
  const dbPrice = await pricingEngine
    .getProvider(targetProvider)
    .getDatabasePrice(effectiveInstance, targetRegion, engine);

  let instanceMonthlyCost = 0;
  const pricingSource = "local" as const;

  if (dbPrice) {
    instanceMonthlyCost = dbPrice.price_per_unit * monthlyHours;
    noteAssumption(notes, dbPrice);

    // For GCP, apply the HA multiplier from the pricing data when multi-AZ.
    let haMultiplier = 1;
    if (isMultiAz) {
      if (targetProvider === "gcp") {
        const gcpMult = parseFloat(dbPrice.attributes?.ha_multiplier ?? "2");
        haMultiplier = isNaN(gcpMult) ? 2 : gcpMult;
      } else {
        haMultiplier = 2;
      }
      notes.push(`Multi-AZ enabled: instance cost multiplied by ${haMultiplier}`);
    }

    const adjustedCost = instanceMonthlyCost * haMultiplier;
    breakdown.push({
      description: `${effectiveInstance} DB instance (${monthlyHours}h/month)${
        isMultiAz ? " x" + haMultiplier + " (Multi-AZ)" : ""
      }`,
      unit: "Hrs",
      quantity: monthlyHours * haMultiplier,
      unit_price: dbPrice.price_per_unit,
      monthly_cost: adjustedCost,
    });
    instanceMonthlyCost = adjustedCost;
  } else {
    notes.push(`No pricing data found for ${resource.type} in ${targetRegion}`);
    logger.debug("calculateDatabaseCost: no price", {
      effectiveInstance,
      targetRegion,
    });
  }

  // Storage cost.
  let storageMonthlyCost = 0;
  if (allocatedStorageGb > 0) {
    // An operator row for DB storage is the plain storage row for the type. A
    // live lookup asks for the database storage rate. With no declared type,
    // assume general purpose SSD (gp3 or its mapped equivalent).
    const declaredType = resource.attributes.storage_type;
    const storageType = declaredType
      ? (mapStorageType(declaredType, resource.provider, targetProvider) ?? declaredType)
      : (mapStorageType("gp3", "aws", targetProvider) ?? "gp3");
    if (!declaredType) notes.push(`No database storage type declared; ${storageType} assumed`);
    const storagePrice = await pricingEngine
      .getProvider(targetProvider)
      .getStoragePrice(storageType, targetRegion, allocatedStorageGb, {
        database: engine,
        multiAz: isMultiAz,
      });

    if (storagePrice) {
      if (storagePrice.attributes?.pricing_source === "local") {
        notes.push(
          `DB storage priced at the ${storageType} block storage rate; database-specific storage rates are not modeled`,
        );
        if (isMultiAz)
          notes.push(
            "Multi-AZ enabled: storage is priced once at the supplied rate, with no Multi-AZ adjustment",
          );
      }
      storageMonthlyCost = storagePrice.price_per_unit * allocatedStorageGb;
      noteAssumption(notes, storagePrice);
      breakdown.push({
        description: `DB storage ${storageType} (${allocatedStorageGb} GB)`,
        unit: "GB-Mo",
        quantity: allocatedStorageGb,
        unit_price: storagePrice.price_per_unit,
        monthly_cost: storageMonthlyCost,
      });
    }
  }

  const totalMonthly = instanceMonthlyCost + storageMonthlyCost;

  return makeCostEstimate({
    resource,
    provider: targetProvider,
    region: targetRegion,
    monthlyCost: totalMonthly,
    breakdown,
    confidence: mappedInstance ? "high" : "low",
    notes,
    pricingSource: pricingSource,
  });
}
