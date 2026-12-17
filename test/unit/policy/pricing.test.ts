import { it } from "vitest";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PricingEngine } from "../../../src/pricing/pricing-engine.js";
import { PricingCache } from "../../../src/pricing/cache.js";
import { CostEngine } from "../../../src/calculator/cost-engine.js";
import { DEFAULT_CONFIG } from "../../../src/types/config.js";
import { estimateCost } from "../../../src/tools/estimate-cost.js";
import { compareProviders } from "../../../src/tools/compare-providers.js";
import { checkCostBudget } from "../../../src/tools/check-cost-budget.js";
import { whatIf } from "../../../src/tools/what-if.js";
import { optimizeCost } from "../../../src/tools/optimize-cost.js";
import { detectAnomalies } from "../../../src/tools/detect-anomalies.js";
import { priceTrends } from "../../../src/tools/price-trends.js";

const config = {
  ...DEFAULT_CONFIG,
  pricing: { ...DEFAULT_CONFIG.pricing, include_data_transfer: false },
};
const input = {
  provider: "aws" as const,
  region: "us-east-1",
  files: [
    {
      path: "demo.json",
      content: JSON.stringify({
        Resources: {
          Demo: { Type: "AWS::EC2::Instance", Properties: { InstanceType: "t3.micro" } },
        },
      }),
    },
  ],
};
const row = {
  provider: "aws",
  region: "us-east-1",
  service: "compute",
  sku: "t3.micro",
  unit: "Hrs",
  price: 7,
};
const vm = {
  provider: "aws" as const,
  region: "us-east-1",
  id: "Demo",
  type: "aws_instance",
  name: "demo",
  attributes: { instance_type: "t3.micro" },
  tags: {},
  source_file: "demo.json",
};
async function fixture(
  run: (
    make: (rates: object[], age?: number, channel?: "cli" | "mcp") => PricingEngine,
    cache: PricingCache,
  ) => Promise<void>,
) {
  const env = { ...process.env },
    original = globalThis.fetch;
  const dir = mkdtempSync(join(tmpdir(), "cloudcost-policy-"));
  const db = join(dir, "cache.db");
  try {
    process.env.CLOUDCOST_RATES_FILE = join(dir, "test.json");
    process.env.CLOUDCOST_LIVE = "aws,gcp,azure";
    delete process.env.GCP_PRICING_API_KEY;
    delete process.env.CLOUDCOST_MCP_DERIVED;
    delete process.env.CLOUDCOST_OFFLINE;
    globalThis.fetch = async () => {
      throw Error("Unexpected fetch");
    };
    const cache = new PricingCache(db);
    await run((rates, age = 0, channel = "cli") => {
      writeFileSync(
        join(dir, "test.json"),
        JSON.stringify({
          version: 1,
          as_of: new Date(Date.now() - age * 86400000).toISOString(),
          currency: "USD",
          rates,
        }),
      );
      return new PricingEngine(cache, config, channel);
    }, cache);
    assert(!existsSync(db));
  } finally {
    for (const key of [
      "CLOUDCOST_RATES_FILE",
      "CLOUDCOST_LIVE",
      "GCP_PRICING_API_KEY",
      "CLOUDCOST_MCP_DERIVED",
      "CLOUDCOST_OFFLINE",
    ]) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
    globalThis.fetch = original;
    rmSync(dir, { recursive: true, force: true });
  }
}

it("accepts zero and rejects invalid, expired and duplicate local rates", () =>
  fixture(async (make, cache) => {
    const price = async (rows: object[], age = 0) =>
      make(rows, age).getProvider("aws").getComputePrice(row.sku, row.region);
    assert.equal((await price([{ ...row, price: 0 }])).price_per_unit, 0);
    for (const rows of [
      [row, row],
      [{ ...row, price: -3 }],
      [{ ...row, unit: "month" }],
      [{ ...row, price: "7" }],
    ])
      await assert.rejects(price(rows), /Invalid/);
    await assert.rejects(price([row], 45), /expired/);
    await assert.rejects(price([row], -1), /Invalid/);
    assert.match(
      JSON.stringify(
        priceTrends({ ...row, resource_type: row.sku, provider: "aws", limit: 10 }, cache),
      ),
      /disabled/,
    );
  }));
it("shares local estimates and blocks incomplete decisions", () =>
  fixture(async (make, cache) => {
    const engine = make([row, { ...row, sku: "t3.large", price: 11 }], 0, "mcp");
    const result = await estimateCost(input, engine, config);
    assert.match(JSON.stringify(result), /"total_monthly":5110/);
    const changes = [{ resource_id: "Demo", attribute: "instance_type", new_value: "t3.large" }];
    assert.equal((await whatIf({ ...input, changes }, engine, config)).total_delta_monthly, 2920);
    assert.equal(
      (await checkCostBudget({ ...input, max_monthly: 7000 }, engine, config)).verdict,
      "allow",
    );
    assert.equal((await checkCostBudget(input, engine, DEFAULT_CONFIG)).verdict, "block");
    assert.match(
      JSON.stringify(await estimateCost(input, engine, DEFAULT_CONFIG)),
      /"total_monthly":null/,
    );
    for (const format of ["csv", "markdown", "focus", "json"] as const) {
      const r = (await compareProviders(
        { files: input.files, format, providers: ["aws", "gcp"] },
        engine,
        config,
      )) as { coverage: { complete: boolean }; report: string };
      assert.equal(r.coverage.complete, false);
      assert.match(r.report, /incomplete/i);
      assert.doesNotMatch(r.report, /cheaper/i);
    }
    assert.match(
      JSON.stringify(
        await optimizeCost({ files: input.files, providers: ["aws"] }, engine, config),
      ),
      /"reserved_pricing":\[\]/,
    );
    await assert.rejects(
      optimizeCost({ files: input.files, providers: ["aws", "azure"] }, engine, config),
      /Incomplete/,
    );
    assert.equal(
      (await detectAnomalies({ ...input, budget_monthly: 8 }, engine, cache, config)).total_monthly,
      5110,
    );
    const mixed = await new CostEngine(engine, config).calculateBreakdown(
      [vm, { ...vm, id: "Other", type: "unknown" }],
      "aws",
      vm.region,
    );
    assert.equal(mixed.coverage?.priced, 1);
    assert.equal(mixed.coverage?.missing[0].resource_id, "Other");
    assert.equal(
      (await new CostEngine(engine, config).calculateBreakdown([vm], "aws", vm.region, ["skipped"]))
        .coverage?.complete,
      false,
    );
  }));
it("keeps the key in a header, rejects truncated catalogs and never echoes transport errors", () =>
  fixture(async (make) => {
    const engine = make([row]);
    const price = () => engine.getProvider("gcp").getComputePrice("e2-standard-2", "us-central1");
    await assert.rejects(price(), /GCP_PRICING_API_KEY/);
    const key = "synthetic-secret-value";
    process.env.GCP_PRICING_API_KEY = key;
    let calls = 0;
    globalThis.fetch = async (url, init) => {
      calls++;
      assert(!String(url).includes(key));
      assert.equal(new Headers(init?.headers).get("x-goog-api-key"), key);
      assert.equal(init?.redirect, "error");
      const ram = String(url).includes("pageToken=second");
      return Response.json({
        nextPageToken: ram ? "" : "second",
        skus: [
          {
            skuId: "fake",
            description: "E2 Instance test",
            category: {
              serviceDisplayName: "Compute Engine",
              resourceFamily: "Compute",
              resourceGroup: ram ? "RAM" : "CPU",
              usageType: "OnDemand",
            },
            serviceRegions: ["us-central1"],
            pricingInfo: [
              {
                effectiveTime: new Date().toISOString(),
                pricingExpression: {
                  usageUnit: ram ? "GiBy.h" : "h",
                  tieredRates: [{ unitPrice: { currencyCode: "USD", units: ram ? "3" : "2" } }],
                },
              },
            ],
          },
        ],
      });
    };
    assert.equal((await price()).price_per_unit, 28);
    assert.equal(calls, 2);
    globalThis.fetch = async () => Response.json({ skus: [], nextPageToken: "bad" });
    await assert.rejects(price(), /invalid response/);
    globalThis.fetch = async () => {
      throw Error(key);
    };
    await assert.rejects(price(), (error) => !String(error).includes(key));
    globalThis.fetch = async () => {
      throw new DOMException(key, "TimeoutError");
    };
    await assert.rejects(price(), /timeout/);
    globalThis.fetch = async () => new Response(key, { status: 403 });
    await assert.rejects(price(), /403/);
  }));
it("filters exact live VM rows and strips provider unit rates", () =>
  fixture(async (make) => {
    let calls = 0;
    globalThis.fetch = async (url) => {
      calls++;
      if (String(url).includes("amazonaws.com"))
        return new Response(
          "SKU,Instance Type,Operating System,TermType,Tenancy,Capacity Status,Product Family,Pre Installed S/W,Unit,Currency,Region Code,Operation,PricePerUnit,EffectiveDate,StartingRange,EndingRange\nsample,t3.micro,Linux,OnDemand,Shared,Used,Compute Instance,NA,Hrs,USD,us-east-1,RunInstances,9,2026-01-01,0,Inf\n",
        );
      return Response.json({
        Items: [
          {
            armRegionName: "eastus",
            armSkuName: "Standard_B1s",
            type: "Consumption",
            currencyCode: "USD",
            serviceName: "Virtual Machines",
            unitOfMeasure: "1 Hour",
            tierMinimumUnits: 0,
            productName: "Virtual Machines",
            meterName: "Synthetic VM",
            retailPrice: 0,
          },
        ],
      });
    };
    const engine = make([{ ...row, sku: "other" }]);
    assert.equal(await engine.getPrice("aws", "compute", row.sku, row.region), null);
    const live = await estimateCost(input, engine, config);
    assert.match(JSON.stringify(live), /"total_monthly":6570/);
    assert.doesNotMatch(JSON.stringify(live), /unit_price/);
    assert.equal(
      (await engine.getProvider("azure").getComputePrice("Standard_B1s", "eastus")).price_per_unit,
      0,
    );
    await estimateCost(input, engine, config);
    await estimateCost(input, make([row]), config);
    await estimateCost(input, make([{ ...row, sku: "other" }], 0, "mcp"), config);
    process.env.CLOUDCOST_OFFLINE = "true";
    await estimateCost(input, make([{ ...row, sku: "other" }]), config);
    assert.equal(calls, 3);
  }));

it("routes service calculators through exact regional component rows", () =>
  fixture(async (make) => {
    const parts = [
      "AZURE_APIM_TIER_MONTHLY:basic",
      "AWS_REST_API_PER_MILLION_REQUESTS",
      "AWS_HTTP_API_PER_MILLION_REQUESTS",
      "AWS_WEBSOCKET_PER_MILLION_MESSAGES",
      "AWS_WEBSOCKET_PER_MILLION_CONNECTION_MINUTES",
      "AZURE_APIM_CONSUMPTION_PER_10K_CALLS",
      "GCP_API_GATEWAY_PER_MILLION_CALLS",
      "GCP_API_GATEWAY_FREE_TIER_CALLS",
      "ELASTICACHE_NODE_PRICES:cache.t3.micro",
      "AZURE_REDIS_PRICES:standard:c1",
      "GCP_REDIS_PRICES:basic",
      "CLOUDFRONT_DATA_FIRST_10TB_PER_GB",
      "AZURE_ACR_STORAGE_PRICE:basic",
      "AWS_ECR_STORAGE_PRICE_PER_GB",
      "GCP_ARTIFACT_REGISTRY_STORAGE_PRICE_PER_GB",
      "AWS_ROUTE53_PER_ZONE",
      "AWS_ROUTE53_PER_MILLION_QUERIES",
      "AZURE_DNS_PER_ZONE",
      "AZURE_DNS_PER_MILLION_QUERIES",
      "GCP_CLOUD_DNS_PER_ZONE",
      "GCP_CLOUD_DNS_PER_MILLION_QUERIES",
      "AWS_MQ_INSTANCE_PRICES:mq.m5.large",
      "AZURE_EVENTHUB_TIER_PRICES:standard",
      "AWS_MQ_STORAGE_PER_GB",
      "GCP_PUBSUB_SUBSCRIPTION_PER_MILLION_OPS",
      "AWS_SNS_PER_MILLION_REQUESTS",
      "AWS_SNS_FREE_TIER_REQUESTS",
      "AWS_SNS_HTTP_PER_100K",
      "AZURE_SERVICE_BUS_BASIC_MONTHLY",
      "AZURE_SERVICE_BUS_BASIC_PER_MILLION_OPS",
      "AZURE_SERVICE_BUS_STANDARD_MONTHLY",
      "AZURE_SERVICE_BUS_STANDARD_PER_MILLION_OPS",
      "GCP_PUBSUB_PER_TIB",
      "GCP_PUBSUB_FREE_TIER_GIB",
      "SAGEMAKER_INSTANCE_PRICES:ml.m5.large",
      "VERTEX_AI_MACHINE_PRICES:n1-standard-4",
      "APP_SERVICE_PRICES:basic",
      "COSMOS_SERVERLESS_PER_MILLION_RU",
      "COSMOS_PROVISIONED_PER_100_RU_PER_HR",
      "COSMOS_STORAGE_PER_GB",
      "AZURE_FUNC_PER_MILLION_EXECUTIONS",
      "AZURE_FUNC_GB_SECOND_PRICE",
      "CLOUD_RUN_VCPU_PER_SECOND",
      "CLOUD_RUN_MEMORY_GIB_PER_SECOND",
      "BIGQUERY_QUERY_PER_TB",
      "BIGQUERY_STORAGE_PER_GB",
      "GCF_PER_MILLION_INVOCATIONS",
      "GCF_GB_SECOND_PRICE",
      "AWS_OPENSEARCH_HOURLY_RATES:t3.medium.search",
      "AWS_OPENSEARCH_EBS_GP3_PER_GB",
      "AWS_OPENSEARCH_EBS_GP2_PER_GB",
      "AWS_SECRETS_MANAGER_PER_SECRET",
      "AWS_SECRETS_MANAGER_PER_10K_API_CALLS",
      "AZURE_KEY_VAULT_PER_10K_OPERATIONS",
      "GCP_SECRET_MANAGER_PER_VERSION",
      "GCP_SECRET_MANAGER_PER_10K_ACCESS_OPS",
      "LAMBDA_GB_SECOND_PRICE:x86_64",
      "LAMBDA_REQUEST_PRICE_PER_MILLION",
      "DYNAMO_ON_DEMAND_WRITE_PER_MILLION",
      "DYNAMO_ON_DEMAND_READ_PER_MILLION",
      "DYNAMO_STORAGE_PER_GB",
      "DYNAMO_PROVISIONED_WCU_PER_HR",
      "DYNAMO_PROVISIONED_RCU_PER_HR",
      "SQS_STANDARD_PER_MILLION",
      "SQS_FIFO_PER_MILLION",
      "AWS_WAF_WEB_ACL_MONTHLY",
      "AWS_WAF_RULE_MONTHLY",
      "AWS_WAF_PER_MILLION_REQUESTS",
      "AZURE_WAF_GATEWAY_MONTHLY",
      "AZURE_WAF_RULE_MONTHLY",
      "AZURE_WAF_PER_MILLION_REQUESTS",
      "GCP_WAF_POLICY",
      "GCP_WAF_RULE",
      "GCP_WAF_MILLION",
      "CLOUDFRONT_NEXT_GB",
      "NAT_DATA_GB",
      "EGRESS_GB",
      "AZURE_SEARCH_MONTH",
      "GCP_SEARCH_MONTH",
    ];
    for (const [provider, services] of [
      [
        "aws",
        [
          "aws_cloudfront_distribution",
          "aws_route53_zone",
          "aws_dynamodb_table",
          "aws_api_gateway_rest_api",
          "aws_apigatewayv2_api",
          "aws_lambda_function",
          "aws_sqs_queue",
          "aws_secretsmanager_secret",
          "aws_elasticache_cluster",
          "aws_ecr_repository",
          "aws_opensearch_domain",
          "aws_mq_broker",
          "aws_sns_topic",
          "aws_sagemaker_endpoint",
          "aws_wafv2_web_acl",
          "aws_eks_cluster",
          "aws_lb",
          "aws_nat_gateway",
          "aws_db_instance",
          "aws_ebs_volume",
        ],
      ],
      [
        "azure",
        [
          "azurerm_redis_cache",
          "azurerm_app_service_plan",
          "azurerm_cosmosdb_account",
          "azurerm_function_app",
          "azurerm_container_registry",
          "azurerm_key_vault",
          "azurerm_dns_zone",
          "azurerm_api_management",
          "azurerm_web_application_firewall_policy",
          "azurerm_servicebus_namespace",
          "azurerm_eventhub_namespace",
        ],
      ],
      [
        "gcp",
        [
          "google_redis_instance",
          "google_cloud_run_service",
          "google_bigquery_dataset",
          "google_cloudfunctions_function",
          "google_artifact_registry_repository",
          "google_secret_manager_secret",
          "google_dns_managed_zone",
          "google_apigateway_api",
          "google_pubsub_topic",
          "google_pubsub_subscription",
          "google_vertex_ai_endpoint",
        ],
      ],
    ] as const) {
      const rows: object[] = parts.map((sku) => ({
        ...row,
        service: "component",
        provider,
        sku,
        unit: "USD",
        price: sku.includes("FREE_TIER") ? 0 : 3,
      }));
      for (const [service, sku] of [
        ["kubernetes", "standard"],
        ["load-balancer", "application"],
        ["nat-gateway", "nat"],
      ])
        rows.push({ ...row, service, sku, provider });
      rows.push(
        { ...row, provider, service: "database", sku: "db.t3.micro", variant: "mysql" },
        { ...row, provider, service: "storage", sku: "gp3", unit: "GB-Mo" },
        { ...row, provider, service: "storage", sku: "gp2", unit: "GB-Mo" },
      );
      const resources = services.map((type) => ({
        ...vm,
        id: type,
        provider,
        type,
        attributes:
          type === "azurerm_app_service_plan"
            ? { sku: "basic" }
            : type === "aws_db_instance"
              ? { instance_class: "db.t3.micro", engine: "mysql" }
              : type === "aws_elasticache_cluster"
                ? { instance_type: "cache.t3.micro" }
                : type === "aws_dynamodb_table"
                  ? { billing_mode: "PAY_PER_REQUEST" }
                  : type === "aws_apigatewayv2_api"
                    ? { api_type: "HTTP" }
                    : type === "aws_opensearch_domain"
                      ? { instance_type: "t3.medium.search" }
                      : type === "aws_mq_broker"
                        ? { instance_type: "mq.m5.large" }
                        : type === "aws_sagemaker_endpoint"
                          ? { instance_type: "ml.m5.large" }
                          : type === "google_vertex_ai_endpoint"
                            ? { machine_type: "n1-standard-4" }
                            : {},
      }));
      const result = await new CostEngine(make(rows), DEFAULT_CONFIG).calculateBreakdown(
        resources,
        provider,
        row.region,
      );
      assert.deepEqual(result.coverage?.missing, []);
      assert.equal(result.by_resource.length, services.length + 1);
      assert.equal(result.estimated_egress_monthly, 300);
      assert(
        result.by_resource.every(
          (e) => e.pricing_source === "local" && Number.isFinite(e.monthly_cost),
        ),
      );
    }
  }));
