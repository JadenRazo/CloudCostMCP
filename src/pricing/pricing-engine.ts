import type { NormalizedPrice } from "../types/pricing.js";
import type { CloudProvider } from "../types/resources.js";
import type { CloudCostConfig } from "../types/config.js";
import type { PricingCache } from "./cache.js";
import { RateBook, Unavailable, record, units, type Service } from "./policy.js";
import { LiveRequests } from "./live.js";

export class PricingEngine {
  readonly book = new RateBook();
  private requests = new LiveRequests();
  private model: string;
  private enabled: Set<string>;
  constructor(_cache: PricingCache, config: CloudCostConfig, channel: "cli" | "mcp" = "mcp") {
    this.model = config.pricing.pricing_model;
    const env = process.env;
    this.enabled = new Set(
      /^(1|true|yes)$/i.test(env.CLOUDCOST_OFFLINE ?? "") ||
      (channel === "mcp" && env.CLOUDCOST_MCP_DERIVED !== "true")
        ? []
        : env.CLOUDCOST_LIVE?.split(","),
    );
  }
  private async lookup(
    provider: CloudProvider,
    service: Service,
    resource_type: string,
    region: string,
    variant = "",
    allowLive = false,
  ): Promise<NormalizedPrice> {
    if (
      !resource_type ||
      !region ||
      !/^[A-Za-z0-9_.:+/-]{1,180}$/.test(resource_type) ||
      !/^[a-z0-9-]{1,48}$/.test(region) ||
      !/^[A-Za-z0-9_.:-]{0,100}$/.test(variant)
    )
      throw new Unavailable("Missing SKU or region. Check parsed resources.");
    const local = this.book.lookup(provider, region, service, resource_type, variant);
    let result: { price: number; evidence: import("./policy.js").Evidence } | undefined = local;
    if (!result) {
      if (
        !allowLive ||
        !this.enabled.has(provider) ||
        service !== "compute" ||
        this.model !== "on-demand"
      )
        throw new Unavailable(
          "Supply " +
            provider +
            "/" +
            region +
            "/" +
            service +
            "/" +
            resource_type +
            "/" +
            variant +
            " in CLOUDCOST_RATES_FILE. Live compute requires explicit authorization.",
        );
      const live = await this.requests.compute(provider, resource_type, region, variant || "linux");
      result = {
        price: live.price,
        evidence: {
          source: provider + "-live",
          as_of: live.as_of,
          retrieved_at: new Date().toISOString(),
        },
      };
      record(result.evidence);
    }
    return {
      provider,
      service,
      resource_type,
      region,
      unit: units[service],
      price_per_unit: result.price,
      currency: "USD",
      effective_date: result.evidence.as_of ?? undefined,
      attributes: {
        pricing_source: result.evidence.source,
        retrieved_at: result.evidence.retrieved_at,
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
        return this.lookup(provider, "compute", sku, region, variant, true);
      },
      getDatabasePrice: (sku: string, region: string, engine = "MySQL") =>
        this.lookup(provider, "database", sku, region, engine),
      getStoragePrice: (sku: string, region: string, _size?: number) =>
        this.lookup(provider, "storage", sku, region),
      getLoadBalancerPrice: (sku: string, region: string) =>
        this.lookup(provider, "load-balancer", sku, region),
      getNatGatewayPrice: (region: string) => this.lookup(provider, "nat-gateway", "nat", region),
      getKubernetesPrice: (region: string, mode = "standard") =>
        this.lookup(provider, "kubernetes", mode, region),
    };
  }
  // A direct MCP rate lookup may return only operator-supplied values.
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
