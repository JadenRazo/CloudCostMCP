import type { CloudProvider, ResourceInventory } from "../types/index.js";

// One region prices a whole estimate. Every parser chooses it here, from what
// the provider configuration and the resources declare.

export const REGION_DEFAULTS: Record<CloudProvider, string> = {
  aws: "us-east-1",
  azure: "eastus",
  gcp: "us-central1",
};

export const UNREAD_REGION =
  "The region could not be read. Pass a region, write it as a literal or supply its variable.";
/** Kept when the caller passes a region: one region may not fit every resource. */
export const UNREAD_REGIONS =
  "More than one region may be in use and not every one could be read. Every resource is priced in one region. Write each region as a literal or supply its variable.";
/** Cleared only by passing the region the resources declare. */
export const unreadBeside = (region: string) =>
  `The provider region could not be read, and resources declare ${region}. Pass ${region} if every resource is there, or supply the provider region.`;
export const SEVERAL_REGIONS =
  "Resources declare more than one region. Every resource is priced in one region, so estimate each region on its own.";

/** A region that a provider configuration declares, or that it wrote unreadably. */
export interface ProviderRegion {
  declared?: string;
  unreadable: boolean;
  /** The expression that could not be read. The same one on a resource is the same region. */
  written?: string;
}

/** A module call, as far as it takes to tell where an expression was written. */
export interface ModuleCall {
  /** The names of the calls from the root, as in "/app/db". */
  path: string;
  /** The inputs as the caller wrote them. */
  inputs: Record<string, unknown>;
  caller?: ModuleCall;
}

/** What resources say about where they are. */
export interface RegionEvidence {
  named: Partial<Record<CloudProvider, Set<string>>>;
  /** Places written but not resolved, such as an unset variable or a local, with their module. */
  unreadable: Partial<Record<CloudProvider, Set<string>>>;
  /** Took the place from another resource, which may itself name it. */
  referenced: Set<CloudProvider>;
  /** Used a provider configuration, other than the main one, whose region does not resolve. */
  unreadableAlias: Set<CloudProvider>;
  /** Regions of aliased provider configurations, keyed as in "aws.west". */
  aliases: Map<string, ProviderRegion>;
  /** The module being read. Undefined in the root module. */
  module?: ModuleCall;
}

export function regionEvidence(aliases = new Map<string, ProviderRegion>()): RegionEvidence {
  return {
    named: {},
    unreadable: {},
    referenced: new Set(),
    unreadableAlias: new Set(),
    aliases,
  };
}

const PLACE_KEYS: Record<CloudProvider, readonly string[]> = {
  aws: ["region", "availability_zone", "arn"],
  azure: ["location"],
  gcp: ["zone", "region", "location"],
};

// A zone lies inside a region, so two unread zones do not show two regions.
const ZONE_KEYS = new Set(["zone", "availability_zone"]);
const UNREAD_ZONE = "";
// One expression that differs for each instance.
const PER_INSTANCE = /\b(?:each|count)\./;

const AWS_REGION = /^[a-z]{2}(?:-[a-z]+)+-\d+$/;
// "us-east-1a", or a local zone such as "us-west-2-lax-1a".
const AWS_ZONE = /^([a-z]{2}(?:-[a-z]+)+?-\d+)(?:[a-z]|-[a-z0-9]+-\d+[a-z])$/;
const GCP_PLACE = /^([a-z]+-[a-z]+\d+)(?:-[a-z])?$/;
const REFERENCE = /^\$\{(?!(?:var|local|each|count)\.)[a-z_][\w-]*\.[^\s(){}?:]+\}$/i;

/** The region a literal place is in. Undefined for a global or multi-region place. */
export function regionOf(provider: CloudProvider, key: string, place: string): string | undefined {
  switch (provider) {
    case "aws":
      if (key === "arn") {
        const region = place.split(":")[3] ?? "";
        return place.startsWith("arn:aws") && AWS_REGION.test(region) ? region : undefined;
      }
      return AWS_REGION.test(place) ? place : AWS_ZONE.exec(place)?.[1];
    case "azure": {
      // "West Europe" and "westeurope" name the same location.
      if (!/^[a-z0-9 ]+$/i.test(place)) return undefined;
      const location = place.toLowerCase().replace(/ /g, "");
      return location && location !== "global" ? location : undefined;
    }
    case "gcp":
      // State files can hold a zone or region as the last part of a URL.
      return GCP_PLACE.exec((place.split("/").pop() ?? "").toLowerCase())?.[1];
  }
}

const WHOLE_VARIABLE = /^\$\{var\.([^}]+)\}$/;

/**
 * Names an unread place by the module that wrote its expression. One local name
 * in two modules is two places. A module input is the place its caller wrote.
 */
function writtenIn(module: ModuleCall | undefined, written: unknown, place: string): string {
  for (let call = module; call; call = call.caller) {
    const input = typeof written === "string" ? WHOLE_VARIABLE.exec(written)?.[1] : undefined;
    if (input === undefined || !Object.hasOwn(call.inputs, input)) return `${call.path}:${place}`;
    written = call.inputs[input];
  }
  return place;
}

/**
 * Records where a resource says it is, and returns its region when that can be
 * read. `written` holds the values before variables were substituted.
 */
export function noteRegion(
  provider: CloudProvider,
  values: Record<string, unknown>,
  evidence: RegionEvidence,
  written: Record<string, unknown> = values,
): string | undefined {
  const unresolved: string[] = [];
  for (const key of PLACE_KEYS[provider]) {
    const place = values[key];
    if (typeof place !== "string" || place === "") continue;
    const region = regionOf(provider, key, place);
    if (region) {
      (evidence.named[provider] ??= new Set()).add(region);
      return region;
    }
    // A template expression. Other text is a literal that names no one region.
    if (!place.includes("${") && !place.startsWith("[")) continue;
    if (REFERENCE.test(place)) evidence.referenced.add(provider);
    else
      unresolved.push(
        ZONE_KEYS.has(key) ? UNREAD_ZONE : writtenIn(evidence.module, written[key], place),
      );
  }
  for (const place of unresolved) (evidence.unreadable[provider] ??= new Set()).add(place);
  return undefined;
}

/** Records the region of an aliased provider configuration that something uses. */
export function noteAlias(
  provider: CloudProvider,
  configuration: unknown,
  evidence: RegionEvidence,
): void {
  if (typeof configuration !== "string") return;
  const alias = evidence.aliases.get(configuration.replace(/^\$\{|\}$/g, ""));
  if (alias) noteConfiguration(provider, alias, evidence);
}

/** Records the region of a provider configuration other than the main one. */
export function noteConfiguration(
  provider: CloudProvider,
  configuration: ProviderRegion,
  evidence: RegionEvidence,
): void {
  if (configuration.declared) (evidence.named[provider] ??= new Set()).add(configuration.declared);
  else if (configuration.unreadable) evidence.unreadableAlias.add(provider);
}

/**
 * The one region to price in: the provider configuration's, else the one region
 * resources declare, else the provider default. Warns when that region could
 * not be read or does not hold for every resource.
 */
export function chooseRegion(
  provider: CloudProvider,
  configured: ProviderRegion,
  evidence: RegionEvidence,
  warnings: string[],
): string {
  const named = [...(evidence.named[provider] ?? [])];
  const region = configured.declared ?? (named.length === 1 ? named[0] : REGION_DEFAULTS[provider]);
  const unread = [...(evidence.unreadable[provider] ?? [])];
  const places = unread.filter((place) => place !== UNREAD_ZONE);
  // Every region in use as far as it was written, read or not.
  const known = new Set([...named, ...(configured.declared ? [configured.declared] : [])]);
  const written = new Set([...places, ...(configured.written ? [configured.written] : [])]);
  const unreadSeveral =
    evidence.unreadableAlias.has(provider) ||
    places.some((place) => PER_INSTANCE.test(place)) ||
    (places.length > 0 && written.size + known.size > 1);
  const unreadOne =
    configured.unreadable ||
    (!configured.declared &&
      (unread.length > 0 || (named.length === 0 && evidence.referenced.has(provider))));
  if (unreadSeveral) warnings.push(UNREAD_REGIONS);
  else if (configured.unreadable && named.length === 1) warnings.push(unreadBeside(named[0]));
  else if (unreadOne) warnings.push(UNREAD_REGION);
  if (named.some((name) => name !== region)) warnings.push(SEVERAL_REGIONS);
  return region;
}

/** Drops the unread-region warning that the region the caller passed settles. */
export function forRegion(inventory: ResourceInventory, region?: string): ResourceInventory {
  if (!region) return inventory;
  const settled = [
    UNREAD_REGION,
    unreadBeside(regionOf(inventory.provider, "region", region) ?? region),
  ];
  return {
    ...inventory,
    parse_warnings: inventory.parse_warnings.filter((warning) => !settled.includes(warning)),
  };
}
