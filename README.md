# CloudCostMCP

Estimates what infrastructure code will cost on AWS, Azure and Google Cloud, from a terminal or from an MCP client. When a price is missing, it says so and gives no total.

[![CI](https://github.com/JadenRazo/CloudCostMCP/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/JadenRazo/CloudCostMCP/actions/workflows/ci.yml) ![Node.js](https://img.shields.io/badge/node-%3E%3D20-brightgreen)

[![Infrastructure code is parsed into a resource list, each price is searched in your rates file and then in a live lookup you allowed, and a coverage check decides whether a total may be shown](https://cdn.jsdelivr.net/gh/JadenRazo/CloudCostMCP@be032af49c0800fbc3d243f9e84bb87ae5c0b229/docs/diagrams/estimate-flow.png)](docs/diagrams/estimate-flow.svg)

## At a glance

- Reads Terraform, OpenTofu, CloudFormation, ARM JSON and Pulumi files. It never changes them and never touches a cloud account.
- Works as a command, `cloudcost`, and as an MCP server with 12 read-only tools. Both use the same engine and give the same figures.
- Ships **no price list** and contacts **no provider** by default. Prices come from your own file, or from a live lookup that you turn on.
- A missing price is never counted as zero. Totals become null, the command exits with 2 and the budget check blocks.
- The tests never contact a provider. CI also installs the finished package and runs it on Node 20, 22 and 24.

> This page describes version 2.0.0. The latest version on npm was still **1.2.3** on 28 December 2026, and 1.x behaves differently. See the [migration guide](docs/PRICING_MIGRATION.md).

## How an estimate is made

1. **Read the code.** The files are parsed into a resource list. Variables and modules are filled in, and anything unclear becomes a warning.
2. **Match the clouds.** When you compare providers, regions, machine sizes and storage types are mapped to their nearest equal.
3. **Find every price.** Your rates file is read first. Only when it has no row, and only for a provider you named, a live lookup asks for the exact price. Nothing is cached, retried or guessed.
4. **Calculate.** Quantity times price, with 730 hours a month unless you change it.
5. **Check the coverage.** If every price was found and no warning is open, you get totals, rankings and savings. If not, you get the list of what is missing.

## Where prices come from

| Source | How to enable | Needs |
| --- | --- | --- |
| Your rates file | `CLOUDCOST_RATES_FILE=/absolute/path/rates.json` | Nothing else. Works offline for every modeled service. |
| AWS and Azure public price endpoints | `CLOUDCOST_LIVE=aws,azure` | No account, key or credential. Covers compute, block and object storage, NAT gateway, load balancers, the Kubernetes control plane and internet egress on both, and database instances on AWS. |
| Google Cloud Billing Catalog | `CLOUDCOST_LIVE=gcp` and your own restricted `GCP_PRICING_API_KEY` | Compute Engine machines only. The project supplies no key. |

- Rows in your file win over live lookups. The two can be combined.
- Rows in your file stop being used 45 days after its `as_of` date. `CLOUDCOST_RATES_MAX_AGE_DAYS` changes that, from 1 to 365.
- The MCP server also needs `CLOUDCOST_MCP_DERIVED=true` before it makes a live lookup, because its output goes to a model.
- `CLOUDCOST_OFFLINE=true` forbids every provider request.

Read the [pricing policy](docs/PRICING_POLICY.md) before you enable a provider. Enabling one is your statement that you may request and use its prices, and several rights questions are unresolved. The [migration guide](docs/PRICING_MIGRATION.md) explains the rate format.

**When a rate is missing,** the resource is listed under `coverage.missing` with the exact row to add. Totals become null with `known_monthly` subtotals, the command exits with 2, rankings and savings are withheld, and `check_cost_budget` blocks.

## Run it yourself

You need Node 20.20.2 or newer. From source:

```sh
npm ci
node dist/cli.js analyze ./terraform
node dist/cli.js estimate ./terraform --provider aws --region us-east-1 --json
node dist/cli.js compare ./terraform --providers aws,azure,gcp --format markdown
node dist/cli.js optimize ./terraform --providers aws
node dist/cli.js what-if ./terraform --changes changes.json --provider aws
node dist/index.js
```

The last command starts the MCP server, which waits for a client on stdio. For Claude Code, use `claude mcp add cloudcost -- node /absolute/path/to/dist/index.js`. Desktop clients can start the same program with the same arguments. Pass settings in the environment of the server process. Never put a key in prompts, a command line, a project file or a shared client configuration.

With the package installed, use `cloudcost` or `cloudcost-mcp`. For an existing local installation the explicit forms are:

```sh
npx --offline --package=@jadenrazo/cloudcost-mcp cloudcost --help
npx --offline --package=@jadenrazo/cloudcost-mcp cloudcost-mcp
```

On npm 10.9.2, the bare scoped name started the MCP server in a local test. Use the explicit form for the command. Pin the version you install.

### Input and output

A folder is read for `.tf` and `.tofu` files. A single file can also be CloudFormation, ARM JSON or Pulumi. `compare` writes markdown, json, csv or focus. Use `--json` for the full result, and `--currency` with `estimate` or `compare`. A changes file can contain `[{"resource_id":"aws_instance.web","attribute":"instance_type","new_value":"t3.large"}]`.

The MCP server keeps its 12 [tool names and input schemas](VERSIONING.md) stable. Besides the five commands above, the tools offer mappings, price lookup, plan and state analysis, anomaly detection and budget checks. The price history tool answers that history is unavailable.

## Using results

Look at the coverage before you use a total. A complete estimate covers only the modeled charges and the resources that were read. These things can change your bill:

- usage assumptions, traffic that is not modeled, taxes and negotiated terms
- limits of the parser
- currency conversion, which uses fixed rates and keeps the original USD figures
- savings from `optimize`, which are illustrative

## How a change is tested and published

[![A pull request is linted, tested, packed, scanned and installed on three Node versions. A release repeats this, audits the dependencies and publishes the scanned file to npm](https://cdn.jsdelivr.net/gh/JadenRazo/CloudCostMCP@be032af49c0800fbc3d243f9e84bb87ae5c0b229/docs/diagrams/delivery-pipeline.png)](docs/diagrams/delivery-pipeline.svg)

1. Every pull request runs types, lint, format and the tests on Node 20, 22 and 24. Test coverage has a floor.
2. The package is built and scanned. Only listed files may be in it, and no prices and no keys.
3. The scanned package is installed into an empty project, where both commands and an MCP session are run.
4. A person publishes a GitHub release. Everything runs again, and a high dependency advisory stops it.
5. The scanned file goes to npm with provenance, and a CycloneDX parts list is added to the release.

A separate job checks the dependencies every day, so a new advisory does not turn an unrelated pull request red.

To run the checks yourself:

```sh
npm ci
npm run check
npm run build
npm test
npm run test:coverage
npm run verify:package
```

`test/helpers/setup.ts` turns off network requests, every rate in the tests is an invented number, and provider answers are synthetic. The integration tests run the built `dist`, so build first. The last command needs the npm registry for a temporary install and a Unix system with tar. It writes `cloudcost-reviewed.tgz`. Never publish test builds.

## Problems solved

**Live prices were 2.6 to 7.5 times too high.** In August 2026, version 1.x picked the wrong AWS row for common machine types, and the Windows price for a Linux machine on Azure. A test that would have caught it existed, but no scheduled job ran it. The [incident report](docs/incidents/2026-08-pricing-drift.md) explains the cause and the fix. Version 2 goes further: a lookup finds the exact price or fails.

**The command did not start.** Every release up to 1.2.0 shipped a `cloudcost` file that crashed at once. It was fixed in [1.2.1](CHANGELOG.md), and now the installed package itself is run before anything is published.

## Documentation

| Page | Content |
| --- | --- |
| [Migration and rate format](docs/PRICING_MIGRATION.md) | What changed from 1.x, how to write a rates file, what is covered |
| [Pricing policy](docs/PRICING_POLICY.md) | Rights, limits and open questions |
| [Versioning](VERSIONING.md) | Which names and schemas stay stable |
| [Contributing](CONTRIBUTING.md) and [security](SECURITY.md) | How to help, how to report a problem |
| [Older documents](docs/README.md) | Written for 1.x and partly obsolete |

## License

MIT applies to the project code, subject to [third-party notices](THIRD_PARTY_NOTICES.md). Provider content and private rates have separate terms.
