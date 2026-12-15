# CloudCostMCP

Help users understand multi-cloud infrastructure costs with explainable estimates,
visible assumptions and stable MCP/CLI interfaces. Estimates are not billing
guarantees. Work from the selected revision; in sparse checkouts use
`git ls-tree -r --name-only HEAD` and `git show HEAD:<path>` before declaring code
missing. Prefer current implementation, package scripts and workflows over stale
examples in contributor documentation.

## Find the relevant source

| Task | Start here |
| --- | --- |
| IaC parsing, variables, modules | `src/parsers/index.ts`, `format-detector.ts`, the relevant parser/extractor, `test/unit/parsers/`, `test/fixtures/` |
| Provider prices and freshness | `src/pricing/pricing-engine.ts`, provider adapters, `src/data/loader.ts`, `src/data/freshness.ts`, `src/pricing/policy.ts`, `test/unit/pricing/`, `test/unit/data/` |
| Cost arithmetic and comparisons | `src/calculator/`, `src/mapping/`, `src/types/pricing.ts`, `src/currency.ts`, corresponding unit tests |
| MCP, CLI and reports | `src/tools/`, `src/schemas/`, `src/server.ts`, `src/cli.ts`, `src/reporting/`, `VERSIONING.md` |
| Pricing maintenance or release | `scripts/verify-package.mjs`, `scripts/installed-smoke.mjs`, `docs/PRICING_POLICY.md`, `.github/workflows/` |

## Preserve meaning and contracts

- Preserve `parse_warnings` and resource identity through parsing. Check variable,
  count/for_each and module cases when changing extraction. Keep module path
  containment and bounded inputs; consult `test/unit/security/` for those changes.
  Do not describe unresolved or skipped inputs as a complete inventory.
- Review docs/PRICING_POLICY.md before touching prices. No provider datasets, persistent caches or static rate fallbacks. Preserve coverage, freshness, offline tests and the budget block on missing evidence.
- Prices come from the operator's `CLOUDCOST_RATES_FILE` (`RateBook` in `src/pricing/policy.ts`) and, only when the operator names a provider in `CLOUDCOST_LIVE`, from `src/pricing/live.ts`. `cloudcost` and `cloudcost-mcp` share one `PricingEngine`; the channel argument only adds the MCP consent check. A live lookup is exact or it fails: never widen a match, retry, cache or substitute a rate to make an estimate complete. Add a live lookup only with a synthetic-response test in `test/unit/pricing/live.test.ts` and a row in the migration guide's scope table.
- Tests use invented rates from `test/helpers/rates.ts`. Do not paste provider prices or responses into fixtures.
- Trace quantity × unit price through the relevant calculator. Respect hourly
  versus monthly/storage units and configured monthly hours (compute defaults
  to 730); a per-vCPU price is not a whole-instance price. Preserve the estimate
  factory's rounding and yearly calculation. Synthetic egress remains included
  in totals when enabled and disclosed through warnings/`estimated_egress_monthly`.
- Calculators price in USD. Currency conversion uses static rates in
  `src/currency.ts`; retain original USD totals and exchange-rate vintage where
  emitted. Do not describe these rates as live FX.
- Follow `VERSIONING.md` for the stable tool names, schemas, output types,
  binaries and documented CLI flags. Preserve JSON text result envelopes and
  `isError` handling in `src/tools/index.ts`, CLI success/failure behavior, and
  stderr logging so MCP stdout remains JSON-RPC. Keep tools read-only with
  respect to user infrastructure and source files; legacy pricing caches are ignored.

## Verify the affected behavior

Use the Node requirement in `package.json` (currently `>=20.20.2`). With existing
dependencies, run the relevant subset, for example:

```sh
npm test -- test/unit/parsers
npm test -- test/unit/pricing test/unit/calculator test/unit/data
npm test -- test/unit/tools test/unit/cli test/unit/reporting test/unit/security
npm run check
```

Choose checks by the change; documentation-only work needs source/path and diff
checks, not an installation. For code delivery, run `npm run build` before the
full `npm test` or `npm run test:coverage`: CLI/stdio tests exercise `dist`.
CI runs lint, formatting, coverage and build across its Node matrix.
`test/helpers/setup.ts` disables live fetch. Use synthetic responses to test
provider behavior and report any live validation separately.
Report unrun checks explicitly. `npm ci` invokes the build through `prepare`.

## Delivery

Keep changes focused. PRs use `.github/PULL_REQUEST_TEMPLATE.md` and explain the
problem, resulting behavior, actual checks and material limits; pricing changes
also explain how the numbers were verified. Docs lead with the useful outcome.
Use concise `type: concrete change` commits and record breaking changes under
the versioning contract. Never mark an unrun template check as passed.

A main push uploads the reviewed package. A published release can trigger npm publication with provenance and SBOM. Never trigger remote delivery during local verification.
