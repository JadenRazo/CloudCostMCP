# Migrating to CloudCostMCP 2

This is a breaking change. Both binaries, command names, flags, MCP tools and JSON text envelopes remain. Remove assumptions about automatic fallback rates, numeric totals and historical comparisons.

## Start offline

Create a private JSON file outside your repository, set CLOUDCOST_RATES_FILE to its absolute path, then restart the CLI or MCP process. The example below creates synthetic prices for testing only.

```sh
export CLOUDCOST_RATES_FILE="$HOME/sample.rates.json"
export CLOUDCOST_OFFLINE=true
node --input-type=module <<'JS'
import {writeFileSync} from 'node:fs';
const base = { provider: "aws", region: "us-east-1" };
const synthetic = 7, included = 0;
const rates = [
  { ...base, service:"compute", sku:"t3.micro", unit:"Hrs", price:synthetic },
  { ...base, service:"component", sku:"EGRESS_GB", unit:"USD", price:included }
];
writeFileSync(process.env.CLOUDCOST_RATES_FILE, JSON.stringify({
  version:1, currency:"USD", as_of:new Date().toISOString(), rates
}), {flag:"wx", mode:0o600});
JS
node dist/cli.js estimate main.tf --provider aws --region us-east-1 --json
```

With just `resource "aws_instance" "example" { instance_type = "t3.micro" }`, this test gives 7 × 730 = 5,110 synthetic USD monthly plus explicitly zero egress. Replace all synthetic values with authorized inputs and use the actual rate vintage. Never refresh an old date just to pass validation.

Use version 1, USD, a canonical UTC timestamp with milliseconds, and 1–20,000 rows up to 4 MiB. Only the keys shown and optional variant are accepted. Match exact provider, region, service and SKU. Variant matching is case insensitive. Prices must be finite numbers from zero to 1 trillion. No duplicate keys. Invalid files block lookups, including provider fallback. Rows aged 14 days are marked aging. At 45 days local data expires and must be reviewed. Restart after changing the file.

| Service | SKU | Unit and variant |
| --- | --- | --- |
| compute | Mapped VM size | Hrs. Omit variant for Linux on-demand. Use windows for Windows, or linux:spot, linux:reserved-1yr and similar for explicitly configured models. |
| database | Mapped database class | Hrs, engine as variant, default mysql |
| storage | Storage type or class | GB-Mo |
| nat-gateway | nat | Hrs plus NAT_DATA_GB component |
| load-balancer | application or declared type | Hrs, fixed portion only |
| kubernetes | standard | Hrs plus separate node compute rates when modeled |
| gpu | Accelerator identifier | Hrs, direct local lookup |
| component | Exact calculator key from the missing-rate message | USD per named unit. Keys containing FREE_TIER represent the included quantity. Use zero where no allowance applies. |

Synthetic internet egress defaults to 100 GB per priced provider and region. Supply EGRESS_GB or explicitly exclude the assumption with CLOUDCOST_INCLUDE_DATA_TRANSFER=false. A missing egress rate leaves coverage incomplete. Fixed services need component rows. See the component list below. Spot and reservation discounts are never guessed.

## Optional live compute

Read [pricing policy](PRICING_POLICY.md) before enabling anything. Exact local matches win. To allow authorized missing on-demand compute lookups, unset CLOUDCOST_OFFLINE and set CLOUDCOST_LIVE to a comma-separated list such as aws,azure. Both use direct public requests without credentials. For gcp, also enable Cloud Billing API and supply GCP_PRICING_API_KEY through a secure environment injector. Restrict the key to that API and permitted origins or network addresses as applicable. Follow [key handling guidance](https://docs.cloud.google.com/docs/authentication/api-keys-best-practices). The client uses a header and forbids redirects. No global credentials, SDK profiles or project secrets are read.

For MCP, live derived output additionally requires CLOUDCOST_MCP_DERIVED=true. Keep it unset unless the client, model and transcript destination are authorized. Even with opt-in, get_pricing never returns provider-fetched prices. User-supplied local rates and line items can reach the chosen client. Keep confidential rates out of untrusted sessions.

Current live scope is Linux or Windows shared EC2 via regional CSV, exact Azure consumption VM meters, and mapped Linux GCP machines with all required CPU, RAM, GPU and local SSD components. Ambiguous or paginated Azure results, unsupported products, non-flat Google rates, incomplete components, four simultaneous distinct live lookups already in progress, timeouts or permission errors require a smaller request or local rows. AWS and Azure have a 45-second request limit, GCP 120 seconds and 300 pages. Live effective dates and retrieval timestamps are distinct. An old effective date may describe a currently offered price. Unknown vintage is marked stale.

## Integrations and legacy files

- Inspect coverage.complete, priced, requested and missing, including parser warnings. Estimate and comparison totals become null on incomplete coverage. known_monthly and known_yearly are subtotals. CLI partial results exit 2, fatal errors exit 1. MCP budget checks block with incomplete_coverage and isError. Optimization, change and anomaly calculations reject incomplete inputs. Reports suppress rankings on incomplete comparisons.
- price_trends returns no history. Reserved recommendations are empty. Live estimates omit unit-rate lines. CSV uses N/A, FOCUS uses blank missing amounts and adds x_ metadata columns. Check consumers before migrating.
- Stop old processes and review ~/.cloudcost/cache.db, its journal/WAL files and any CLOUDCOST_CACHE_PATH override. Expired and unexpired legacy rows are ignored. No automatic deletion. Apply retention, legal hold and authorized disposal policy. Old cache TTL settings have no effect.
- CI integrations should use approved offline inputs. The composite action pins the proposed 2.0.0 and needs its reviewed release before external use. PR posting requires post_comment=true. Never provide budgeting secrets or sensitive files to untrusted PR code.
- Live estimates do not model every billable item. Some service calculators retain monthly usage assumptions such as 730 hours. A complete verdict applies to the parsed, modeled scope only. Review defaults, unmodeled usage, taxes and shared charges separately.

## Component keys

Replace <sku> with the exact suffix in the missing-rate message.

```text
APP_SERVICE_PRICES:<sku>
AWS_ECR_STORAGE_PRICE_PER_GB
AWS_HTTP_API_PER_MILLION_REQUESTS
AWS_MQ_INSTANCE_PRICES:<sku>
AWS_MQ_STORAGE_PER_GB
AWS_OPENSEARCH_EBS_GP2_PER_GB
AWS_OPENSEARCH_EBS_GP3_PER_GB
AWS_OPENSEARCH_HOURLY_RATES:<sku>
AWS_REST_API_PER_MILLION_REQUESTS
AWS_ROUTE53_PER_MILLION_QUERIES
AWS_ROUTE53_PER_ZONE
AWS_SECRETS_MANAGER_PER_10K_API_CALLS
AWS_SECRETS_MANAGER_PER_SECRET
AWS_SNS_FREE_TIER_REQUESTS
AWS_SNS_HTTP_PER_100K
AWS_SNS_PER_MILLION_REQUESTS
AWS_WAF_PER_MILLION_REQUESTS
AWS_WAF_RULE_MONTHLY
AWS_WAF_WEB_ACL_MONTHLY
AWS_WEBSOCKET_PER_MILLION_CONNECTION_MINUTES
AWS_WEBSOCKET_PER_MILLION_MESSAGES
AZURE_ACR_STORAGE_PRICE:<sku>
AZURE_APIM_CONSUMPTION_PER_10K_CALLS
AZURE_APIM_TIER_MONTHLY:<sku>
AZURE_DNS_PER_MILLION_QUERIES
AZURE_DNS_PER_ZONE
AZURE_EVENTHUB_TIER_PRICES:<sku>
AZURE_FUNC_GB_SECOND_PRICE
AZURE_FUNC_PER_MILLION_EXECUTIONS
AZURE_KEY_VAULT_PER_10K_OPERATIONS
AZURE_REDIS_PRICES:<sku>
AZURE_SEARCH_MONTH
AZURE_SERVICE_BUS_BASIC_MONTHLY
AZURE_SERVICE_BUS_BASIC_PER_MILLION_OPS
AZURE_SERVICE_BUS_STANDARD_MONTHLY
AZURE_SERVICE_BUS_STANDARD_PER_MILLION_OPS
AZURE_WAF_GATEWAY_MONTHLY
AZURE_WAF_PER_MILLION_REQUESTS
AZURE_WAF_RULE_MONTHLY
BIGQUERY_QUERY_PER_TB
BIGQUERY_STORAGE_PER_GB
CLOUDFRONT_DATA_FIRST_10TB_PER_GB
CLOUDFRONT_NEXT_GB
CLOUD_RUN_MEMORY_GIB_PER_SECOND
CLOUD_RUN_VCPU_PER_SECOND
COSMOS_PROVISIONED_PER_100_RU_PER_HR
COSMOS_SERVERLESS_PER_MILLION_RU
COSMOS_STORAGE_PER_GB
DYNAMO_ON_DEMAND_READ_PER_MILLION
DYNAMO_ON_DEMAND_WRITE_PER_MILLION
DYNAMO_PROVISIONED_RCU_PER_HR
DYNAMO_PROVISIONED_WCU_PER_HR
DYNAMO_STORAGE_PER_GB
EGRESS_GB
ELASTICACHE_NODE_PRICES:<sku>
GCF_GB_SECOND_PRICE
GCF_PER_MILLION_INVOCATIONS
GCP_API_GATEWAY_FREE_TIER_CALLS
GCP_API_GATEWAY_PER_MILLION_CALLS
GCP_ARTIFACT_REGISTRY_STORAGE_PRICE_PER_GB
GCP_CLOUD_DNS_PER_MILLION_QUERIES
GCP_CLOUD_DNS_PER_ZONE
GCP_PUBSUB_FREE_TIER_GIB
GCP_PUBSUB_PER_TIB
GCP_PUBSUB_SUBSCRIPTION_PER_MILLION_OPS
GCP_REDIS_PRICES:<sku>
GCP_SEARCH_MONTH
GCP_SECRET_MANAGER_PER_10K_ACCESS_OPS
GCP_SECRET_MANAGER_PER_VERSION
GCP_WAF_MILLION
GCP_WAF_POLICY
GCP_WAF_RULE
LAMBDA_GB_SECOND_PRICE:<sku>
LAMBDA_REQUEST_PRICE_PER_MILLION
NAT_DATA_GB
SAGEMAKER_INSTANCE_PRICES:<sku>
SQS_FIFO_PER_MILLION
SQS_STANDARD_PER_MILLION
VERTEX_AI_MACHINE_PRICES:<sku>
```
