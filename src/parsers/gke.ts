import type { ParsedResource } from "../types/index.js";

const CLUSTER_REFERENCE =
  /^\$\{google_container_cluster\.([\w-]+)(?:\[[^\]]*\])?\.(?:name|id|self_link)\}$/;

/**
 * The clusters a node pool's `cluster` argument can mean. A reference names a
 * cluster resource, in whichever module it was written. A plain name, or the
 * last part of a cluster id, also has to be in the pool's location, and in its
 * project where both say one.
 */
function clustersOf(pool: ParsedResource, clusters: ParsedResource[]): ParsedResource[] {
  const {
    cluster: written,
    zone: location,
    gke_project: ownProject,
  } = pool.attributes as Record<string, unknown>;
  if (typeof written !== "string") return [];
  const reference = CLUSTER_REFERENCE.exec(written)?.[1];
  if (reference) return clusters.filter((cluster) => cluster.name === reference);
  if (written.includes("${") || typeof location !== "string") return [];
  const name = written.split("/").pop();
  // A cluster id names the project itself.
  const project = /projects\/([^/]+)\//.exec(written)?.[1] ?? ownProject;
  return clusters.filter(
    ({ attributes }) =>
      attributes.cluster_name === name &&
      attributes.zone === location &&
      (project === undefined ||
        attributes.gke_project === undefined ||
        attributes.gke_project === project),
  );
}

/**
 * Settles what only the whole inventory shows about GKE nodes, and drops the
 * names used to do it.
 *
 * A node pool with no node_locations of its own runs in its cluster's zones, so
 * its location alone does not say how many zones its count applies to. It is
 * marked unread unless its cluster is here and adds no zones.
 *
 * Node pools declared inside a cluster are not priced, so the cluster is marked.
 * A plan, state or stack file (`computed`) can also list a cluster's default
 * pool and its separately managed ones there. Those are priced on their own.
 */
export function settleGkeNodes(resources: ParsedResource[], computed = false): void {
  const clusters = resources.filter((r) => r.type === "google_container_cluster");
  const pools = resources.filter((r) => r.type === "google_container_node_pool");

  const managed = new Map<ParsedResource, Set<unknown>>();
  const addsZones = ({ attributes: { node_locations: zones } }: ParsedResource) =>
    Array.isArray(zones) ? zones.length > 0 : zones !== undefined;
  for (const pool of pools) {
    const matches = clustersOf(pool, clusters);
    const {
      cluster: _cluster,
      gke_project: _project,
      pool_name: name,
      node_locations: own,
      ...rest
    } = pool.attributes;
    if (name !== undefined)
      for (const cluster of matches)
        managed.set(cluster, (managed.get(cluster) ?? new Set()).add(name));
    if (own !== undefined && !(Array.isArray(own) && own.length === 0))
      pool.attributes = { ...rest, node_locations: own };
    else
      pool.attributes =
        matches.length === 0 || matches.some(addsZones)
          ? { ...rest, node_locations: "cluster" }
          : rest;
  }

  for (const cluster of clusters) {
    const {
      inline_node_pools: names,
      cluster_name: _name,
      gke_project: _project,
      ...rest
    } = cluster.attributes;
    const listed: unknown[] = Array.isArray(names) ? names : [];
    // The default pool is priced from the cluster's own count, when it has one.
    const pricedElsewhere = (name: unknown) =>
      computed &&
      ((name === "default-pool" && Number(rest.node_count) > 0) ||
        managed.get(cluster)?.has(name) === true);
    cluster.attributes = listed.every(pricedElsewhere)
      ? rest
      : { ...rest, inline_node_pools: true };
  }
}
