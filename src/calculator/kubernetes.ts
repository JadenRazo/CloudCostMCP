import type { ParsedResource } from "../types/resources.js";
import { makeCostEstimate, noteAssumption } from "./estimate-factory.js";
import type { CloudProvider } from "../types/resources.js";
import type { CostEstimate, CostLineItem } from "../types/pricing.js";
import type { PricingEngine } from "../pricing/pricing-engine.js";
import { calculateComputeCost } from "./compute.js";
import { Unavailable } from "../pricing/policy.js";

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
  const nodeCount = resource.attributes.node_count ?? resource.attributes.min_node_count;

  if (nodeCount && nodeCount > 0) {
    const nodeInstanceType =
      resource.attributes.instance_type ??
      resource.attributes.vm_size ??
      resource.attributes.machine_type;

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
