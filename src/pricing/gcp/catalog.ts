/**
 * Required on-demand portion of gcosts' generator, adapted from
 * Cyclenerd/google-cloud-pricing-cost-calculator at ac8edd2734343d1f43a759694c7a3569cea6931f.
 * Copyright 2022-2025 Nils Knieling. Licensed under Apache-2.0;
 * see data/gcp/LICENSE and THIRD_PARTY_NOTICES.md for attribution and changes.
 */
import { parseCsvLine } from "../aws/csv-parser.js";

export interface CatalogSku {
  skuId: string;
  description: string;
  category: {
    serviceDisplayName: string;
    resourceFamily: string;
    resourceGroup: string;
    usageType: string;
  };
  serviceRegions: string[];
  pricingInfo: Array<{
    effectiveTime: string;
    pricingExpression: {
      usageUnit: string;
      tieredRates: Array<{
        startUsageAmount?: number;
        unitPrice: { currencyCode: string; units?: string; nanos?: number };
      }>;
    };
  }>;
}

export interface MachineDefinition {
  cpu: number;
  ram: number;
  a100?: number;
  "a100-80gb"?: number;
  "local-ssd"?: number;
}

interface MappingRule {
  id: string;
  service: string;
  family: string;
  group: string;
  description: RegExp;
}

export function parseCatalogMappings(csv: string): MappingRule[] {
  return csv
    .trim()
    .split(/\r?\n/)
    .slice(1)
    .map((line) => parseCsvLine(line))
    .filter((row) => row[1])
    .map(([id, service, family, group, description]) => ({
      id,
      service,
      family,
      group,
      // SQLite LIKE semantics: % and _ are wildcards; later CSV rows win.
      description: new RegExp(
        "^" +
          description
            .split("")
            .map((c) =>
              c === "%" ? ".*" : c === "_" ? "." : c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
            )
            .join("") +
          "$",
        "i",
      ),
    }));
}

export function catalogMapping(sku: CatalogSku, rules: MappingRule[]): string | undefined {
  const c = sku.category;
  for (let i = rules.length - 1; i >= 0; i--) {
    const rule = rules[i];
    if (
      rule.service === c.serviceDisplayName &&
      rule.family === c.resourceFamily &&
      rule.group === c.resourceGroup &&
      rule.description.test(sku.description)
    )
      return rule.id;
  }
  return undefined;
}

// Google documents the latest price as effective within the last 12 hours. The
// stamps recorded by this repository's refreshes are daily ones at midnight
// Pacific time (2026-10-07T07:00Z, 2026-12-07T08:00Z, 2026-12-12T08:00Z), and
// the next one is published some hours after its own time. Until it is, the
// newest stamp is more than a day old. The limit here was 24 hours, which
// failed the refresh and the Health smoke test in that window: on 2026-12-13
// the catalog passed at 06:54Z and failed from 08:25Z. Compute Engine's new
// stamp appeared between 12:12Z and 12:28Z; Cloud Storage still served the
// 2026-12-12T08:00Z one at 12:42Z, 28.7 hours old. Both workflows are
// scheduled just after 12:00Z. 48 hours covers one late daily stamp, and a
// catalog that has stopped updating still fails within two days. Never
// substitute our clock for its date.
export const MAX_CURRENT_PRICE_AGE_MS = 48 * 3_600_000;

/** Accept only a flat USD rate starting at zero usage. */
export function catalogRate(sku: CatalogSku, expectedUnit: string, now = Date.now()): number {
  const info = sku.pricingInfo.at(-1);
  const effective = Date.parse(info?.effectiveTime ?? "");
  if (
    !Number.isFinite(effective) ||
    effective > now ||
    now - effective > MAX_CURRENT_PRICE_AGE_MS
  ) {
    // Say which of the three it was. On 2026-12-13 a run at 10:24Z failed on
    // a price stamped 2026-12-12T08:00:00Z, 26 hours old, and the bare message
    // could not tell that from a retired SKU or a price scheduled for later.
    throw new Error(
      `SKU ${sku.skuId} has missing, future or stale current pricing ` +
        `(${sku.pricingInfo.length} pricing entries, latest effective ` +
        `${info?.effectiveTime ?? "absent"}, checked ${new Date(now).toISOString()}; ` +
        `${JSON.stringify(sku.description)})`,
    );
  }
  const expression = info!.pricingExpression;
  if (expression.usageUnit !== expectedUnit) {
    throw new Error(`SKU ${sku.skuId}: expected ${expectedUnit}, got ${expression.usageUnit}`);
  }
  const rates = expression.tieredRates;
  if (!rates.length) throw new Error(`SKU ${sku.skuId} has no pricing tiers`);
  const values = rates.map(({ unitPrice: money }) => {
    if (
      (money.units === undefined && money.nanos === undefined) ||
      (money.units !== undefined && (typeof money.units !== "string" || !/^\d+$/.test(money.units)))
    )
      throw Error();
    const units = Number(money.units ?? "0");
    const nanos = money.nanos ?? 0;
    if (
      money.currencyCode !== "USD" ||
      !Number.isSafeInteger(units) ||
      !Number.isInteger(nanos) ||
      nanos < 0 ||
      nanos >= 1e9 ||
      units < 0
    ) {
      throw new Error(`SKU ${sku.skuId} has invalid USD money`);
    }
    return units + nanos / 1e9;
  });
  const price = values.at(-1)!;
  if (rates.length !== 1 || (rates[0].startUsageAmount ?? 0) !== 0) {
    throw new Error(`SKU ${sku.skuId} has unsupported variable pricing tiers`);
  }
  return price;
}

export function machineComponents(
  name: string,
  machine: MachineDefinition,
): Array<[string, number]> {
  const family = name.split("-")[0];
  if (!["e2", "n2", "n2d", "c2", "c2d", "c3", "c4", "n4", "t2d", "a2"].includes(family)) {
    throw new Error(`Unsupported machine family ${family}`);
  }
  const suffix = family === "c2" ? "compute.optimized" : family;
  const components: Array<[string, number]> = [
    [`gce.compute.cpu.${suffix}`, machine.cpu],
    [`gce.compute.ram.${suffix}`, machine.ram],
  ];
  if (machine.a100) components.push(["gce.compute.gpu.a100", machine.a100]);
  if (machine["a100-80gb"]) components.push(["gce.compute.gpu.a100.80gb", machine["a100-80gb"]]);
  if (machine["local-ssd"]) components.push(["gce.storage.ssd.local", machine["local-ssd"] / 730]);
  if (components.some(([, quantity]) => !Number.isFinite(quantity) || quantity <= 0)) {
    throw new Error(`Invalid machine quantities for ${name}`);
  }
  return components;
}
