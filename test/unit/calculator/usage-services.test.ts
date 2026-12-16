import { describe, expect, it } from "vitest";
import { parts, price, rated, resource } from "../../helpers/rates.js";

// Services priced from operator component rows: request, capacity and tier
// arithmetic, stated defaults, and what happens when a row is absent. Prices
// are invented round numbers; see test/helpers/rates.ts.

const sum = (items: { monthly_cost: number }[]) =>
  items.reduce((total, item) => total + item.monthly_cost, 0);

describe("serverless", () => {
  const rows = parts("aws", {
    LAMBDA_REQUEST_PRICE_PER_MILLION: 1,
    "LAMBDA_GB_SECOND_PRICE:x86_64": 0.001,
    "LAMBDA_GB_SECOND_PRICE:arm64": 0.0005,
    DYNAMO_ON_DEMAND_WRITE_PER_MILLION: 1,
    DYNAMO_ON_DEMAND_READ_PER_MILLION: 0.25,
    DYNAMO_PROVISIONED_WCU_PER_HR: 0.001,
    DYNAMO_PROVISIONED_RCU_PER_HR: 0.0005,
    DYNAMO_STORAGE_PER_GB: 0.5,
    SQS_STANDARD_PER_MILLION: 0.4,
    SQS_FIFO_PER_MILLION: 0.5,
  });

  it("prices Lambda requests and GB-seconds from stated defaults", async () => {
    const { estimate } = await price(rated(rows), resource("aws_lambda_function", {}));
    // 1M requests, and 1M x 0.2 s x 0.125 GB = 25,000 GB-seconds.
    expect(estimate.monthly_cost).toBe(26);
    expect(estimate.confidence).toBe("medium");
    expect(estimate.breakdown.map((item) => item.unit)).toEqual(["1M requests", "GB-second"]);
    expect(estimate.breakdown[1].quantity).toBeCloseTo(25000, 6);
    expect(estimate.notes.join(" ")).toMatch(/Default invocation assumption: 1,000,000\/month/);
  });

  it("uses declared Lambda usage and the architecture's rate", async () => {
    const declared = await price(
      rated(rows),
      resource("aws_lambda_function", {
        monthly_invocations: 2_000_000,
        avg_duration_ms: 100,
        memory_size: 1024,
      }),
    );
    expect(declared.estimate.monthly_cost).toBe(202);
    expect(declared.estimate.notes.join(" ")).not.toMatch(/Default invocation assumption/);
    const arm = await price(
      rated(rows),
      resource("aws_lambda_function", { architecture: "arm64" }),
    );
    expect(arm.estimate.monthly_cost).toBe(13.5);
    const other = await price(
      rated(rows),
      resource("aws_lambda_function", { architecture: "mips" }),
    );
    expect(other.estimate).toBeUndefined();
    expect(other.missing).toBe(
      "Add component LAMBDA_GB_SECOND_PRICE:mips to CLOUDCOST_RATES_FILE.",
    );
  });

  it("prices DynamoDB on demand and provisioned", async () => {
    const onDemand = await price(rated(rows), resource("aws_dynamodb_table", {}));
    expect(onDemand.estimate.monthly_cost).toBe(1.75);
    expect(onDemand.estimate.breakdown).toHaveLength(3);
    expect(onDemand.estimate.notes.join(" ")).toMatch(
      /1,000,000 reads and 1,000,000 writes\/month \(on-demand\)/,
    );
    const provisioned = await price(
      rated(rows),
      resource("aws_dynamodb_table", {
        billing_mode: "PROVISIONED",
        write_capacity: 4,
        read_capacity: 10,
        storage_size_gb: 2,
      }),
    );
    // 4 x 0.001 x 730 + 10 x 0.0005 x 730 + 2 x 0.5
    expect(provisioned.estimate.monthly_cost).toBe(7.57);
    expect(provisioned.estimate.notes).toContain("Provisioned billing mode: 4 WCU, 10 RCU");
  });

  it("prices SQS standard and FIFO queues per million requests", async () => {
    const standard = await price(rated(rows), resource("aws_sqs_queue", {}));
    expect(standard.estimate.monthly_cost).toBe(0.4);
    expect(standard.estimate.notes.join(" ")).toMatch(
      /Default assumption: 1,000,000 messages\/month/,
    );
    const fifo = await price(
      rated(rows),
      resource("aws_sqs_queue", { fifo_queue: true, monthly_messages: 3_000_000 }),
    );
    expect(fifo.estimate.monthly_cost).toBe(1.5);
    expect(fifo.estimate.breakdown[0].description).toBe("SQS FIFO queue (3.0M messages/month)");
  });
});

describe("cache and CDN", () => {
  it("prices ElastiCache nodes and does not guess an unknown node type", async () => {
    const rows = parts("aws", {
      "ELASTICACHE_NODE_PRICES:cache.t3.micro": 0.5,
      "ELASTICACHE_NODE_PRICES:cache.m5.large": 1,
    });
    const one = await price(
      rated(rows),
      resource("aws_elasticache_cluster", { instance_type: "cache.t3.micro" }),
    );
    expect(one.estimate.monthly_cost).toBe(365);
    // A node in a replication group takes its type from the group: not guessed.
    const undeclared = await price(rated(rows), resource("aws_elasticache_cluster", {}));
    expect(undeclared.estimate).toBeUndefined();
    expect(undeclared.missing).toBe("Declare the cache node type. None is assumed.");
    const two = await price(
      rated(rows),
      resource("aws_elasticache_cluster", { instance_type: "cache.m5.large", node_count: 2 }),
    );
    expect(two.estimate.monthly_cost).toBe(1460);
    expect(two.estimate.breakdown[0]).toMatchObject({ quantity: 1460, unit_price: 1 });
    const unknown = await price(
      rated(rows),
      resource("aws_elasticache_cluster", { instance_type: "cache.x1.unknown" }),
    );
    expect(unknown.estimate).toBeUndefined();
    expect(unknown.missing).toBe(
      "Add component ELASTICACHE_NODE_PRICES:cache.x1.unknown to CLOUDCOST_RATES_FILE.",
    );
  });

  it("builds the Azure Redis key from tier, family and capacity", async () => {
    const rows = parts("azure", {
      "AZURE_REDIS_PRICES:standard:c1": 0.5,
      "AZURE_REDIS_PRICES:premium:p2": 2,
    });
    expect(
      (await price(rated(rows), resource("azurerm_redis_cache", {}))).estimate.monthly_cost,
    ).toBe(365);
    const premium = await price(
      rated(rows),
      resource("azurerm_redis_cache", { sku: "Premium", family: "P", capacity: 2 }),
    );
    expect(premium.estimate.monthly_cost).toBe(1460);
    expect(premium.estimate.breakdown[0].description).toBe(
      "Azure Redis Cache premium P2 (730h/month)",
    );
  });

  it("normalises the Memorystore tier and scales by memory", async () => {
    const rows = parts("gcp", {
      "GCP_REDIS_PRICES:basic": 0.01,
      "GCP_REDIS_PRICES:standard_ha": 0.02,
    });
    const basic = await price(rated(rows), resource("google_redis_instance", { memory_size: 5 }));
    expect(basic.estimate.monthly_cost).toBe(36.5);
    const ha = await price(rated(rows), resource("google_redis_instance", { tier: "STANDARD_HA" }));
    expect(ha.estimate.monthly_cost).toBe(14.6);
    expect(ha.estimate.breakdown[0].description).toBe("GCP Redis STANDARD_HA (1GB, 730h/month)");
  });

  it("splits CloudFront transfer at the 10 TB boundary", async () => {
    const rows = parts("aws", { CLOUDFRONT_DATA_FIRST_10TB_PER_GB: 0.5, CLOUDFRONT_NEXT_GB: 0.25 });
    const assumed = await price(rated(rows), resource("aws_cloudfront_distribution", {}));
    expect(assumed.estimate.monthly_cost).toBe(50);
    expect(assumed.estimate.notes.join(" ")).toMatch(
      /Default data transfer assumption: 100GB\/month/,
    );
    const boundary = await price(
      rated(rows),
      resource("aws_cloudfront_distribution", { monthly_transfer_gb: 10240 }),
    );
    expect(boundary.estimate.monthly_cost).toBe(5120);
    expect(boundary.estimate.breakdown).toHaveLength(1);
    const over = await price(
      rated(rows),
      resource("aws_cloudfront_distribution", { monthly_transfer_gb: 10250 }),
    );
    expect(over.estimate.monthly_cost).toBe(5122.5);
    expect(over.estimate.breakdown.map((item) => item.quantity)).toEqual([10240, 10]);
  });

  it("needs the next-tier CloudFront rate only above the boundary", async () => {
    const rows = parts("aws", { CLOUDFRONT_DATA_FIRST_10TB_PER_GB: 0.5 });
    const under = await price(
      rated(rows),
      resource("aws_cloudfront_distribution", { monthly_transfer_gb: 10 }),
    );
    expect(under.estimate.monthly_cost).toBe(5);
    const over = await price(
      rated(rows),
      resource("aws_cloudfront_distribution", { monthly_transfer_gb: 10250 }),
    );
    expect(over.missing).toBe("Add component CLOUDFRONT_NEXT_GB to CLOUDCOST_RATES_FILE.");
  });
});

describe("platform services", () => {
  it("normalises the App Service SKU and treats a zero rate as the free tier", async () => {
    const rows = parts("azure", {
      "APP_SERVICE_PRICES:p1v2": 0.5,
      "APP_SERVICE_PRICES:s1": 1,
      "APP_SERVICE_PRICES:f1": 0,
    });
    const paid = await price(rated(rows), resource("azurerm_app_service_plan", { sku: "P1 v2" }));
    expect(paid.estimate.monthly_cost).toBe(365);
    expect(paid.estimate.breakdown[0].description).toBe("App Service Plan P1 v2 (730h/month)");
    const bySize = await price(
      rated(rows),
      resource("azurerm_app_service_plan", { sku_size: "S1" }),
    );
    expect(bySize.estimate.monthly_cost).toBe(730);
    const free = await price(rated(rows), resource("azurerm_app_service_plan", { sku: "F1" }));
    expect(free.estimate.monthly_cost).toBe(0);
    expect(free.estimate.breakdown).toEqual([]);
    expect(free.estimate.notes[0]).toBe("App Service Plan F1 is on the free tier ($0/month)");
    expect(free.breakdown.coverage?.complete).toBe(true);
    const unknown = await price(rated(rows), resource("azurerm_app_service_plan", { sku: "I9" }));
    expect(unknown.missing).toBe("Add component APP_SERVICE_PRICES:i9 to CLOUDCOST_RATES_FILE.");
  });

  it("prices Cosmos DB provisioned throughput or serverless, plus storage", async () => {
    const rows = parts("azure", {
      COSMOS_PROVISIONED_PER_100_RU_PER_HR: 0.01,
      COSMOS_SERVERLESS_PER_MILLION_RU: 0.3,
      COSMOS_STORAGE_PER_GB: 0.25,
    });
    const provisioned = await price(rated(rows), resource("azurerm_cosmosdb_account", {}));
    // 400 RU/s: 4 x 0.01 x 730, plus 1 GB.
    expect(provisioned.estimate.monthly_cost).toBe(29.45);
    expect(provisioned.estimate.notes).toEqual([
      "Default throughput assumption: 400 RU/s",
      "Cosmos DB provisioned: 400 RU/s",
    ]);
    const declared = await price(
      rated(rows),
      resource("azurerm_cosmosdb_account", { throughput: 1000, storage_size_gb: 20 }),
    );
    expect(declared.estimate.monthly_cost).toBe(78);
    for (const attributes of [
      { capabilities: ["EnableServerless"] },
      { offer_type: "Serverless" },
    ]) {
      const serverless = await price(rated(rows), resource("azurerm_cosmosdb_account", attributes));
      expect(serverless.estimate.monthly_cost).toBe(0.55);
      expect(serverless.estimate.breakdown[0].unit).toBe("1M RU");
    }
  });

  it("prices function platforms from executions and GB-seconds", async () => {
    const azure = await price(
      rated(
        parts("azure", {
          AZURE_FUNC_PER_MILLION_EXECUTIONS: 0.2,
          AZURE_FUNC_GB_SECOND_PRICE: 0.001,
        }),
      ),
      resource("azurerm_linux_function_app", {}),
    );
    expect(azure.estimate.monthly_cost).toBe(25.2);
    expect(azure.estimate.notes).toContain(
      "Azure Function App on Consumption plan (dedicated plan not priced separately)",
    );
    const gcp = await price(
      rated(parts("gcp", { GCF_PER_MILLION_INVOCATIONS: 0.4, GCF_GB_SECOND_PRICE: 0.0001 })),
      resource("google_cloudfunctions_function", { runtime: "nodejs22" }),
    );
    // 1M x 0.2 s x 0.25 GB = 50,000 GB-seconds.
    expect(gcp.estimate.monthly_cost).toBe(5.4);
    expect(gcp.estimate.notes).toContain("Cloud Function runtime: nodejs22");
  });

  it("parses Cloud Run CPU and memory limits", async () => {
    const rows = parts("gcp", {
      CLOUD_RUN_VCPU_PER_SECOND: 0.0001,
      CLOUD_RUN_MEMORY_GIB_PER_SECOND: 0.00001,
    });
    const small = await price(
      rated(rows),
      resource("google_cloud_run_service", { cpu: "500m", memory: "512Mi" }),
    );
    // 1M x 0.2 s x 0.5 = 100,000 vCPU-seconds and 100,000 GiB-seconds.
    expect(small.estimate.monthly_cost).toBe(11);
    expect(small.estimate.notes).toContain("Cloud Run: 0.5 vCPU, 0.50GiB memory");
    const large = await price(
      rated(rows),
      resource("google_cloud_run_v2_service", { cpu: "2", memory: "2Gi" }),
    );
    expect(large.estimate.monthly_cost).toBe(44);
    const defaults = await price(
      rated(rows),
      resource("google_cloud_run_service", { cpu: "lots" }),
    );
    expect(defaults.estimate.notes).toContain("Cloud Run: 1 vCPU, 0.50GiB memory");
    expect(defaults.estimate.monthly_cost).toBe(21);
    for (const [memory, shown] of [
      ["1G", "1.00"],
      ["1024M", "1.00"],
      ["1073741824", "1.00"],
    ]) {
      const parsed = await price(rated(rows), resource("google_cloud_run_service", { memory }));
      expect(parsed.estimate.notes, memory).toContain("Cloud Run: 1 vCPU, " + shown + "GiB memory");
    }
  });

  it("prices BigQuery queries and storage", async () => {
    const rows = parts("gcp", { BIGQUERY_QUERY_PER_TB: 5, BIGQUERY_STORAGE_PER_GB: 0.02 });
    const assumed = await price(
      rated(rows),
      resource("google_bigquery_dataset", { location: "US" }),
    );
    expect(assumed.estimate.monthly_cost).toBe(5.2);
    expect(assumed.estimate.notes).toContain("BigQuery location: US");
    const declared = await price(
      rated(rows),
      resource("google_bigquery_table", { monthly_query_tb: 3, storage_size_gb: 100 }),
    );
    expect(declared.estimate.monthly_cost).toBe(17);
  });
});

describe("registry, DNS and secrets", () => {
  it("prices registry storage per provider and tier", async () => {
    const ecr = parts("aws", { AWS_ECR_STORAGE_PRICE_PER_GB: 0.1 });
    const assumed = await price(rated(ecr), resource("aws_ecr_repository", {}));
    expect(assumed.estimate.monthly_cost).toBe(1);
    expect(assumed.estimate.confidence).toBe("medium");
    expect(assumed.estimate.notes).toEqual([
      "No storage_gb specified; assuming 10 GB for container registry cost estimate",
    ]);
    const declared = await price(rated(ecr), resource("aws_ecr_repository", { storage_gb: 50 }));
    expect(declared.estimate.monthly_cost).toBe(5);
    expect(declared.estimate.confidence).toBe("high");
    expect(declared.estimate.notes).toEqual([]);

    const acr = parts("azure", {
      "AZURE_ACR_STORAGE_PRICE:basic": 0.2,
      "AZURE_ACR_STORAGE_PRICE:premium": 0.5,
    });
    const premium = await price(
      rated(acr),
      resource("azurerm_container_registry", { sku: "Premium", storage_size_gb: 20 }),
    );
    expect(premium.estimate.monthly_cost).toBe(10);
    expect(premium.estimate.breakdown[0].description).toBe("ACR Premium storage (20 GB)");
    expect(
      (await price(rated(acr), resource("azurerm_container_registry", {}))).estimate.monthly_cost,
    ).toBe(2);
    const gold = await price(rated(acr), resource("azurerm_container_registry", { sku: "Gold" }));
    expect(gold.estimate).toBeUndefined();
    expect(gold.missing).toBe(
      "Add component AZURE_ACR_STORAGE_PRICE:gold to CLOUDCOST_RATES_FILE.",
    );

    const gar = await price(
      rated(parts("gcp", { GCP_ARTIFACT_REGISTRY_STORAGE_PRICE_PER_GB: 0.2 })),
      resource("google_artifact_registry_repository", {}),
    );
    expect(gar.estimate.monthly_cost).toBe(2);
  });

  it("prices a DNS zone plus queries for each provider", async () => {
    for (const [type, provider, zone, queries, label] of [
      [
        "aws_route53_zone",
        "aws",
        "AWS_ROUTE53_PER_ZONE",
        "AWS_ROUTE53_PER_MILLION_QUERIES",
        "Route 53",
      ],
      [
        "azurerm_dns_zone",
        "azure",
        "AZURE_DNS_PER_ZONE",
        "AZURE_DNS_PER_MILLION_QUERIES",
        "Azure DNS",
      ],
      [
        "google_dns_managed_zone",
        "gcp",
        "GCP_CLOUD_DNS_PER_ZONE",
        "GCP_CLOUD_DNS_PER_MILLION_QUERIES",
        "Cloud DNS",
      ],
    ] as const) {
      const rows = parts(provider, { [zone]: 0.5, [queries]: 0.4 });
      const assumed = await price(rated(rows), resource(type, {}));
      expect(assumed.estimate.monthly_cost, type).toBe(0.9);
      expect(assumed.estimate.confidence).toBe("medium");
      expect(assumed.estimate.breakdown.map((item) => item.description)).toEqual([
        label + " hosted zone",
        label + " DNS queries (1,000,000 queries/month)",
      ]);
      const declared = await price(rated(rows), resource(type, { queries_per_month: 5_000_000 }));
      expect(declared.estimate.monthly_cost, type).toBe(2.5);
      expect(declared.estimate.confidence).toBe("high");
      expect(declared.estimate.notes).toEqual([]);
    }
  });

  it("prices secrets per provider", async () => {
    const aws = parts("aws", {
      AWS_SECRETS_MANAGER_PER_SECRET: 0.4,
      AWS_SECRETS_MANAGER_PER_10K_API_CALLS: 0.05,
    });
    const assumed = await price(rated(aws), resource("aws_secretsmanager_secret", {}));
    expect(assumed.estimate.monthly_cost).toBe(0.45);
    expect(assumed.estimate.confidence).toBe("medium");
    expect(assumed.estimate.notes).toHaveLength(2);
    const declared = await price(
      rated(aws),
      resource("aws_secretsmanager_secret", { secret_count: 3, api_calls_per_month: 20_000 }),
    );
    expect(declared.estimate.monthly_cost).toBe(1.3);
    expect(declared.estimate.confidence).toBe("high");

    const azure = await price(
      rated(parts("azure", { AZURE_KEY_VAULT_PER_10K_OPERATIONS: 0.03 })),
      resource("azurerm_key_vault", { operations_per_month: 50_000 }),
    );
    expect(azure.estimate.monthly_cost).toBe(0.15);
    expect(azure.estimate.breakdown).toHaveLength(1);
    expect(azure.estimate.notes.join(" ")).toMatch(/only secret operation charges are included/);

    const gcp = await price(
      rated(
        parts("gcp", {
          GCP_SECRET_MANAGER_PER_VERSION: 0.06,
          GCP_SECRET_MANAGER_PER_10K_ACCESS_OPS: 0.03,
        }),
      ),
      resource("google_secret_manager_secret", { versions: 2 }),
    );
    expect(gcp.estimate.monthly_cost).toBe(0.15);
    expect(gcp.estimate.breakdown[0].description).toBe(
      "Secret Manager active versions (2 versions)",
    );
  });
});

describe("API gateway, WAF, search and ML endpoints", () => {
  it("prices each AWS API type from its own rate", async () => {
    const rows = parts("aws", {
      AWS_REST_API_PER_MILLION_REQUESTS: 3.5,
      AWS_HTTP_API_PER_MILLION_REQUESTS: 1,
      AWS_WEBSOCKET_PER_MILLION_MESSAGES: 1,
      AWS_WEBSOCKET_PER_MILLION_CONNECTION_MINUTES: 0.25,
    });
    const rest = await price(rated(rows), resource("aws_api_gateway_rest_api", {}));
    expect(rest.estimate.monthly_cost).toBe(3.5);
    expect(rest.estimate.confidence).toBe("medium");
    expect(rest.estimate.notes).toEqual([
      "No monthly_requests specified; assuming 1,000,000 requests/month",
    ]);
    const http = await price(
      rated(rows),
      resource("aws_apigatewayv2_api", { api_type: "HTTP", monthly_requests: 2_000_000 }),
    );
    expect(http.estimate.monthly_cost).toBe(2);
    expect(http.estimate.confidence).toBe("high");
    const socket = await price(
      rated(rows),
      resource("aws_apigatewayv2_api", { api_type: "websocket" }),
    );
    expect(socket.estimate.monthly_cost).toBe(1.25);
    expect(socket.estimate.breakdown.map((item) => item.unit)).toEqual([
      "1M messages",
      "1M conn-min",
    ]);
  });

  it("prices Azure API Management by calls or by a fixed tier", async () => {
    const rows = parts("azure", {
      AZURE_APIM_CONSUMPTION_PER_10K_CALLS: 0.035,
      "AZURE_APIM_TIER_MONTHLY:developer": 50,
    });
    const consumption = await price(rated(rows), resource("azurerm_api_management", {}));
    expect(consumption.estimate.monthly_cost).toBe(3.5);
    const developer = await price(
      rated(rows),
      resource("azurerm_api_management", { sku: "Developer" }),
    );
    expect(developer.estimate.monthly_cost).toBe(50);
    expect(developer.estimate.breakdown[0]).toMatchObject({ unit: "Mo", quantity: 1 });
    const unknown = await price(
      rated(rows),
      resource("azurerm_api_management", { sku: "Galactic" }),
    );
    expect(unknown.estimate).toBeUndefined();
    expect(unknown.missing).toBe(
      "Add component AZURE_APIM_TIER_MONTHLY:galactic to CLOUDCOST_RATES_FILE.",
    );
  });

  it("applies the GCP API Gateway free allowance on both sides of it", async () => {
    const rows = parts("gcp", {
      GCP_API_GATEWAY_FREE_TIER_CALLS: 2_000_000,
      GCP_API_GATEWAY_PER_MILLION_CALLS: 3,
    });
    const over = await price(
      rated(rows),
      resource("google_apigateway_api", { monthly_requests: 5_000_000 }),
    );
    expect(over.estimate.monthly_cost).toBe(9);
    expect(over.estimate.notes.join(" ")).toMatch(/first 2,000,000 calls free, then \$3\/million/);
    const within = await price(rated(rows), resource("google_apigateway_api", {}));
    expect(within.estimate.monthly_cost).toBe(0);
    expect(within.estimate.notes).toContain("All requests within GCP API Gateway free tier");
    expect(within.breakdown.coverage?.complete).toBe(true);
    const at = await price(
      rated(rows),
      resource("google_apigateway_api", { monthly_requests: 2_000_000 }),
    );
    expect(at.estimate.monthly_cost).toBe(0);
  });

  it("prices a WAF as policy, rules and inspected requests", async () => {
    const aws = parts("aws", {
      AWS_WAF_WEB_ACL_MONTHLY: 5,
      AWS_WAF_RULE_MONTHLY: 1,
      AWS_WAF_PER_MILLION_REQUESTS: 0.6,
    });
    const assumed = await price(rated(aws), resource("aws_wafv2_web_acl", {}));
    expect(assumed.estimate.monthly_cost).toBe(21);
    expect(assumed.estimate.confidence).toBe("medium");
    expect(assumed.estimate.notes).toEqual([
      "No rule_count specified; assuming 10 rules",
      "No monthly_requests specified; assuming 10,000,000 requests/month",
      "AWS WAFv2 scope: REGIONAL",
    ]);
    const declared = await price(
      rated(aws),
      resource("aws_wafv2_web_acl", {
        rule_count: 2,
        monthly_requests: 1_000_000,
        scope: "CLOUDFRONT",
      }),
    );
    expect(declared.estimate.monthly_cost).toBe(7.6);
    expect(declared.estimate.confidence).toBe("high");
    expect(declared.estimate.notes).toEqual(["AWS WAFv2 scope: CLOUDFRONT"]);
    const partial = await price(rated(aws), resource("aws_wafv2_web_acl", { rule_count: 2 }));
    expect(partial.estimate.confidence).toBe("medium");

    const azure = await price(
      rated(
        parts("azure", {
          AZURE_WAF_GATEWAY_MONTHLY: 20,
          AZURE_WAF_RULE_MONTHLY: 1,
          AZURE_WAF_PER_MILLION_REQUESTS: 0.5,
        }),
      ),
      resource("azurerm_web_application_firewall_policy", {}),
    );
    expect(azure.estimate.monthly_cost).toBe(35);

    const armor = await price(
      rated(parts("gcp", { GCP_WAF_POLICY: 5, GCP_WAF_RULE: 1, GCP_WAF_MILLION: 0.75 })),
      resource("aws_wafv2_web_acl", {}),
      "gcp",
    );
    expect(armor.estimate.monthly_cost).toBe(22.5);
    expect(armor.estimate.notes).toContain("GCP equivalent: Cloud Armor security policy");
  });

  it("prices OpenSearch instances and their volumes", async () => {
    const rows = parts("aws", {
      "AWS_OPENSEARCH_HOURLY_RATES:t3.medium.search": 0.1,
      "AWS_OPENSEARCH_HOURLY_RATES:m5.large.search": 0.1,
      AWS_OPENSEARCH_EBS_GP3_PER_GB: 0.1,
      AWS_OPENSEARCH_EBS_GP2_PER_GB: 0.2,
    });
    const assumed = await price(
      rated(rows),
      resource("aws_opensearch_domain", { engine_version: "OpenSearch_2.11" }),
    );
    expect(assumed.estimate.monthly_cost).toBe(74);
    expect(assumed.estimate.confidence).toBe("medium");
    expect(assumed.estimate.notes).toEqual(["Engine version: OpenSearch_2.11"]);
    const cluster = await price(
      rated(rows),
      resource("aws_opensearch_domain", {
        instance_type: "m5.large.search",
        instance_count: 2,
        volume_size: 20,
        volume_type: "gp2",
      }),
    );
    expect(cluster.estimate.monthly_cost).toBe(154);
    expect(cluster.estimate.breakdown[1]).toMatchObject({
      quantity: 40,
      unit_price: 0.2,
      monthly_cost: 8,
    });
    const diskless = await price(
      rated(rows),
      resource("aws_opensearch_domain", { volume_size: 0 }),
    );
    expect(diskless.estimate.monthly_cost).toBe(73);
    expect(diskless.estimate.breakdown).toHaveLength(1);
    const unknown = await price(
      rated(rows),
      resource("aws_opensearch_domain", { instance_type: "z9.search" }),
    );
    expect(unknown.missing).toBe(
      "Add component AWS_OPENSEARCH_HOURLY_RATES:z9.search to CLOUDCOST_RATES_FILE.",
    );
  });

  it("uses a low-confidence equivalent for search on other providers", async () => {
    const azure = await price(
      rated(parts("azure", { AZURE_SEARCH_MONTH: 250 })),
      resource("aws_opensearch_domain", {}),
      "azure",
    );
    expect(azure.estimate.monthly_cost).toBe(250);
    expect(azure.estimate.confidence).toBe("low");
    const gcp = await price(
      rated(parts("gcp", { GCP_SEARCH_MONTH: 300 })),
      resource("aws_opensearch_domain", {}),
      "gcp",
    );
    expect(gcp.estimate.monthly_cost).toBe(300);
    expect(gcp.estimate.notes.join(" ")).toMatch(/no direct managed OpenSearch service/);
  });

  it("prices ML endpoints at low confidence and refuses an unsupported target", async () => {
    const sagemaker = await price(
      rated(parts("aws", { "SAGEMAKER_INSTANCE_PRICES:ml.m5.large": 0.2 })),
      resource("aws_sagemaker_endpoint", { instance_count: 2 }),
    );
    expect(sagemaker.estimate.monthly_cost).toBe(292);
    expect(sagemaker.estimate.confidence).toBe("low");
    expect(sagemaker.estimate.notes[0]).toBe("SageMaker endpoint: 2 x ml.m5.large");
    const vertex = await price(
      rated(parts("gcp", { "VERTEX_AI_MACHINE_PRICES:n1-standard-4": 0.3 })),
      resource("google_vertex_ai_endpoint", {}),
    );
    expect(vertex.estimate.monthly_cost).toBe(219);
    const azure = await price(
      rated(parts("azure", { AZURE_SEARCH_MONTH: 1 })),
      resource("aws_sagemaker_endpoint", {}),
      "azure",
    );
    expect(azure.estimate).toBeUndefined();
    expect(azure.missing).toBe("Unsupported Azure ML resource. Review manually.");
  });
});

describe("messaging", () => {
  it("applies the SNS free publish allowance but not to deliveries", async () => {
    const rows = parts("aws", {
      AWS_SNS_FREE_TIER_REQUESTS: 1_000_000,
      AWS_SNS_PER_MILLION_REQUESTS: 0.5,
      AWS_SNS_HTTP_PER_100K: 0.06,
    });
    const over = await price(
      rated(rows),
      resource("aws_sns_topic", { monthly_messages: 3_000_000 }),
    );
    // 2M billable publishes, and 30 x 100K deliveries.
    expect(over.estimate.monthly_cost).toBe(2.8);
    expect(over.estimate.confidence).toBe("high");
    const within = await price(
      rated(rows),
      resource("aws_sns_topic", { monthly_messages: 500_000 }),
    );
    expect(within.estimate.monthly_cost).toBe(0.3);
    expect(within.estimate.breakdown[0]).toMatchObject({ quantity: 0, monthly_cost: 0 });
    expect(within.estimate.notes).toContain("All publish requests within AWS SNS free tier");
  });

  it("itemises every Service Bus charge it totals", async () => {
    const rows = parts("azure", {
      AZURE_SERVICE_BUS_BASIC_MONTHLY: 10,
      AZURE_SERVICE_BUS_BASIC_PER_MILLION_OPS: 0.05,
      AZURE_SERVICE_BUS_STANDARD_MONTHLY: 10,
      AZURE_SERVICE_BUS_STANDARD_PER_MILLION_OPS: 0.8,
    });
    const basic = await price(rated(rows), resource("azurerm_servicebus_namespace", {}));
    expect(basic.estimate.monthly_cost).toBe(10.05);
    expect(sum(basic.estimate.breakdown)).toBeCloseTo(basic.estimate.monthly_cost, 9);
    const standard = await price(
      rated(rows),
      resource("azurerm_servicebus_namespace", { sku: "Standard", monthly_messages: 2_000_000 }),
    );
    expect(standard.estimate.monthly_cost).toBe(11.6);
    expect(sum(standard.estimate.breakdown)).toBeCloseTo(11.6, 9);
    const free = await price(
      rated(
        parts("azure", {
          AZURE_SERVICE_BUS_BASIC_MONTHLY: 0,
          AZURE_SERVICE_BUS_BASIC_PER_MILLION_OPS: 0.05,
        }),
      ),
      resource("azurerm_servicebus_namespace", {}),
    );
    expect(free.estimate.monthly_cost).toBe(0.05);
    expect(free.estimate.breakdown).toHaveLength(1);
  });

  it("prices Pub/Sub delivery per TiB beyond the free allowance, and acknowledgements per million", async () => {
    const rows = parts("gcp", {
      GCP_PUBSUB_FREE_TIER_GIB: 10,
      GCP_PUBSUB_PER_TIB: 40,
      GCP_PUBSUB_SUBSCRIPTION_PER_MILLION_OPS: 0.4,
    });
    const over = await price(
      rated(rows),
      resource("google_pubsub_topic", { monthly_data_gb: 1034 }),
    );
    expect(over.estimate.monthly_cost).toBe(40);
    const within = await price(
      rated(rows),
      resource("google_pubsub_topic", { monthly_data_gb: 5 }),
    );
    expect(within.estimate.monthly_cost).toBe(0);
    expect(within.estimate.notes).toContain("All data within GCP Pub/Sub free tier (10 GiB/month)");
    const acks = await price(
      rated(rows),
      resource("google_pubsub_subscription", { monthly_messages: 5_000_000 }),
    );
    expect(acks.estimate.monthly_cost).toBe(2);
    expect(acks.estimate.confidence).toBe("high");
  });

  it("prices an MQ broker, doubled for an active standby, plus storage", async () => {
    const rows = parts("aws", {
      "AWS_MQ_INSTANCE_PRICES:mq.m5.large": 0.5,
      AWS_MQ_STORAGE_PER_GB: 0.1,
    });
    expect((await price(rated(rows), resource("aws_mq_broker", {}))).estimate.monthly_cost).toBe(
      367,
    );
    const standby = await price(
      rated(rows),
      resource("aws_mq_broker", { deployment_mode: "ACTIVE_STANDBY_MULTI_AZ" }),
    );
    expect(standby.estimate.monthly_cost).toBe(732);
    expect(standby.estimate.breakdown[0].quantity).toBe(1460);
    const unknown = await price(
      rated(rows),
      resource("aws_mq_broker", { instance_type: "mq.z9.huge" }),
    );
    expect(unknown.missing).toBe(
      "Add component AWS_MQ_INSTANCE_PRICES:mq.z9.huge to CLOUDCOST_RATES_FILE.",
    );
  });

  it("prices Event Hubs by throughput or processing units", async () => {
    const rows = parts("azure", {
      "AZURE_EVENTHUB_TIER_PRICES:standard": 0.03,
      "AZURE_EVENTHUB_TIER_PRICES:premium": 1,
    });
    const standard = await price(rated(rows), resource("azurerm_eventhub_namespace", {}));
    expect(standard.estimate.monthly_cost).toBe(21.9);
    expect(standard.estimate.breakdown[0].description).toBe(
      "Event Hubs standard 1 TU(s) (730h/month)",
    );
    const premium = await price(
      rated(rows),
      resource("azurerm_eventhub_namespace", { sku: "Premium", capacity: 2 }),
    );
    expect(premium.estimate.monthly_cost).toBe(1460);
    expect(premium.estimate.breakdown[0].description).toBe(
      "Event Hubs premium 2 PU(s) (730h/month)",
    );
    const unknown = await price(
      rated(rows),
      resource("azurerm_eventhub_namespace", { sku: "Dedicated" }),
    );
    expect(unknown.missing).toBe(
      "Add component AZURE_EVENTHUB_TIER_PRICES:dedicated to CLOUDCOST_RATES_FILE.",
    );
  });
});
