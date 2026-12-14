# CloudCostMCP

![Node.js](https://img.shields.io/badge/node-%3E%3D20-brightgreen)

Estimate infrastructure costs from a local terminal or MCP client. Node 20.20.2 or newer is required. This is the proposed 2.0 migration. The published 1.x packages behave differently.

**New default**  CloudCost reads authorized rates you supply. It includes no cloud price lists and makes no provider pricing requests by default. Inventory analysis and mappings still work without prices, accounts or keys. Missing prices block budget decisions. See [migration and rate format](docs/PRICING_MIGRATION.md) and [pricing rights and limits](docs/PRICING_POLICY.md).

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

On npm 10.9.2, the bare scoped name selected the matching MCP executable in a local two-bin test. Use the explicit form for the CLI. Avoid unpinned registry installs until the migration ships.

## Using results

CLI directories read .tf and .tofu files. A single file can also use the existing CloudFormation, ARM JSON or Pulumi parser. CLI compare supports markdown, json, csv and focus. Use --json for the result envelope and --currency for estimate or compare. A changes file can contain `[{"resource_id":"aws_instance.web","attribute":"instance_type","new_value":"t3.large"}]`.

MCP keeps the 12 [tool names and input schemas](VERSIONING.md). The CLI and MCP use the same estimation, comparison, optimization and what-if handlers. The other tools provide inventory, mappings, local price lookup, plan and state analysis, anomaly detection, budget checks and an explicit unavailable history result.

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

The last command requires npm registry access for a temporary install and a Unix runner with tar. It checks the actual archive and both commands before producing cloudcost-reviewed.tgz. Never publish test builds.

MIT applies to the project code subject to [third-party notices](THIRD_PARTY_NOTICES.md). Provider content and private rates have separate terms.
