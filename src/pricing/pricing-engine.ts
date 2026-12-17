import type { NormalizedPrice } from "../types/pricing.js";
import type { CloudProvider } from "../types/resources.js";
import type { CloudCostConfig } from "../types/config.js";
import type { PricingCache } from "./cache.js";
import { RateBook, Unavailable, record, units, type Evidence, type Service } from "./policy.js";
import { DATABASE_MULTI_AZ, DATABASE_STORAGE, LiveRequests, bandCost } from "./live.js";
import { logger } from "../logger.js";

const PROVIDERS = ["aws", "azure", "gcp"] as const;
// The live module cannot know the operator's row name, so its messages leave a
// place for it.
const SUPPLY = /Supply this (?:row|SKU) in CLOUDCOST_RATES_FILE\./;
/**
 * Services with a live lookup per provider. Everything else, including every
 * component key not listed here, needs an operator-supplied row.
 */
export const LIVE_SERVICES: Record<CloudProvider, readonly Service[]> = {
  aws: ["compute", "database", "storage", "load-balancer", "nat-gateway", "kubernetes"],
  // Azure database meters are priced per vCore or per instance depending on the
  // series, under names that follow no single rule, so they stay local-only.
  azure: ["compute", "storage", "load-balancer", "nat-gateway", "kubernetes"],
  gcp: ["compute"],
};
/** Usage components with a live lookup on AWS and Azure. */
export const LIVE_COMPONENTS = ["EGRESS_GB", "NAT_DATA_GB"] as const;
export type UsageComponent = (typeof LIVE_COMPONENTS)[number];

function liveCapable(provider: CloudProvider, service: Service, sku: string) {
  return service === "component"
    ? provider !== "gcp" && (LIVE_COMPONENTS as readonly string[]).includes(sku)
    : LIVE_SERVICES[provider].includes(service);
}

/**
 * One pricing policy for the CLI and the MCP server. Operator rows always win.
 * Live lookups run only for providers named in CLOUDCOST_LIVE, never when
 * CLOUDCOST_OFFLINE is set, and for MCP only with CLOUDCOST_MCP_DERIVED=true.
 */
export class PricingEngine {
  readonly book = new RateBook();
  private requests = new LiveRequests();
  private model: string;
  private enabled: Set<string>;
  private channel: "cli" | "mcp";
  private offline: boolean;
  constructor(_cache: PricingCache, config: CloudCostConfig, channel: "cli" | "mcp" = "mcp") {
    this.model = config.pricing.pricing_model;
    this.channel = channel;
    const env = process.env;
    const requested = (env.CLOUDCOST_LIVE ?? "")
      .split(",")
      .map((name) => name.trim().toLowerCase())
      .filter(Boolean);
    const unknown = requested.filter((name) => !(PROVIDERS as readonly string[]).includes(name));
    // A typo must not silently disable a provider the operator meant to allow.
    if (unknown.length)
      logger.warn("Ignoring unknown CLOUDCOST_LIVE entries. Use aws, azure or gcp.", {
        count: unknown.length,
      });
    const raw = env.CLOUDCOST_OFFLINE ?? "";
    const offline = raw.trim().toLowerCase();
    // Unset or empty leaves lookups on. A value that is not understood, blank
    // space included, must not leave them on when the operator meant to forbid
    // them.
    this.offline = raw !== "" && !["0", "false", "no", "off"].includes(offline);
    if (this.offline && !["1", "true", "yes", "on"].includes(offline))
      logger.warn("Unrecognised CLOUDCOST_OFFLINE value. Staying offline. Use true or false.");
    this.enabled = new Set(
      this.offline || (channel === "mcp" && env.CLOUDCOST_MCP_DERIVED !== "true")
        ? []
        : requested.filter((name) => (PROVIDERS as readonly string[]).includes(name)),
    );
  }
  /** Providers with live lookups allowed in this process. */
  liveProviders(): string[] {
    return [...this.enabled].sort();
  }
  private remedy(provider: CloudProvider, service: Service, capable: boolean) {
    if (!capable) return " Live lookup does not cover this rate.";
    if (service === "compute" && this.model !== "on-demand")
      return " Live lookup covers on-demand compute only.";
    if (this.offline) return " Live lookup is off because CLOUDCOST_OFFLINE is set.";
    return (
      " Or allow authorized live lookups with CLOUDCOST_LIVE=" +
      provider +
      (this.channel === "mcp" ? " and CLOUDCOST_MCP_DERIVED=true" : "") +
      " after reading docs/PRICING_POLICY.md."
    );
  }
  private async lookup(
    provider: CloudProvider,
    service: Service,
    resource_type: string,
    region: string,
    variant = "",
    options: { live?: boolean; quantity?: number; liveVariant?: string } = {},
  ): Promise<NormalizedPrice> {
    if (
      !resource_type ||
      !region ||
      !/^[A-Za-z0-9_.:+/-]{1,180}$/.test(resource_type) ||
      !/^[a-z0-9-]{1,48}$/.test(region) ||
      !/^[A-Za-z0-9_.:-]{0,100}$/.test(variant)
    )
      throw new Unavailable("Missing SKU or region. Check parsed resources.");
    const { live = false, quantity, liveVariant } = options;
    if (quantity !== undefined && !(Number.isFinite(quantity) && quantity >= 0))
      throw new Unavailable("Invalid quantity. Check parsed resources.");
    const local = this.book.lookup(provider, region, service, resource_type, variant);
    let price: number;
    let evidence: Evidence;
    let note: string | undefined;
    let tiered = false;
    if (local) {
      ({ price, evidence } = local);
    } else {
      // Database storage has a live rate of its own on AWS only.
      const capable =
        live &&
        liveCapable(provider, service, resource_type) &&
        (liveVariant === undefined || provider === "aws");
      if (
        !capable ||
        !this.enabled.has(provider) ||
        (service === "compute" && this.model !== "on-demand")
      )
        throw new Unavailable(
          "Supply " +
            [provider, region, service, resource_type, variant].join("/") +
            " in CLOUDCOST_RATES_FILE." +
            this.remedy(provider, service, capable),
        );
      const quote = await this.requests
        .quote({
          provider,
          service,
          sku: resource_type,
          region,
          variant: liveVariant ?? variant,
          quantity,
        })
        .catch((error: unknown) => {
          // A lookup that found or covers nothing names the row that replaces it.
          if (error instanceof Unavailable && SUPPLY.test(error.message))
            throw new Unavailable(
              error.message.replace(
                SUPPLY,
                "Supply " +
                  [provider, region, service, resource_type, variant].join("/") +
                  " in CLOUDCOST_RATES_FILE.",
              ),
            );
          throw error;
        });
      // A tiered schedule becomes the average unit price for this quantity, so
      // quantity times unit price is the exact tiered cost.
      price = quantity ? bandCost(quote.bands, quantity) / quantity : quote.price;
      tiered = quote.bands.length > 1;
      note = quote.note;
      evidence = {
        source: provider + "-live",
        as_of: quote.as_of,
        retrieved_at: new Date().toISOString(),
      };
      record(evidence);
    }
    return {
      provider,
      service,
      resource_type,
      region,
      unit: units[service],
      price_per_unit: price,
      currency: "USD",
      effective_date: evidence.as_of ?? undefined,
      attributes: {
        pricing_source: evidence.source,
        retrieved_at: evidence.retrieved_at,
        ...(note ? { assumption: note } : {}),
        ...(tiered ? { tiered: "true" } : {}),
      },
    };
  }
  getProvider(provider: CloudProvider) {
    return {
      getComputePrice: (sku: string, region: string, os = "Linux") => {
        const platform = os.toLowerCase();
        if (!/^[a-z0-9_.-]{1,48}$/.test(platform)) throw new Unavailable("Check OS variant.");
        const variant =
          this.model === "on-demand"
            ? platform === "linux"
              ? ""
              : platform
            : platform + ":" + this.model;
        return this.lookup(provider, "compute", sku, region, variant, { live: true });
      },
      getDatabasePrice: (sku: string, region: string, engine = "MySQL") =>
        this.lookup(provider, "database", sku, region, engine, { live: true }),
      /**
       * Pass the size so tiered and size-stepped storage is priced correctly. For
       * a database's storage, name the engine: an operator row is still the plain
       * storage row, and a live lookup asks for the database storage rate, which
       * differs for a Multi-AZ instance.
       */
      getStoragePrice: (
        sku: string,
        region: string,
        sizeGb?: number,
        use?: { database: string; multiAz?: boolean },
      ) => {
        // An engine name that cannot be sent is one no live lookup covers.
        const engine =
          use && /^[A-Za-z0-9_.-]{1,48}$/.test(use.database)
            ? use.database.toLowerCase()
            : "unrecognised";
        return this.lookup(provider, "storage", sku, region, "", {
          live: true,
          quantity: sizeGb,
          liveVariant: use
            ? DATABASE_STORAGE + engine + (use.multiAz ? DATABASE_MULTI_AZ : "")
            : undefined,
        });
      },
      getLoadBalancerPrice: (sku: string, region: string) =>
        this.lookup(provider, "load-balancer", sku, region, "", { live: true }),
      getNatGatewayPrice: (region: string) =>
        this.lookup(provider, "nat-gateway", "nat", region, "", { live: true }),
      getKubernetesPrice: (region: string, mode = "standard") =>
        this.lookup(provider, "kubernetes", mode, region, "", { live: true }),
      /** Per-GB usage rate for a quantity. An operator component row wins. */
      getUsagePrice: (key: UsageComponent, region: string, quantityGb: number) =>
        this.lookup(provider, "component", key, region, "", { live: true, quantity: quantityGb }),
    };
  }
  // A direct rate lookup may return only operator-supplied values.
  async getPrice(provider: CloudProvider, service: string, sku: string, region: string) {
    if (!Object.hasOwn(units, service) || service === "component") return null;
    try {
      return await this.lookup(
        provider,
        service as Service,
        service === "nat-gateway" ? "nat" : sku,
        region,
        service === "database" ? "mysql" : "",
      );
    } catch (error) {
      if (error instanceof Unavailable && error.message.startsWith("Supply ")) return null;
      throw error;
    }
  }
}
export type PricingProvider = ReturnType<PricingEngine["getProvider"]>;
