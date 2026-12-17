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

Use version 1, USD, a canonical UTC timestamp with milliseconds, and 1–20,000 rows up to 4 MiB. Only the keys shown and optional variant are accepted. Match exact provider, region, service and SKU. Variant matching is case insensitive. Prices must be finite numbers from zero to 1 trillion. No duplicate keys. Invalid files block lookups, including provider fallback. Restart after changing the file.

Results label rates fresh for 13 days after as_of, aging from day 14 and stale from day 45. At 45 days the file also stops being used: every matching lookup fails with "Local rates expired" until you review and refresh it. If your approved rates are reviewed on a longer cycle, set CLOUDCOST_RATES_MAX_AGE_DAYS to a whole number from 1 to 365. That changes only when rates stop being used. Results from rates older than 45 days are still labelled stale, and an invalid value blocks lookups instead of falling back to the default.

| Service | SKU | Unit and variant |
| --- | --- | --- |
| compute | Mapped VM size | Hrs. Omit variant for Linux on-demand. Use windows for Windows, or linux:spot, linux:reserved-1yr and similar for explicitly configured models. |
| database | Mapped database class | Hrs, with the engine as variant. An estimate uses the declared engine. The get_pricing tool reads the mysql row. |
| storage | Storage type or class | GB-Mo |
| nat-gateway | nat | Hrs plus the NAT_DATA_GB component (USD per GB processed). Without declared data the estimate assumes 100 GB and says so. |
| load-balancer | application or declared type | Hrs, fixed portion only |
| kubernetes | standard | Hrs for the control plane, plus the compute row for the node type when a node count is declared |
| gpu | Accelerator identifier | Hrs, direct local lookup |
| component | Exact calculator key from the missing-rate message | USD per named unit. Keys containing FREE_TIER represent the included quantity. Use zero where no allowance applies. |

Synthetic internet egress defaults to 100 GB per priced provider and region. Supply EGRESS_GB (USD per GB) or explicitly exclude the assumption with CLOUDCOST_INCLUDE_DATA_TRANSFER=false. A missing egress rate leaves coverage incomplete; an EGRESS_GB of zero is a price and keeps it complete. Fixed services need component rows. See the component list below. Spot and reservation discounts are never guessed.

A VM root disk with a declared size and no declared type is priced at the target provider's general purpose type (gp3, Premium_LRS or pd-ssd) and the resource carries a note saying so. A declared type with no usable size leaves the VM unpriced. Database storage priced from your rates file uses the storage row for its type, with a note. A live lookup uses the database's own storage rate instead and never the block storage rate.

## Optional live lookups

Read [pricing policy](PRICING_POLICY.md) before enabling anything. Nothing is requested from a provider unless you name it. Exact local rows always win, so a rates file and live lookups can be combined.

To allow lookups for rates your file does not hold, unset CLOUDCOST_OFFLINE and set CLOUDCOST_LIVE to a comma-separated list such as aws,azure. AWS and Azure need no account, key or credential: the requests go straight from your machine to the provider's public price endpoints. For gcp, also enable the Cloud Billing API and supply GCP_PRICING_API_KEY through a secure environment injector. Restrict the key to that API and permitted origins or network addresses as applicable. Follow [key handling guidance](https://docs.cloud.google.com/docs/authentication/api-keys-best-practices). The client sends the key in a header and forbids redirects. No global credentials, SDK profiles or project secrets are read, and the project supplies no key.

For MCP, live derived output additionally requires CLOUDCOST_MCP_DERIVED=true. Keep it unset unless the client, model and transcript destination are authorized. Even with opt-in, get_pricing never returns provider-fetched prices. User-supplied local rates and line items can reach the chosen client. Keep confidential rates out of untrusted sessions.

| Rate | AWS (regional offer CSV) | Azure (Retail Prices API) | GCP (Billing Catalog, own key) |
| --- | --- | --- | --- |
| compute | Shared-tenancy on-demand EC2, Linux or Windows, no pre-installed software | Consumption VM meter, Linux or Windows. Spot, Low Priority, promotional and licensed-image meters are excluded | Mapped Linux machines assembled from CPU, RAM, GPU and local SSD components |
| storage | EBS capacity for gp2, gp3, io1, io2, st1, sc1 and standard. S3 stored capacity for STANDARD, STANDARD_IA, ONEZONE_IA, GLACIER, GLACIER_IR and DEEP_ARCHIVE | Managed disks Premium_LRS, StandardSSD_LRS and Standard_LRS, billed as the smallest disk tier that fits, which for Standard_LRS is 32 GiB. Block blob Hot, Cool, Cold and Archive with LRS | Local rows only |
| database | RDS instance hours for mysql, postgres and mariadb at the Single-AZ rate, and their stored capacity for gp2, gp3, io1, io2 and standard. A Multi-AZ instance's storage comes from the Multi-AZ storage row | Local rows only. Azure database meters are priced per vCore or per instance depending on the series, under names that follow no single rule | Local rows only |
| nat-gateway and NAT_DATA_GB | NAT gateway hours and GB processed | Standard NAT Gateway hours and GB processed, published globally | Local rows only |
| load-balancer | application, network, gateway and classic hours | Application Gateway Standard v2 fixed cost for application; Standard Load Balancer for other types | Local rows only |
| kubernetes | EKS standard-support cluster hours | AKS Standard tier uptime SLA hours | Local rows only |
| EGRESS_GB | Regional internet transfer-out tiers | Internet egress tiers for the region, Microsoft network routing | Local rows only |

Everything else stays local-only on every provider: the component keys listed below, the gpu service, and spot, reserved and savings-plan variants. A lookup outside this table fails with "Live lookup does not cover ..." or "Supply provider/region/service/sku/variant in CLOUDCOST_RATES_FILE", naming the exact row to add.

Assumptions a live rate carries, each stated in the resource's notes where it applies:

- Free monthly egress allowances are account-wide and are not applied. Egress is charged from the first paid tier.
- Storage rates cover stored capacity only. Requests, retrieval, provisioned IOPS and throughput, snapshots and minimum-duration charges are excluded. Load balancer rates cover the fixed hourly portion only.
- Tiered rates are applied to the declared quantity. The effective per-unit rate is the tiered cost divided by the quantity.
- Azure managed disks are billed at the provisioned tier size, not the declared size.
- A Multi-AZ database instance is charged at twice the Single-AZ instance rate. Its storage on AWS is read from the Multi-AZ storage row. With a rates file, storage is charged once at the supplied rate, because a row carries no Multi-AZ rate.
- A database with no declared engine is left unpriced, unless its resource type names the engine. A replica or a restored database takes its engine from its source, so declare it. A database with no declared storage type is priced as gp3 or its mapped equivalent, with a note. That is this tool's assumption and may differ from the provider's default, so declare the type.
- multi_az is read as written: true, false, 1 or 0. Any other value leaves the database unpriced.
- A size, a node or capacity count, or a flag that is written but cannot be read is not replaced by a default. This covers a Terraform variable with no value, a local, an expression, a CloudFormation reference or function, an ARM expression and a Pulumi secret. The parser warns, the resource is left unpriced and the estimate is incomplete. Terraform variables are resolved from their defaults and the supplied tfvars, and whole-value ARM parameter references from their defaults and overrides. Locals, expressions and CloudFormation references are not resolved, so write those values as literals. `nullable = false` on a variable is not read: a null passed to it replaces its default and counts as not declared, where Terraform would use the default. Values in a Terraform state or plan file are taken as Terraform resolved them. Inputs that no calculator reads, such as provisioned IOPS, do not hold a resource back.
- That check covers numbers and flags. In a JSON CloudFormation template or a Pulumi export it also covers the instance type, engine, storage type, load balancer type and billing mode. Other text is passed on as written. Most unresolved text then fails the rate lookup and leaves the resource unpriced. Settings that select a pricing mode are checked against the values that are priced, and anything else leaves the resource unpriced: a DynamoDB billing mode, an Amazon MQ deployment mode, a Memorystore tier, a Service Bus sku, an API Gateway v2 protocol type, Lambda architectures and instance tenancy. A YAML CloudFormation template's short-form tags are not understood: `!Ref Mode` is read as the text Mode.
- The count and for_each meta-arguments are handled separately. One that cannot be resolved is counted as a single instance with a parser warning, so the estimate is incomplete while that instance stays in the known subtotal. count and for_each on a module block are not applied: the module's resources are counted once, with a parser warning unless the count is the number 1. A local module whose directory holds no readable .tf files also warns. An ARM copy loop, condition or nested resource, and a CloudFormation condition, is not evaluated and warns, as does an AKS template with more than one agent pool, of which only the first is priced. Terraform dynamic blocks are not read.
- A node group or node pool is priced as one node's on-demand compute times its declared node count, or times the autoscaling minimum when no count is declared, with a note. With neither it is left unpriced. Spot capacity is not read, and neither is a Windows image on an EKS or GKE node group. GKE counts nodes per zone. A GKE node pool is priced for its own node_locations, or as one zone when its location is a zone and its own cluster is in the same input and adds no zones. The cluster is found through the pool's cluster argument: a reference to the cluster resource, or the cluster's literal name in the same location, and in the same project where both say one. A pool whose cluster cannot be found that way, and any regional count without node_locations, is left unpriced. In a plan that creates the cluster, a cluster argument that takes the id is known only after apply, so set node_locations there. A cluster with node pools declared inside it is left unpriced. A GKE cluster whose default node pool is removed, or that declares no nodes, is priced as its control plane, with a note.
- Every resource in an estimate is priced in one region. It is the region you pass, else the region of the provider configuration, else the one region the resources themselves declare, else the provider default: us-east-1, eastus or us-central1. A Terraform provider configuration is the root module's provider block without an alias, or in a plan file its constant or its single root variable. On Google Cloud that is the google provider, not google-beta. A provider block inside a called module, and a google-beta block that a resource names, count as regions the resources declare. Both sides of a plan are priced in one region. A state file holds none. A Pulumi export's provider region counts as one its resources declare. Resources declare a region through `region`, `availability_zone` or, in plan, state and Pulumi files, an ARN on AWS; `location` on Azure; and `zone`, `region` or `location` on Google Cloud, where a multi-region location such as US is not a region. A CloudFormation template is priced in its Region parameter or in us-east-1, so pass its region. An ARM template uses its location parameter, then its resources' locations.
- The parser warns about regions, and the estimate is incomplete, in these cases:
  - Resources declare more than one region, or one that differs from the provider configuration. This includes a resource or a called module that uses an aliased provider in another region. Passing a region does not clear the warning. Estimate each region on its own.
  - More than one region may be in use and not every one could be read. This is an aliased or module provider whose region cannot be read, or a resource's region or location that cannot be read and is beside a declared region, differs from another unread one, or varies by each or count. The same expression written in two module calls counts as two, because a local can differ between them. A variable passed down unchanged counts as its caller's. Passing a region does not clear the warning. Write the region as a literal or supply its variable. A module that takes its region from anything but one of its own variables, such as a local or a function, has to be changed to use the variable itself.
  - The provider region cannot be read and the resources declare one region. Pass that region, or supply the provider region. Passing another region does not clear the warning.
  - In any other case, the provider region or the one place that resources use cannot be read, or a zone cannot be read and no provider region is declared. Passing a region clears the warning. Provider comparison and cost optimization do not accept a region.
- For those warnings, an unset variable, a local, an expression and `resourceGroup().location` cannot be read. In a plan, neither can a provider region other than a constant or a single root variable. A zone that cannot be read is taken to be in the provider's region, and warns only when no provider region is declared. A place taken from another resource, a data source or a module output warns only when nothing names a region. Otherwise it is priced in the estimate's region without a warning. Passing a region clears that warning for every such place, so two calls of one module that read their region from a data source are both priced in the region you pass, even when they are in different ones. Give each call its location as an input instead, and different ones are warned about. Also priced in the estimate's region without a warning are resources that use a provider configuration with no region written in it, which Terraform takes from the environment.
- No instance or machine type is assumed. A SageMaker endpoint, a Vertex AI endpoint, an OpenSearch domain or an Amazon MQ broker that declares none is left unpriced.
- These are left unpriced because the tool has no rate or model for them: dedicated tenancy, Service Bus Premium, an SNS FIFO topic, an Amazon MQ cluster deployment, a DynamoDB table with replicas, a table class other than STANDARD or global secondary indexes on a PROVISIONED table, Cosmos DB in more than one region, an OpenSearch volume type other than gp2 or gp3, and a load balancer whose type cannot be read, which covers azurerm_lb and google_compute_forwarding_rule.
- A DynamoDB table with no declared billing mode is PROVISIONED, the provider default, and needs its read and write capacity. An EBS volume with no declared type is gp2, the provider default, with a note. An App Service plan is priced as its declared instance count.
- A Terraform plan or state file is read through the same per-type rules as configuration. A value the plan marks as known only after apply is absent, and is treated as not declared.
- CloudFormation, ARM and Pulumi inputs cover fewer resource types than Terraform, and an unsupported type adds a warning. For the types they cover, the rules above on tenancy, DynamoDB, Lambda architectures, Cosmos DB regions and App Service instance counts apply in the same way.
- Coverage says a rate was found for each resource. It does not say every billable part of the resource is modeled. Known parts that are not, and that do not hold a resource back:
  - provisioned IOPS and throughput, snapshots and backups;
  - the operating-system disk of an Azure virtual machine, data disks declared inside a virtual machine, and node disks;
  - Cloud SQL disks;
  - the tier of an AKS control plane, which is not read;
  - OpenSearch dedicated master and warm nodes, and Redis shards;
  - GPUs and other accelerators attached to an instance;
  - additional locations of API Management, replicas of a secret and geo-replication of a container registry;
  - an S3 bucket is priced as STANDARD whatever its lifecycle rules say;
  - a GKE cluster's default node pool is priced from the cluster's initial node count, so a later resize is not read;
  - a Compute Engine boot disk that is also its own google_compute_disk may be counted on both from a state or plan file;
  - an OpenSearch domain that declares no storage or instance count is priced with 10 GB of gp3 and one instance;
  - usage that no template declares, such as requests, invocations and data volumes, is assumed at a stated default and noted on the resource.
- A Cloud SQL instance is priced only when its availability type is ZONAL or not declared. Regional availability bills a standby that is not modeled, so the instance is left unpriced.
- An ElastiCache node with no declared node type is left unpriced. A node that joins a replication group takes its type from the group, which this tool cannot see.
- In a rates file, a database's storage uses the plain storage row for its type, such as azure/<region>/storage/Premium_LRS/. That row also prices every disk of that type in the region, at a flat rate per GB.
- Only rows that match exactly and unambiguously are used. Ambiguous, duplicated, paginated, malformed or not-yet-effective answers leave the resource unpriced.

Limits: four provider connections at a time, up to 64 distinct lookups waiting or running (identical concurrent lookups share one request, and lookups for one AWS regional file share one pass over it), 120 seconds for an AWS file or a GCP catalog read and 45 seconds for an Azure query. A regional AWS file is read as a stream of at most 1 GiB and is never stored, so the first EC2 lookup in a region can take most of that time on a slow connection. Nothing is retried automatically. A timeout, an offline provider, HTTP 429 or another HTTP status each produce their own message and leave the affected resources unpriced, never zero.

Freshness is judged differently for the two sources. Local rates age from the file's as_of. A live rate ages from the moment it was retrieved, because a provider's effective date says when a price began, not whether it is current: a price in force for a year is still the current one. Both timestamps are reported (as_of and retrieved_at). A live rate with no usable effective date is marked stale. Resource line items are omitted whenever any rate in the estimate came from a live lookup, so unit rates are not echoed; totals and quantities remain.

## Integrations and legacy files

- Inspect coverage.complete, priced, requested and missing, including parser warnings. Estimate and comparison totals become null on incomplete coverage. known_monthly and known_yearly are subtotals. CLI partial results exit 2, fatal errors exit 1. MCP budget checks block with incomplete_coverage and isError. Optimization, change and anomaly calculations reject incomplete inputs. Reports suppress rankings on incomplete comparisons.
- price_trends returns no history. Reserved recommendations are empty. Live estimates omit unit-rate lines. CSV uses N/A, FOCUS uses blank missing amounts and adds x_ metadata columns. Check consumers before migrating.
- Stop old processes and review ~/.cloudcost/cache.db, its journal/WAL files and any CLOUDCOST_CACHE_PATH override. Expired and unexpired legacy rows are ignored. No automatic deletion. Apply retention, legal hold and authorized disposal policy. Old cache TTL settings have no effect.
- CI integrations should use approved offline inputs. The composite action takes the exact package version as its version input, default 2.0.0. It asks the registry for that exact version first and stops with "is not published on the npm registry" when it is absent. It never installs a range, a tag or another release. It needs a price source: rates_file, or live after reading the policy. With neither it stops with "no price source". A partial report fails the step unless allow_partial is true, and the coverage output says complete or partial. PR posting requires post_comment=true. Never provide budgeting secrets or sensitive files to untrusted PR code. See [CI integration](https://github.com/JadenRazo/CloudCostMCP/blob/main/docs/ci-integration.md).
- Live estimates do not model every billable item. Some service calculators retain monthly usage assumptions such as 730 hours. A complete verdict applies to the parsed, modeled scope only. Review defaults, unmodeled usage, taxes and shared charges separately.

## Environment

| Variable | Effect |
| --- | --- |
| CLOUDCOST_RATES_FILE | Absolute path to the local rates file. Unset means no local rows. |
| CLOUDCOST_RATES_MAX_AGE_DAYS | Days after as_of at which local rates stop being used. Whole number 1 to 365, default 45. |
| CLOUDCOST_OFFLINE | 1, true, yes or on forbids every provider request, whatever else is set. Unset, empty, 0, false, no or off allows the providers named in CLOUDCOST_LIVE. Any other value, blank space included, is treated as offline, with a warning on stderr. |
| CLOUDCOST_LIVE | Comma-separated aws, azure, gcp. Names the providers that may be asked for missing rates. Unknown names are ignored with a warning on stderr. |
| CLOUDCOST_MCP_DERIVED | true additionally allows live lookups inside the MCP server. |
| GCP_PRICING_API_KEY | Your own restricted key, required for gcp live lookups. Never logged. A key of eight characters or more is also removed from any output and error text it appears in. |
| CLOUDCOST_INCLUDE_DATA_TRANSFER | false removes the synthetic 100 GB egress line. |
| CLOUDCOST_MONTHLY_HOURS | Hours per month for hourly rates, default 730. Must be positive. |
| CLOUDCOST_PRICING_MODEL | on-demand by default. Other models need their own variant rows. |

## Rollback

To go back, pin the last 1.x version exactly ("@jadenrazo/cloudcost-mcp": "1.2.3") in package.json, in MCP client configuration and in the composite action's version input, and remove the 2.x-only variables above. 1.x reads its own bundled tables and cache and ignores CLOUDCOST_RATES_FILE. 1.x output differs: totals are always numeric and there is no coverage block, so consumers written for 2.x null totals must be reverted with it. The 1.x source continues on the release/1.x branch; main builds 2.x. The rights questions in the pricing policy apply to 1.x packages as well and are not settled by rolling back.

## What was tested

Checked on 2026-12-17 on Linux x64, from `npm ci` against the lockfile. The tests use invented rates and synthetic provider responses and never contact a provider.

| Command | Node 24.15.0 |
| --- | --- |
| npm ci | passed |
| npm run check | passed |
| npm run build | passed |
| npm test | 66 files and 1269 tests passed |
| npm run test:coverage | passed: statements 90.94%, branches 84.17%, functions 93.02%, lines 91.81% |
| npm run verify:package | passed: 27 files reviewed |

`npm run verify:package` packs the archive, scans every file in it, installs it into an empty project and there runs `cloudcost --help`, `cloudcost-mcp`, `npm exec --offline -- cloudcost --help` and an MCP SDK session that initializes, lists the 12 tools and calls one. The test suite also feeds the scanner seeded bad archives (an unapproved file, rate tables in a bundle or a document, a key-like string, a changed mapping, a symlink, a second shebang, a changed command name) and requires each to be refused.

The suite runs the same synthetic inventory and rates file through `cloudcost estimate` and the MCP `estimate_cost` tool and requires equal totals, coverage and per-resource amounts, for complete and for partial coverage.

One live check was made on 2026-12-15 with no credentials and no rates file, against a small Terraform inventory: a VM with a root disk, a database instance, an object storage bucket, a NAT gateway, an application load balancer and a Kubernetes cluster, plus the default egress line. Only coverage, timing and messages were recorded.

| Run | Result |
| --- | --- |
| CLOUDCOST_LIVE=aws cloudcost estimate . --provider aws --region us-east-1 --json | Exit 0, coverage complete, 7 of 7 priced, under 20 seconds. The database's storage came from the RDS storage rate |
| CLOUDCOST_LIVE=azure cloudcost estimate . --provider azure --region eastus --json | Exit 2, 6 of 7 priced, total null. The database instance is reported missing with the row to add |
| estimate_cost over MCP with CLOUDCOST_LIVE=azure and CLOUDCOST_MCP_DERIVED=true | Same coverage and the same null total as the CLI |
| estimate_cost over MCP with CLOUDCOST_LIVE=azure only | No provider request. Every resource is reported missing with the row to add or the variable to set |
| CLOUDCOST_LIVE=aws with CLOUDCOST_OFFLINE=true | No provider request, exit 2, total null |
| CLOUDCOST_LIVE=gcp without GCP_PRICING_API_KEY | No provider request, exit 2. The message names the key |

A second live check priced one RDS database at a time in us-east-1, again recording no rate. A Multi-AZ PostgreSQL database with 100 GB of gp3 storage cost exactly twice the same database without Multi-AZ, and its notes named the Multi-AZ storage rate. A Multi-AZ MySQL database on io1 and a MariaDB database on standard storage were priced completely. An Oracle database was left unpriced, exit 2, with the row to add.

The first live check was repeated three times after these fixes. AWS priced 7 of 7 each time. In one Azure run a single request failed in transit; nothing is retried, so the load balancer was left unpriced (5 of 7, exit 2), and the next run priced it.

On Node 22.23.1, npm ci, npm run check, npm run build and npm test also passed on an earlier commit of this work (64 files, 1169 tests). `npm run verify:package` first failed there: npm 10 runs the build while packing and prints it ahead of its own report, which the script tried to read as JSON. The script now finds the archive in the directory it packed into, and passes on Node 22.23.1 and 24.15.0 (27 files reviewed). Coverage was run on Node 24.15.0 only.

GitHub CI runs lint, the format check, coverage, the package check and the build on Node 20, 22 and 24.15.0 for each pull request and for main. Node 20 was tested there only.

Not tested: Windows command shims, GCP live lookups (no key was used), live lookups in other regions and provider rate limits (Azure does not document one for this API).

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
