import type { ParsedResource } from "../types/index.js";

/**
 * Settles what only the whole inventory shows about GKE nodes.
 *
 * A node pool with no node_locations of its own runs in the cluster's zones, so
 * its location alone does not say how many zones its count applies to. It is
 * marked unread unless every cluster here is known to add no zones.
 *
 * Node pools declared inside a cluster are not priced, so the cluster is marked.
 * A plan or state file (`computed`) lists every pool inside its cluster,
 * separately managed ones included, so there only the excess counts.
 */
export function settleGkeNodes(resources: ParsedResource[], computed = false): void {
  const clusters = resources.filter((r) => r.type === "google_container_cluster");
  const pools = resources.filter((r) => r.type === "google_container_node_pool");

  const addsZones = clusters.some(({ attributes: { node_locations: zones } }) =>
    Array.isArray(zones) ? zones.length > 0 : zones !== undefined,
  );
  for (const pool of pools) {
    const own: unknown = pool.attributes.node_locations;
    if (own !== undefined && !(Array.isArray(own) && own.length === 0)) continue;
    const { node_locations: _none, ...rest } = pool.attributes;
    pool.attributes =
      clusters.length === 0 || addsZones ? { ...rest, node_locations: "cluster" } : rest;
  }

  const inline = (cluster: ParsedResource): unknown[] => {
    const names: unknown = cluster.attributes.inline_node_pools;
    if (!Array.isArray(names)) return [];
    return computed ? names.filter((name) => name !== "default-pool") : names;
  };
  const total = clusters.reduce((sum, cluster) => sum + inline(cluster).length, 0);
  const unpriced = computed ? total > pools.length : total > 0;
  for (const cluster of clusters) {
    const { inline_node_pools: _names, ...rest } = cluster.attributes;
    cluster.attributes =
      unpriced && inline(cluster).length > 0 ? { ...rest, inline_node_pools: true } : rest;
  }
}
