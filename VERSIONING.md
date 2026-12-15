# Versioning & Stability

Starting with v1.0.0, CloudCostMCP follows [Semantic Versioning](https://semver.org/). This document defines the **stable public surface** covered by that guarantee, the change-classification rules that determine major/minor/patch bumps, the support policy, and notes for anyone migrating from v0.x.

## 2.0 pricing changes

See [the migration guide](docs/PRICING_MIGRATION.md) for null totals, CLI status 2, offline configuration, missing-price errors, local-only direct rates and disabled history. The 1.x table below retains its tool names and input schemas.

2.0.0 is a major version because output types change: `total_monthly` and `total_yearly` can be null, results carry `coverage`, bundled prices and price history are gone and the CLI gains exit status 2 for a partial result. Tool names, input schemas, both binaries and the documented CLI flags are unchanged. 2.0.0 is proposed on a review branch and is not published.

Stable in 2.x, in addition to the list below: the rates file format (version 1), the `coverage` block (`complete`, `priced`, `requested`, `missing`), `known_monthly` and `known_yearly`, CLI exit statuses 0 (complete), 1 (failure) and 2 (partial), and the meaning of `CLOUDCOST_RATES_FILE`, `CLOUDCOST_LIVE`, `CLOUDCOST_OFFLINE` and `CLOUDCOST_MCP_DERIVED`. The set of rates a live lookup covers can grow in a minor release. The wording of missing-rate messages is not stable.

## Stable surface (SemVer-locked)

Changes to anything in this section are breaking and require a major version bump.

### MCP tools

The following 12 tools and their input schemas are locked. Their names, required fields, and the type shape of their output are stable. See `src/tools/*.ts` for the Zod schemas.

| Tool                 | Purpose                                                                   |
| -------------------- | ------------------------------------------------------------------------- |
| `analyze_terraform`  | Parse Terraform HCL and extract a resource inventory                      |
| `estimate_cost`      | Estimate monthly/yearly cost for a Terraform resource set on one provider |
| `compare_providers`  | Full multi-cloud cost comparison with savings analysis                    |
| `get_equivalents`    | Map Terraform resource types and instance sizes across providers          |
| `get_pricing`        | Direct pricing lookup for a service/resource/region                       |
| `optimize_cost`      | Right-sizing and cross-provider recommendations                         |
| `what_if`            | Scenario cost modeling without modifying source files                     |
| `analyze_plan`       | Cost-of-change analysis from a Terraform plan JSON                        |
| `compare_actual`     | `.tfstate` vs planned cost drift detection                                |
| `price_trends`       | Explicitly unavailable historical pricing query                                            |
| `detect_anomalies`   | Budget and concentration-risk anomaly detection                           |
| `check_cost_budget`  | Agent-side cost guardrail with allow/warn/block verdict                   |

### CLI

The `cloudcost-mcp` and `cloudcost` binaries and their documented flags in the README are stable.

### Package entry points

- `main`: `dist/index.js`
- `types`: `dist/index.d.ts`
- `bin`: `cloudcost-mcp`, `cloudcost`
- Node engine: `>=20.20.2` (see `engines` in `package.json`)

## Not stable (may change in any release)

- Internal parser implementations under `src/parsers/`
- Pricing adapter internals under `src/pricing/aws`, `src/pricing/azure`, `src/pricing/gcp`
- Live lookup internals in `src/pricing/live.ts` and which provider endpoint serves a rate
- Mapping tables under `data/` (2.x ships no price tables and opens no cache; 1.x cache files are ignored)
- Log line format and log levels
- Exit codes beyond `0` (complete), `1` (failure) and `2` (partial result)
- Benchmark scripts and unreleased helper modules

## Change classification

| Change                                           | Bump  |
| ------------------------------------------------ | ----- |
| Remove or rename a tool                          | Major |
| Remove a required input field from a tool schema | Major |
| Change the type of an existing output field      | Major |
| Raise the minimum Node.js version                | Major |
| Add a new tool                                   | Minor |
| Add an optional input field                      | Minor |
| Add a new output field                           | Minor |
| Add a new provider/region/resource               | Minor |
| Bugfix                                           | Patch |
| Performance improvement                          | Patch |
| Mapping table update                             | Patch |
| Add a rate to live lookup coverage               | Minor |
| Dependency bump without API change               | Patch |

## Deprecation

Before a tool or field is removed in a future major, it will be marked deprecated in its description for at least one minor release, with the replacement documented in `CHANGELOG.md`.

## Support policy

- The latest minor line receives security and bug fixes.
- The previous minor line receives security fixes only, for 6 months after the next minor is released.
- CVE reports: see [`SECURITY.md`](./SECURITY.md).

## Migration notes

### 0.x → 1.0

**There are no breaking API changes.** v1.0 ratifies the existing v0.5 surface as stable under SemVer. If your integration works on v0.5.x it will work on v1.0.0 without modification.

What v1.0 added beyond the v0.5 surface:

- Formal stability contract (this document).
- Security advisories in transitive dependencies (hono, `@hono/node-server`, path-to-regexp, vite) resolved via npm overrides.
- Smoke integration tests against live provider pricing APIs, runnable via `RUN_INTEGRATION=1` and scheduled weekly in CI.
- Hardened npm publish workflow (tests + audit gate releases).

Node 20 remains the minimum. No change from v0.5.

### Pinning

Once on v1.0 you can safely pin with a caret range:

```json
"@jadenrazo/cloudcost-mcp": "^1.0.0"
```

This accepts bugfixes, pricing refreshes, and additive features, and will not pull in breaking changes.
