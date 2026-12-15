# CloudCostMCP

![Node.js](https://img.shields.io/badge/node-%3E%3D20-brightgreen)

Estimate infrastructure costs from a local terminal or MCP client. Node 20.20.2 or newer is required. This describes version 2. The 1.x packages behave differently; see the migration guide below.

**New default**  CloudCost reads authorized rates you supply. It includes no cloud price lists and makes no provider pricing requests by default. Inventory analysis and mappings still work without prices, accounts or keys. Missing prices block budget decisions. See [migration and rate format](docs/PRICING_MIGRATION.md) and [pricing rights and limits](docs/PRICING_POLICY.md).

## Where prices come from

| Source | How to enable | Needs |
| --- | --- | --- |
| Your rates file | `CLOUDCOST_RATES_FILE=/absolute/path/rates.json` | Nothing else. Works offline for every modeled service. |
| AWS and Azure public price endpoints | `CLOUDCOST_LIVE=aws,azure` | No account, key or credential. Covers compute, block and object storage, NAT gateway, load balancers, the Kubernetes control plane and internet egress on both, and database instances on AWS. |
| Google Cloud Billing Catalog | `CLOUDCOST_LIVE=gcp` and your own restricted `GCP_PRICING_API_KEY` | Compute Engine machines only. The project supplies no key. |

Rows in your file win over live lookups, and the two can be combined. The MCP server additionally needs `CLOUDCOST_MCP_DERIVED=true` before it makes a live lookup, because its output goes to a model. `CLOUDCOST_OFFLINE=true` forbids every provider request. Read the [pricing policy](docs/PRICING_POLICY.md) before enabling a provider: enabling one is your statement that you may request and use its prices, and several rights questions are unresolved.

A rate that no source supplies is never treated as zero. The resource is listed under `coverage.missing` with the exact row to add, totals become null with `known_monthly` subtotals, the CLI exits 2, rankings and savings are withheld and `check_cost_budget` blocks.

## Run from source

```sh
npm ci
node dist/cli.js analyze ./terraform
node dist/cli.js estimate ./terraform --provider aws --region us-east-1 --json
node dist/cli.js compare ./terraform --providers aws,azure,gcp --format markdown
node dist/cli.js optimize ./terraform --providers aws
node dist/cli.js what-if ./terraform --changes changes.json --provider aws
node dist/index.js
```

The last command waits for an MCP client on stdio. For Claude Code, use `claude mcp add cloudcost -- node /absolute/path/to/dist/index.js`. Desktop clients can launch the same executable and arguments. Pass configuration in the server process environment. Never put a key in prompts, a command line, a project file or a shared client configuration.

With the reviewed package installed, use `cloudcost` or `cloudcost-mcp`. For an existing local installation the explicit forms are

```sh
npx --offline --package=@jadenrazo/cloudcost-mcp cloudcost --help
npx --offline --package=@jadenrazo/cloudcost-mcp cloudcost-mcp
```

On npm 10.9.2, the bare scoped name selected the matching MCP executable in a local two-bin test. Use the explicit form for the CLI. Pin the version you install: 1.x and 2.x behave differently.

## Using results

CLI directories read .tf and .tofu files. A single file can also use the existing CloudFormation, ARM JSON or Pulumi parser. CLI compare supports markdown, json, csv and focus. Use --json for the result envelope and --currency for estimate or compare. A changes file can contain `[{"resource_id":"aws_instance.web","attribute":"instance_type","new_value":"t3.large"}]`.

MCP keeps the 12 [tool names and input schemas](VERSIONING.md). The CLI and MCP use the same pricing engine, policy and estimation, comparison, optimization and what-if handlers, so the same inventory and rates give the same figures from either command. The other tools provide inventory, mappings, local price lookup, plan and state analysis, anomaly detection, budget checks and an explicit unavailable history result.

Inspect coverage before using totals. A complete estimate covers the modeled charges and parsed inventory only. Usage assumptions, unmodeled traffic, taxes, negotiated terms and parser limitations can change your bill. The 730-hour default is configurable for VM estimates. Currency conversion uses static FX assumptions and retains original USD figures. Optimization savings are illustrative.

## Verify

```sh
npm ci
npm run check
npm run build
npm test
npm run test:coverage
npm run verify:package
```

The tests never contact a provider. `test/helpers/setup.ts` disables fetch, every rate is an invented number and provider responses are synthetic. They cover the calculators, the rates file, live lookup parsing against synthetic responses, the five CLI commands and four report formats, the 12 MCP tools over a real stdio session, equal CLI and MCP results from one inventory and one rates file, and the package scanner against seeded bad archives. The integration tests run the built `dist`, so build first.

The last command requires npm registry access for a temporary install and a Unix runner with tar. It checks the actual archive, then installs it into an empty project and runs both commands and an MCP SDK session before producing cloudcost-reviewed.tgz. Never publish test builds.

MIT applies to the project code subject to [third-party notices](THIRD_PARTY_NOTICES.md). Provider content and private rates have separate terms.
