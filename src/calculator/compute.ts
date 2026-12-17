import type { ParsedResource } from "../types/resources.js";
import { makeCostEstimate, noteAssumption } from "./estimate-factory.js";
import type { CloudProvider } from "../types/resources.js";
import type { CostEstimate, CostLineItem } from "../types/pricing.js";
import type { PricingEngine } from "../pricing/pricing-engine.js";
import { Unavailable } from "../pricing/policy.js";
import { mapInstance } from "../mapping/instance-mapper.js";
import { mapStorageType } from "../mapping/storage-mapper.js";

export async function calculateComputeCost(
  resource: ParsedResource,
  targetProvider: CloudProvider,
  targetRegion: string,
  pricingEngine: PricingEngine,
  monthlyHours: number = 730,
): Promise<CostEstimate> {
  const notes: string[] = [];
  const breakdown: CostLineItem[] = [];

  // Determine source instance type attribute regardless of provider.
  const sourceInstanceType =
    resource.attributes.instance_type ??
    resource.attributes.vm_size ??
    resource.attributes.machine_type ??
    "";

  // Map instance type to target provider.
  const mappedInstance = sourceInstanceType
    ? mapInstance(sourceInstanceType, resource.provider, targetProvider)
    : null;

  let confidence: "high" | "medium" | "low" = "low";
  let specBasedMapping = false;

  if (!mappedInstance) {
    notes.push(
      `No instance mapping found for ${sourceInstanceType} (${resource.provider} -> ${targetProvider})`,
    );
  } else {
    // Check whether the mapping came from the direct table or was approximate.
    // We infer this by checking if the instance map contains an exact entry;
    // the mapper itself returns null for both "not found" and "spec-fallback"
    // scenarios without exposing which path was taken. We approximate by
    // looking at whether instance names are literally the same shape.
    const { getInstanceMap } = await import("../data/loader.js");
    const im = getInstanceMap();
    const dirKey = `${resource.provider}_to_${targetProvider}` as keyof typeof im;
    const directMap = im[dirKey] as Record<string, string> | undefined;
    const isExact =
      resource.provider === targetProvider || directMap?.[sourceInstanceType] === mappedInstance;
    confidence = isExact ? "high" : "medium";

    if (!isExact) {
      specBasedMapping = true;
      notes.push(
        `Instance mapping for ${sourceInstanceType} -> ${mappedInstance} is an approximate spec-based match`,
      );
    }
  }

  const effectiveInstance = mappedInstance ?? sourceInstanceType;

  // Fetch compute price.
  if (!effectiveInstance)
    throw new Unavailable("Missing compute instance type. Resolve attributes.");
  // Rates are for shared tenancy. A dedicated instance or host costs more.
  const tenancy: unknown = resource.attributes.tenancy;
  if (tenancy !== undefined && tenancy !== null && tenancy !== "default")
    throw new Unavailable("Dedicated tenancy is not priced. Only default tenancy is.");
  const computePrice = await pricingEngine
    .getProvider(targetProvider)
    .getComputePrice(
      effectiveInstance,
      targetRegion,
      resource.attributes.os ?? (resource.type.includes("windows") ? "Windows" : "Linux"),
    );
  if (specBasedMapping) notes.push("Spec-based mapping applied.");
  const pricingSource = computePrice.attributes.pricing_source === "local" ? "local" : "live";
  const hourlyPrice = computePrice.price_per_unit;
  const computeMonthlyCost = hourlyPrice * monthlyHours;
  breakdown.push({
    description: effectiveInstance + " compute (" + monthlyHours + "h/month)",
    unit: "Hrs",
    quantity: monthlyHours,
    unit_price: hourlyPrice,
    monthly_cost: computeMonthlyCost,
  });
  // Add root block device / disk storage cost if specified.
  let storageMonthlyCost = 0;
  const rootDisk = resource.attributes.root_block_device as
    | { volume_type?: string; volume_size?: number }
    | undefined;
  const storageType = rootDisk?.volume_type ?? resource.attributes.storage_type;
  const storageSizeGb = rootDisk?.volume_size ?? resource.attributes.storage_size_gb;

  // A disk of unknown size cannot be priced and is not free, so the resource
  // stays unpriced. A disk of known size and undeclared type is priced as
  // general purpose storage, and the estimate says so.
  if (
    storageSizeGb === undefined
      ? Boolean(rootDisk || storageType)
      : !(Number.isFinite(storageSizeGb) && storageSizeGb > 0)
  )
    throw new Unavailable("Specify root disk type and positive size.");

  if (storageSizeGb) {
    const mappedStorageType = storageType
      ? (mapStorageType(storageType, resource.provider, targetProvider) ?? storageType)
      : (mapStorageType("gp3", "aws", targetProvider) ?? "gp3");
    if (!storageType)
      notes.push(
        `Root disk type not declared; priced as ${mappedStorageType} general purpose storage`,
      );

    const storagePrice = await pricingEngine
      .getProvider(targetProvider)
      .getStoragePrice(mappedStorageType, targetRegion, storageSizeGb);

    storageMonthlyCost = storagePrice.price_per_unit * storageSizeGb;
    noteAssumption(notes, storagePrice);
    breakdown.push({
      description: `Root disk ${mappedStorageType} (${storageSizeGb} GB)`,
      unit: "GB-Mo",
      quantity: storageSizeGb,
      unit_price: storagePrice.price_per_unit,
      monthly_cost: storageMonthlyCost,
    });
  }

  const totalMonthly = computeMonthlyCost + storageMonthlyCost;

  return makeCostEstimate({
    resource,
    provider: targetProvider,
    region: targetRegion,
    monthlyCost: totalMonthly,
    breakdown,
    confidence,
    notes,
    pricingSource,
  });
}
