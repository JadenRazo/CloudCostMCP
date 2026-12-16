import type { ParsedResource } from "../types/resources.js";
import { makeCostEstimate, noteAssumption } from "./estimate-factory.js";
import type { CloudProvider } from "../types/resources.js";
import type { CostEstimate, CostLineItem } from "../types/pricing.js";
import type { PricingEngine } from "../pricing/pricing-engine.js";
import { calculateComputeCost } from "./compute.js";
import { Unavailable } from "../pricing/policy.js";

const GKE_TYPES = new Set(["google_container_cluster", "google_container_node_pool"]);
const ZONE = /^[a-z]+-[a-z]+\d+-[a-z]$/;

/**
 * How many zones a GKE node count applies to. GKE counts nodes per zone, so a
 * count is priced only when the zones can be read. A node pool's node_locations
 * is all of its zones. A zonal cluster's is the zones added to its own. The
 * parser marks a pool whose cluster may add zones. A regional location runs
 * nodes in zones this tool cannot see, and one zone is not assumed.
 */
function gkeZones(resource: ParsedResource): number {
  const isPool = resource.type === "google_container_node_pool";
  const written: unknown = resource.attributes.node_locations;
  const zones =
    Array.isArray(written) && written.every((z) => typeof z === "string" && ZONE.test(z))
      ? (written as string[])
      : undefined;
  if (isPool && zones && zones.length > 0) return new Set(zones).size;
  const location: unknown = resource.attributes.zone;
  if (typeof location === "string" && ZONE.test(location)) {
    if (written === undefined) return 1;
    if (!isPool && zones) return new Set([location, ...zones]).size;
  }
  throw new Unavailable(
    "GKE counts nodes per zone and the zones cannot be read here. Use a zonal cluster, or set node_locations on the node pool.",
  );
}

/**
 * Prices a node group or node pool: one node's compute, times the declared
 * node count. The count is never assumed. A group priced as one node would be
 * reported as a complete price.
 */
export async function calculateNodeGroupCost(
  resource: ParsedResource,
  targetProvider: CloudProvider,
  targetRegion: string,
  pricingEngine: PricingEngine,
  monthlyHours: number = 730,
): Promise<CostEstimate> {
  const declared: unknown = resource.attributes.node_count ?? resource.attributes.min_node_count;
  if (declared === undefined || declared === null)
    throw new Unavailable("Declare the node count. None is assumed.");
  if (typeof declared !== "number" || !Number.isInteger(declared) || declared < 0)
    throw new Unavailable("Cannot read the node count. Set a whole number.");
  const zones = declared > 0 && GKE_TYPES.has(resource.type) ? gkeZones(resource) : 1;
  const nodes = declared * zones;

  const node = await calculateComputeCost(
    resource,
    targetProvider,
    targetRegion,
    pricingEngine,
    monthlyHours,
  );
  // Multiply the unrounded line items, so cents do not drift with the count.
  const perNode = node.breakdown.reduce((sum, item) => sum + item.monthly_cost, 0);
  const notes = [...node.notes];
  if (resource.attributes.node_count === undefined)
    notes.push(`Node count not declared; priced at the autoscaling minimum of ${declared}`);
  notes.push(
    zones > 1
      ? `${nodes} nodes priced: ${declared} in each of ${zones} zones`
      : `${nodes} nodes priced`,
  );
  if (resource.attributes.max_node_count !== undefined)
    notes.push("Autoscaling above this count is not priced");

  return makeCostEstimate({
    resource,
    provider: targetProvider,
    region: targetRegion,
    monthlyCost: perNode * nodes,
    breakdown: node.breakdown.map((item) => ({
      ...item,
      description: `${nodes}x ${item.description}`,
      quantity: item.quantity * nodes,
      monthly_cost: item.monthly_cost * nodes,
    })),
    confidence: node.confidence,
    notes,
    pricingSource: node.pricing_source,
  });
}

/**
 * Calculates the monthly cost for a Kubernetes cluster (EKS/AKS/GKE).
 *
 * Cost components:
 *  1. Control plane: hourly_price * monthly_hours
 *  2. Node groups: if node_count is available on the cluster resource itself,
 *     the compute cost per node is estimated and multiplied by node_count.
 *
 * Node group resources (aws_eks_node_group, google_container_node_pool, etc.)
 * should be costed separately through calculateComputeCost; this function
 * handles only the cluster-level control plane charges.
 */
export async function calculateKubernetesCost(
  resource: ParsedResource,
  targetProvider: CloudProvider,
  targetRegion: string,
  pricingEngine: PricingEngine,
  monthlyHours: number = 730,
): Promise<CostEstimate> {
  if (resource.attributes.inline_node_pools === true)
    throw new Unavailable(
      "Node pools declared inside a GKE cluster are not priced. Declare each as google_container_node_pool.",
    );
  const notes: string[] = [];
  const breakdown: CostLineItem[] = [];

  // Control plane pricing.
  const k8sPrice = await pricingEngine.getProvider(targetProvider).getKubernetesPrice(targetRegion);

  let totalMonthly = 0;
  const pricingSource = "local" as const;

  if (k8sPrice) {
    const controlPlaneCost = k8sPrice.price_per_unit * monthlyHours;
    noteAssumption(notes, k8sPrice);
    breakdown.push({
      description: `Kubernetes control plane (${monthlyHours}h/month)`,
      unit: "Hrs",
      quantity: monthlyHours,
      unit_price: k8sPrice.price_per_unit,
      monthly_cost: controlPlaneCost,
    });
    totalMonthly += controlPlaneCost;
  } else {
    notes.push(`No pricing data found for ${resource.type} in ${targetRegion}`);
  }

  // Optional: node group cost if node_count is embedded in cluster attributes.
  // A GKE cluster whose default pool is removed has no nodes of its own, and a
  // GKE count is per zone.
  const removed = resource.attributes.remove_default_node_pool === true;
  if (removed) notes.push("Default node pool removed; nodes are priced on their node pools");
  const perZone = removed
    ? undefined
    : (resource.attributes.node_count ?? resource.attributes.min_node_count);
  const zones = perZone && perZone > 0 && GKE_TYPES.has(resource.type) ? gkeZones(resource) : 1;
  const nodeCount = perZone === undefined ? undefined : perZone * zones;

  const nodeInstanceType =
    resource.attributes.instance_type ??
    resource.attributes.vm_size ??
    resource.attributes.machine_type;
  if (!removed && nodeCount === undefined) {
    if (nodeInstanceType) throw new Unavailable("Declare the node count. None is assumed.");
    if (resource.type === "google_container_cluster")
      notes.push("No nodes are declared on the cluster; only the control plane is priced");
  }

  if (nodeCount && nodeCount > 0) {
    if (nodeInstanceType) {
      // Construct a synthetic compute resource for a single node to price it.
      const nodeResource: ParsedResource = {
        ...resource,
        id: `${resource.id}/node`,
        type: "compute_node",
        name: `${resource.name}-node`,
        attributes: {
          instance_type: nodeInstanceType,
          vm_size: nodeInstanceType,
          machine_type: nodeInstanceType,
        },
      };

      const nodeCostEstimate = await calculateComputeCost(
        nodeResource,
        targetProvider,
        targetRegion,
        pricingEngine,
        monthlyHours,
      );

      // Sum the unrounded line items: rounding one node to cents first would
      // multiply the rounding error by the node count.
      const perNodeCost = nodeCostEstimate.breakdown.reduce(
        (sum, item) => sum + item.monthly_cost,
        0,
      );
      const nodeGroupCost = perNodeCost * nodeCount;
      breakdown.push({
        description: `${nodeCount}x node (${nodeInstanceType}) compute`,
        unit: "nodes",
        quantity: nodeCount,
        unit_price: perNodeCost,
        monthly_cost: nodeGroupCost,
      });
      totalMonthly += nodeGroupCost;
      for (const note of nodeCostEstimate.notes) if (!notes.includes(note)) notes.push(note);
      notes.push(`Node cost estimated for ${nodeCount} nodes of type ${nodeInstanceType}`);
    } else {
      throw new Unavailable(
        "Node count set without a node instance type. Add the node type to price the nodes.",
      );
    }
  }

  return makeCostEstimate({
    resource,
    provider: targetProvider,
    region: targetRegion,
    monthlyCost: totalMonthly,
    breakdown,
    confidence: k8sPrice ? "medium" : "low",
    notes,
    pricingSource: pricingSource,
  });
}
