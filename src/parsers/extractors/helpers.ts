import type { ResourceAttributes } from "../../types/index.js";
import { sanitizeForMessage } from "../../util/sanitize.js";

export type AttributeExtractor = (block: Record<string, unknown>) => ResourceAttributes;

/**
 * Attempt to read a nested block list and return the first element, or an
 * empty object when the structure is absent.
 */
export function firstBlock(block: Record<string, unknown>, key: string): Record<string, unknown> {
  const nested = block[key];
  if (Array.isArray(nested) && nested.length > 0) {
    return nested[0] as Record<string, unknown>;
  }
  // A map argument, such as Cloud Run's limits, arrives as a plain object.
  if (nested !== null && typeof nested === "object" && !Array.isArray(nested)) {
    return nested as Record<string, unknown>;
  }
  return {};
}

/**
 * Coerce an attribute value to a display string. Scalars keep their natural
 * String() form; objects/arrays are JSON-encoded instead of collapsing to
 * "[object Object]".
 */
export function coerceToString(v: unknown): string {
  if (typeof v === "string") return v;
  if (
    typeof v === "number" ||
    typeof v === "boolean" ||
    typeof v === "bigint" ||
    typeof v === "symbol" ||
    typeof v === "function" ||
    typeof v === "undefined"
  ) {
    return String(v);
  }
  return JSON.stringify(v);
}

export function str(v: unknown): string | undefined {
  return typeof v === "string" && v ? v : undefined;
}

export function num(v: unknown): number | undefined {
  if (typeof v === "number") return v;
  if (typeof v === "string") {
    const n = Number(v);
    return isNaN(n) ? undefined : n;
  }
  return undefined;
}

export function bool(v: unknown): boolean | undefined {
  if (typeof v === "boolean") return v;
  if (v === "true") return true;
  if (v === "false") return false;
  return undefined;
}

// Numbers and booleans a calculator reads. One that was written but could not
// be read, such as an unresolved variable or a template reference, is never
// replaced by a default: the price that followed would be reported as complete.
const COST_INPUTS = new Set([
  "storage_size_gb",
  "multi_az",
  "node_count",
  "min_node_count",
  "remove_default_node_pool",
  "memory_size",
  "timeout",
  "read_capacity",
  "write_capacity",
  "fifo_queue",
  "fifo_topic",
  "instance_count",
  "volume_size",
  "capacity",
  "throughput",
]);

/** Terraform reads a null argument as one that was not written. */
export function withoutNulls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutNulls);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, v]) => v !== null)
      .map(([k, v]) => [k, withoutNulls(v)]),
  );
}

/**
 * Names the cost inputs an extractor set to undefined. An extractor sets a key
 * only when its argument was written, so undefined means it could not be read.
 */
export function unreadableKeys(attributes: ResourceAttributes): string[] {
  return Object.keys(attributes).filter(
    (key) => attributes[key] === undefined && COST_INPUTS.has(key),
  );
}

/**
 * Reads values for a mapper that sets every key, and names the ones that were
 * written but could not be read.
 */
export function reader() {
  const unreadable: string[] = [];
  const read =
    <T>(parse: (value: unknown) => T | undefined) =>
    (name: string, value: unknown): T | undefined => {
      const parsed = parse(value);
      if (parsed === undefined && value !== undefined && value !== null) unreadable.push(name);
      return parsed;
    };
  return {
    unreadable,
    number: read(num),
    flag: read(bool),
    text: read((value) => (typeof value === "string" ? value : undefined)),
  };
}

export type Reader = ReturnType<typeof reader>;

/** How many blocks were written. One that is not a list counts as one. */
export function countOf(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  return Array.isArray(value) ? value.length : 1;
}

/** The names of GKE node pools declared inside a cluster. */
export function poolNames(value: unknown): unknown[] | undefined {
  if (value === undefined || value === null) return undefined;
  const pools: unknown[] = Array.isArray(value) ? value : [value];
  return pools.map((pool) =>
    pool && typeof pool === "object" ? ((pool as Record<string, unknown>).name ?? null) : null,
  );
}

/** Lambda architectures, kept as written when they are not a list of names. */
export function lambdaArchitecture(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (!Array.isArray(value) || !value.every((name) => typeof name === "string"))
    return { architectures: value };
  return value.length > 0 ? { architecture: value[0] } : {};
}

/** Records unreadable cost inputs on the resource, which leaves it unpriced, and warns. */
export function noteUnreadable(
  attributes: ResourceAttributes,
  names: string[],
  id: string,
  warnings: string[],
): void {
  if (names.length === 0) return;
  attributes.unreadable = [...new Set(names)];
  warnings.push(
    `Resource "${sanitizeForMessage(id)}" has ${attributes.unreadable.join(", ")} that could not be read, ` +
      "so it is left unpriced. Write a literal value or supply its variable.",
  );
}
