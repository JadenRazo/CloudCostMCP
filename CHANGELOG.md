# Unreleased major migration

Provider snapshots, history and fixed prices removed. Unknown totals become null, CLI partial results exit 2, and incomplete budget checks block. See docs/PRICING_MIGRATION.md.

Not released. 2.0.0 is on main and is not published; the rights questions in docs/PRICING_POLICY.md are unresolved.

- Prices come from your own `CLOUDCOST_RATES_FILE`, from live lookups you allow with `CLOUDCOST_LIVE`, or both. Nothing is bundled and nothing is requested by default.
- Live lookups need no credentials for AWS and Azure and cover compute, block and object storage, NAT gateways, load balancers, the Kubernetes control plane and internet egress, including the default 100 GB egress line, plus RDS instances on AWS. Azure database instances need rows in the rates file. GCP live lookups cover Compute Engine with your own restricted key. Other services need rows in the rates file; each missing rate names the exact row.
- `cloudcost` and `cloudcost-mcp` use one pricing engine and policy. The MCP server needs `CLOUDCOST_MCP_DERIVED=true` before a live lookup.
- A live rate's freshness is judged from when it was retrieved, and results report both `as_of` and `retrieved_at`. Local rates age from the file's `as_of` and stop being used after 45 days, or after `CLOUDCOST_RATES_MAX_AGE_DAYS` (1 to 365).
- A VM root disk with a size and no declared type is priced as general purpose storage with a note, where it previously left the VM unpriced. A Kubernetes node count without a node type leaves the cluster unpriced with a message that says so. Node pool totals no longer round each node before multiplying.
- An HTTP 429 from a provider is reported as a rate limit and is not retried. The unused retry helper is removed.
- A live estimate prices RDS storage from the engine's own storage rate, and a Multi-AZ instance's storage from the Multi-AZ rate. Azure database storage needs a row in the rates file. With a rates file, Multi-AZ storage is charged once at the supplied rate and the result says so.
- A database with no declared engine is left unpriced with a message to declare it, where it was priced as MySQL. Azure database resource types that name their engine use it. A database with no declared storage type is priced as gp3 and the result now says so.
- `multi_az` is read as written. The text false, as a what-if change sends it, was read as true; a value that is neither true nor false now leaves the database unpriced.
- A size, count or flag that is written but cannot be read, such as a Terraform variable with no value, a local, an expression or a CloudFormation reference, leaves its resource unpriced with a parser warning. It was dropped, and the default that took its place was reported as a complete price: a database with `multi_az = var.ha` was priced Single-AZ.
- A Cloud SQL instance with regional availability is left unpriced, where it was priced as a zonal one. An ElastiCache node with no declared node type is left unpriced, where it was priced as cache.t3.micro.
- A whole-value ARM parameter reference is resolved for a disk size, a server storage size and a node count.
- An EKS node group or a GKE node pool is priced as its declared node count. It was priced as one node whatever the count. With no count and no autoscaling minimum it is left unpriced. GKE counts nodes per zone, so a GKE count is priced only where the zones can be read, and a GKE cluster whose default node pool is removed no longer prices that pool.
- A load balancer type declared in CloudFormation or Pulumi is used. It was stored under a name the calculator did not read, so a network load balancer was priced as an application one.
- No instance or machine type is assumed. A SageMaker endpoint, a Vertex AI endpoint, an OpenSearch domain or an Amazon MQ broker with none declared is left unpriced, where each was priced as a default size.
- Left unpriced, where each was priced as something cheaper or different: dedicated tenancy, Service Bus Premium, an SNS FIFO topic, an Amazon MQ cluster deployment, a DynamoDB table with replicas, a non-standard table class or indexes on a PROVISIONED table, Cosmos DB in more than one region, and azurerm_lb and google_compute_forwarding_rule, which were priced as application load balancers.
- A DynamoDB table with no declared billing mode is PROVISIONED, the provider default, where it was priced on demand. An EBS volume with no declared type is gp2, the provider default, where it was gp3. An App Service plan is priced as its declared instance count, where it was one instance. An S3 bucket is priced as STANDARD, where a lifecycle rule's transition class was read as the bucket's class.
- The region an estimate is priced in can come from the resources. With no provider region, the one region that resources declare is used, so an Azure configuration whose resources name one location is priced there instead of in eastus. Resources in more than one region, or a region that cannot be read, add a parser warning and the estimate is incomplete. Passing the region settles an unread one, unless more than one region may be in use or the resources declare a different one. Plan, state, Pulumi and ARM inputs choose the region the same way, where they took the first resource's.
- A Terraform plan or state file is read through the same per-type rules as configuration. It carried a short list of attributes, so a database class, a Lambda memory size or a billing mode was dropped.
- count or for_each on a module, a local module with no readable files, an ARM copy loop, condition or nested resource, and extra AKS agent pools each add a parser warning. They were ignored silently.
- A Cloud Storage bucket's storage class, Cloud Run limits written as a map, and an RDS storage type in CloudFormation or Pulumi are read. Each was dropped.
- Tenancy, DynamoDB indexes, replicas and table class, Lambda architectures, FIFO queues, Cosmos DB locations and App Service capacity are read from CloudFormation, Pulumi and ARM inputs where those formats cover the resource. They were dropped. A CloudFormation condition adds a warning.
- A plan that only deletes is priced in its own provider and region. It was priced as AWS in us-east-1.
- A GKE node pool is matched to its own cluster, so one in a multi-zonal cluster is no longer priced for one zone. A cluster with node pools declared inside it is left unpriced. An AKS node pool is priced from Terraform.
- A live lookup that finds or covers nothing names the rates-file row that would replace it.
- An Azure egress answer with a duplicated tier, or with only the free allowance, leaves egress unpriced.
- `CLOUDCOST_OFFLINE` also accepts on and off, and a value it does not understand, blank space included, keeps the process offline with a warning.
- A `GCP_PRICING_API_KEY` shorter than eight characters is not treated as a key for redaction, so it cannot rewrite output.
- A Cloud Run memory limit written as a plain byte count is read as bytes. It was read as 1,024 times too much memory.
- FOCUS rows report the region a resource was priced in.
- The build names the Node type definitions in `tsconfig.json`. Without that entry `npm ci`, `npm run check` and `npm run build` failed once the SQLite dependency that had pulled them in was removed.
- The composite action takes an exact `version`, checks the registry for it and stops when it is absent. It requires a price source through `rates_file` or `live`, fails on partial coverage unless `allow_partial` is true and reports `coverage`.

# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/), and this project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Security

- Patch the high zod and body-parser advisories and the critical cross-spawn
  advisory in production dependencies (zod 4.6.7, body-parser 2.4.0,
  cross-spawn 7.1.2), with the moderate transitive hono, @hono/node-server,
  fast-uri, ip-address and qs fixes. Raise the zod floor to ^4.6.6 and the
  matching override floors so a regenerated lockfile cannot resolve back into
  a vulnerable range. Updated dev tooling also clears a high vite advisory.

### Changed

- Merge the weekly pricing refresh pull request automatically when it holds only
  the App's commit from the latest clean refresh, every automatically refreshed
  price was confirmed live (curated tables are kept as they are), only
  verification fields in the three `metadata.json` files changed and
  pull-request CI passed. Everything else still waits for the owner. The job
  that installs dependencies and calls providers is now read-only; a separate
  job that runs no project code opens the pull request. The App is configured
  with the new repository variable `PRICING_REFRESH_APP_CLIENT_ID` and secret
  `PRICING_REFRESH_APP_PRIVATE_KEY`. Do not create the old
  `PRICING_BOT_CLIENT_ID` and `PRICING_BOT_PRIVATE_KEY`, and delete them if
  they exist: revisions from before the split read them in the job that installs
  dependencies.

### Fixed

- Accept a GCP catalog price stamp up to 48 hours old, where the limit was 24.
  The stamps this repository has recorded are daily, at midnight Pacific time,
  and each is published some hours after its own time. Until then the newest
  stamp is more than a day old, and a run in that window failed both the refresh
  and the Health smoke test on a healthy catalog: on 2026-12-13 Cloud Storage still
  served the stamp of 2026-12-12 08:00 UTC at 12:42 UTC. A catalog that has
  stopped updating still fails within two days.
- Add a Refresh delivery health check that fails once the `bot/pricing-refresh`
  pull request has been open more than 8 days, naming it and whether its diff
  holds a price table or only metadata files. Liveness had passed for seven
  weeks while that pull request waited unmerged.
- Comment on the health issue when the failing set changes and every 7 days
  while red. Preview refresh dispatches no longer count as liveness.
- Request the Azure GPU sizes `Standard_NC4as_T4_v3` and
  `Standard_NC8as_T4_v3` under their exact names. Since October 2026 the
  refresh had asked for them under a miscased name, Azure returned no items,
  and the two prices were kept and stamped verified without being compared.
  Both values were confirmed unchanged against the live API. The first refresh
  after this fix changes their source URLs in the Azure metadata, so its pull
  request waits for a manual merge.
- Ask Azure again, at most twice and after a pause, for a VM size whose price
  request failed, so a single throttled request no longer leaves the price
  unconfirmed. A size Azure answers with no items is not asked again. A price is
  confirmed only when Azure's items are filed under exactly the requested size
  and give one Linux price; an answer for another size at the same price no
  longer confirms it. Each item must also be for `eastus`, the
  `Virtual Machines` service and `Consumption` pricing, in `USD` per
  `1 Hour`, with a numeric price, so a price for another region, currency or
  unit cannot confirm the bundled one by matching its number.
- Fail the GCP refresh when a generated table holds an entry the generator does
  not check: a region the refresh does not request, or a name outside the
  generator mapping for that table. Such an entry used to be copied forward
  unchecked under each new verification date.
- Fail the AWS refresh when the EC2 CSV has no Tenancy, TermType,
  CapacityStatus, Product Family, Unit or Currency column, or the RDS CSV has no
  Database Engine, Deployment Option, TermType, Unit or Currency column. A
  missing column used to widen the price selection without any warning. A row
  now counts only when its unit is `Hrs`, its currency is `USD` and its price
  is a plain decimal number. The price used to be read by its leading digits, so
  a field such as `0.0116 per GB` read as 0.0116.
- The EC2 capacity-status filter had never applied, because the refresh looked
  for a `Capacity Status` column and AWS names it `CapacityStatus`. Both
  spellings are now read. The first refresh with the filter applied
  (2026-12-13) returned the same 107 EC2 prices, none changed; earlier
  refreshes were not re-run.

## [1.2.3] - 2026-10-08

### Fixed

- GCP pricing is generated directly from Google's authenticated Cloud Billing
  Catalog under this repository's control. Pinned Apache-2.0 mappings preserve
  the existing whole-instance, GPU, local SSD and storage calculations.
- Every catalog page and existing bundled price must validate before GCP files
  or timestamps advance. Source effective time, retrieval, generation and
  verification are distinct; the 21-day freshness gate remains unchanged.
- Daily GCP health uses the same authenticated generator and compares CPU/GPU
  and storage prices with the shipped bundle. Credentials remain confined to
  refresh and smoke steps; package users need no key.

### Verified

- October 8 authenticated preview fetched 33,428 Compute Engine SKUs across
  34 pages and 1,229 Cloud Storage SKUs across 2 pages. All 3,251 supported
  bundled prices matched current Google data; the generated snapshot is fresh.
- Regression coverage exercises truncated pagination, duplicate mappings,
  currency/units, incomplete GPU instances and unchanged metadata on failure.

## [1.2.2] - 2026-10-07

### Security

- Patch the MCP SDK OAuth issuer advisory and transitive proxy-addr,
  fast-uri and ip-address advisories using compatible dependency updates.
  Also patch development-only brace-expansion and source-map-js advisories.
  Both production and full dependency audits pass at release verification.

### Fixed

- Select refresh liveness from the current workflow's paginated REST history
  by branch and creation time, with diagnostics. A hosted health query had
  selected an 85-day-old failure despite newer successful refreshes.
- Restore completed provider verification through the established refresh
  pipeline while preserving the 21-day freshness gate. Record source vintage,
  response SHA-256, retrieval time and completed verification separately.
- Refuse to certify interrupted AWS streams, invalid or expired GCP snapshots,
  insufficient source coverage and failed generated fallback validation.
- Recover a scheduled refresh that never acquired a hosted runner with at most
  one narrowly scoped retry. Retain acquisition diagnostics, preserve branch
  protections, and keep Actions write isolated from provider retrieval.
- Scope refresh liveness to the branch being checked so another branch's preview
  cannot certify main. Add preview and recovery probes that do not update pricing PRs
  or issues. The GitHub cost-estimate Action now installs this release.

- **Live AWS EC2 pricing selected order-dependent duplicate rows.** The bulk
  catalog contains several Shared/Used/Linux rows for some instance types,
  including licensed variants. The loader overwrote one cache key for every
  match, so the last row won: `t3.micro`, `m6i.large`, and `t3.medium` were
  overstated by 2.6x to 7.5x. It now keeps the lowest qualifying on-demand row,
  applies identical filters to the final unterminated CSV line, and has a
  duplicate-row regression test. See [the incident review](./docs/incidents/2026-08-pricing-drift.md).

- **Azure Linux VM selection could fall through to a Windows price.** Azure's
  current `skuName` uses `Standard_D2s_v5`, while the selector expected a
  space-separated shape. When exact matching failed, sorted fallback order
  selected the [historic rate removed]/hr Windows row instead of the [historic rate removed]/hr Linux row. SKU
  comparison is now punctuation-insensitive, prefers canonical `armSkuName`,
  and preserves the requested OS.

- **Pricing drift coverage existed but never ran in Health.** The daily workflow
  now runs the full golden-range suite, catalog misses fail instead of reporting
  a green skip, and the reviewed `p4d.24xlarge` range reflects the live
  [historic rate removed]/hr rate observed on 2026-08-30.

- **GCP pricing had not refreshed since 2026-04-15.** `scripts/refresh-pricing.ts`
  read `gstatic.com/cloud-site-ux/pricing/data/gcp-compute.json`, an undocumented
  Google asset that has returned 404 since before the first scheduled run on
  2026-04-20. All 16 scheduled refreshes failed; the GCP fetcher never once
  succeeded. Bundled GCP data is now rebuilt weekly from the
  [gcosts](https://github.com/Cyclenerd/google-cloud-pricing-cost-calculator)
  snapshot of the Cloud Billing Catalog (Apache-2.0), which also extends
  coverage from 17 regions to 37.

- **GCP compute prices were reconstructed, and the reconstruction was wrong for
  newer families.** The old refresh derived every instance price as
  `vcpus * coreRate + memGb * memRate`. That collapsed c3 and c4 to identical
  prices in all 102 region/shape pairs, which they are not. The new source ships
  assembled per-instance rates, so the derivation is gone. 944 of 1,197 existing
  values are unchanged; the 253 that moved are corrections in the c2d, c3, c4 and
  n4 families. `c2d-standard-4` and `c2d-standard-8` shipped in the data file but
  were absent from the refresh allow-list, so nothing had ever refreshed them.

- **Cloud Storage regional prices were multiplier-derived, not real.**
  `asia-southeast1` was recorded as pricier than `us-central1`; both are in the
  same [historic rate removed] Standard tier. Two tests asserted the incorrect ordering and now
  assert against a region that genuinely differs.

- **The live GCP path could not work, and would have been harmful if it had.**
  `CloudBillingClient` queried `cloudbilling.googleapis.com`, which answers
  unregistered callers with `403 PERMISSION_DENIED`, so every uncached GCP lookup
  paid a guaranteed-failing round trip before serving bundled data. Worse, its
  compute path returned the per-vCPU "Instance Core" SKU as the whole-instance
  price: an `e2-standard-2` would have priced at roughly [historic rate removed]/hr against a true
  [historic rate removed]/hr, and live was preferred over bundled. The 403 was the only thing
  preventing a silent ~3x under-estimate on every machine type. The client is
  removed and `GcpProvider` is bundled-only.

- **The GCP smoke test was built to skip on the only failure it could see.**
  `fetchComputeSkus` returns `null` on any error, and the test read `null` as an
  "upstream catalog miss" and called `ctx.skip()`. A hard 403 was reported as a
  green skip, which is why the daily health check scored "live provider APIs: ok"
  throughout the outage. It now probes the source the refresh actually depends
  on, imported rather than retyped, and a non-2xx fails.

- **The health check asked whether the refresh ran, not whether it worked.**
  `health.yml` requested the last run's `conclusion` and used only `createdAt`,
  so sixteen consecutive failures scored a healthy `LOOP=0`. It now evaluates the
  conclusion, and an unparseable timestamp reports as unknown instead of being
  mislabelled as "has not run recently".

- **AWS and Azure could have rotted the same way, silently.** Their fetch helpers
  return empty maps on failure, every SKU falls through to "no live data", and
  the metadata was stamped with today's date regardless - no failed run, no issue.
  Both now refuse to stamp when live coverage falls below 80% of known SKUs. GCP
  was only ever loud because its fetcher happened to return before the stamp.

- **The weekly refresh PR deadlocked every Monday.** `create-pull-request` was
  passed no `token:`, so it force-pushed as `github-actions[bot]`; under this
  repo's `first_time_contributors` approval policy those runs park at
  `action_required` with zero jobs allocated. PR #38 sat that way for six days.
  The workflow now mints a scoped GitHub App token when one is configured, and
  falls back to the previous behaviour when it is not.

### Changed

- **`metadata.json` carries two dates and a policy.** `last_updated` is the
  vintage of the numbers, `last_verified` is when the refresh loop last completed,
  and `refresh_policy` is `automated` or `curated`. One date was doing the work of
  two: for GCP it was real vintage, for AWS/Azure an unconditional heartbeat, and
  one 21-day threshold was applied to both. `curated_datasets` now names the
  tables no automation refreshes (GCP Cloud SQL, AWS EBS, Azure disk/database),
  which the automated stamp used to silently re-certify as fresh.
  `pricing_metadata` reports the older of the two dates, never the flattering one.

- **`refresh_policy` is finally written.** `check-freshness.ts` has read the field
  since it was created but nothing set it, so every row printed
  `refresh=unspecified` and the gate could not tell a dead loop from overdue
  curation.

- **CI.** `fail-fast: false` on the test matrix (a formatting nit in one file
  cancelled the Node 20 leg and destroyed its signal); Node 24.15.0 added to the
  matrix, since that is the version that actually ships; `npm run format:check`
  instead of a direct prettier call, so CI and the documented local gate cannot
  drift; `build-artifact` restricted to `main`, where it is not duplicating a
  build the matrix already ran three times.

- **`cost-estimate-example.yml` moved to `examples/`.** Its first line said it was
  a file to copy; GitHub registered and ran it on every pull request anyway. The
  composite action's self-install pin moved from 1.0.1 to 1.2.1.

- **README.** Corrected the claims that GCP pricing is fetched live from the Cloud
  Billing Catalog API using "unauthenticated public endpoints", and that bundled
  data is refreshed weekly - true for AWS and Azure, false for GCP for 128 days.

## [1.2.1] - 2026-08-07

### Fixed

- **The `cloudcost` CLI could not start.** `dist/cli.js` shipped with two
  `#!/usr/bin/env node` lines — one from `src/cli.ts` and one from the
  `banner.js` that `tsup.config.ts` injects into every bundle. Node strips only
  a line-1 shebang, so the second parsed as code and the binary died with
  `SyntaxError: Invalid or unexpected token`. The shebang is now declared in
  exactly one place (the tsup banner). This affected every published release up
  to and including 1.2.0, so 1.2.0's `--currency` flag was unreachable in
  practice. The MCP server entrypoint (`cloudcost-mcp`) was never affected —
  `src/index.ts` carried no shebang of its own.

### Tests

- `test/unit/cli/shebang.test.ts` guards the artifact users actually run: no
  source entrypoint may declare a shebang, each built bin must contain exactly
  one on line 1, and `dist/cli.js` must start under Node. The existing CLI
  suites all execute `src/cli.ts` through the TypeScript loader, which is why a
  build-output defect went unnoticed across six releases.

## [1.2.0] - 2026-08-07

> Released as 1.2.0, not 1.1.0. The `v1.1.0` tag was already taken by an earlier
> 2026-04-16 release that was superseded by the `v1.0.1` hotfix and never
> published to npm; npm therefore goes `1.0.1` → `1.2.0`.

### Added

- **`check_cost_budget` MCP tool**: agent-ready cost guardrail that returns `allow` / `warn` / `block` with `blocking_resources` populated. Designed to be called by an AI agent between generating IaC and writing it to disk, so a model can't silently commit a runaway configuration. Promotes the budget primitives that previously only lived inside `detect_anomalies`. See [docs/guardrails.md](./docs/guardrails.md) for integration patterns.
- New env vars: `CLOUDCOST_GUARDRAIL_MAX_MONTHLY`, `CLOUDCOST_GUARDRAIL_MAX_PER_RESOURCE`, `CLOUDCOST_GUARDRAIL_WARN_RATIO`. Thresholds cascade: per-call params → `guardrail` env → `budget` env.
- New `GuardrailConfig` type on `CloudCostConfig`.

### Security

- Defense-in-depth on outbound HTTP: the AWS pricing fetchers (`bulk-loader`, `reserved-client`) now validate region and service against a strict allowlist, pin fetches to `pricing.us-east-1.amazonaws.com`, enforce HTTPS, and cap response bodies at 512 MiB. Extends the v1.0.1 MCP-surface hardening down into the network layer. Closes URL-injection via attacker-controlled region/service strings and caps OOM risk from a misbehaving upstream.

### Changed

- MCP tools migrated from the deprecated `server.tool()` to `server.registerTool()`. Every tool now advertises `annotations.readOnlyHint: true`, and handler failures return a JSON `{error}` text payload with `isError: true` instead of a protocol-level failure. `check_cost_budget`'s structured error results (`provider_unresolved`, `non_finite_total`) also set `isError`. Result payloads remain JSON text in `content[0].text` — no client-facing format change.
- Graceful shutdown: SIGINT/SIGTERM now close the MCP server connection and the SQLite pricing cache before exit; `unhandledRejection` logs, closes, and exits instead of hard-exiting.
- Per-resource `monthly_cost` / `yearly_cost` on every `CostEstimate` are now consistently rounded to cents via the new shared estimate factory (previously only data-transfer estimates were rounded; totals were already rounded).
- Data-transfer (egress) estimates now read regional multipliers from the shared `data/region-price-multipliers.json` instead of drifted per-provider in-file tables; estimates in non-baseline regions shift slightly.
- Azure and GCP pricing normalizers validate/canonicalize upstream effective dates the same way AWS does (invalid dates fall back to "now"; valid ones normalize to ISO `.000Z` form).
- Coverage thresholds in `vitest.config.ts` set to 75 / 71 / 80 / 75 (statements / branches / functions / lines) and now enforced in CI: the test job runs `npm run test:coverage`, so a regression below the floor fails the build. 71 is the measured branch-coverage floor at gate-enable time; the other thresholds were already met.
- Lint upgraded to typescript-eslint `recommendedTypeChecked` for `src/` with `@typescript-eslint/no-explicit-any` promoted to error; the publish workflow now runs `npm run lint` before publishing and attaches a CycloneDX SBOM (`sbom.cdx.json`) to each GitHub release.
- README: corrected the Limitations bullet that implied AWS Savings Plans were supported via `optimize_cost`. Savings Plans are not yet supported and are tracked in [docs/roadmap.md](./docs/roadmap.md).

### Tests

- `src/reporting/csv-escape.ts` extracted out of `csv-report` and `focus-report`; dedicated `csv-escape.test.ts` covers the formula-injection defense surface.
- `test/helpers/factories.ts` + `setup.ts` centralise test fixture construction; `test/integration/full-stack.test.ts` replaces the older end-to-end test with wider tool coverage.
- New unit tests: `api-gateway`, `messaging`, `ml-ai`, `search`, `waf`, `csv-parser`, `resource-extractor`, `markdown-report`, `check-cost-budget`.
- New `register-tools` suite locks the MCP surface: all 12 tools register, names match VERSIONING.md's locked table, every tool carries `readOnlyHint`, and the error envelope (`isError` + JSON `{error}`) is exercised end-to-end over an in-memory transport.

## [1.0.1] - 2026-04-18

### Security

Hardened the MCP tool surface against the attack classes catalogued in the OWASP MCP Top 10 (2025) and recent SDK advisories. No breaking API changes.

- **Path traversal in module resolution (HIGH)**: A `module { source = "../../../etc" }` declaration in user-supplied HCL previously resolved without any containment check, turning any file-accepting tool into an arbitrary `*.tf` read primitive. All resolved paths are now confined to `process.cwd()` by default (configurable), symlinks are rejected, and `modules.json` entries are re-validated against the boundary. Added `src/parsers/path-safety.ts`.
- **MCP SDK floor (MED)**: Bumped `@modelcontextprotocol/sdk` minimum from `^1.12.1` to `^1.25.2` so fresh installs cannot resolve a version affected by CVE-2025-66414 (DNS rebinding, `< 1.24.0`) or CVE-2026-0621 (UriTemplate ReDoS, `< 1.25.2`).
- **Prototype pollution in `plan_json` / `state_json` (MED)**: Raw `JSON.parse` on user input followed by deep-merge was vulnerable to `__proto__` / `constructor` / `prototype` payloads. Added `safeJsonParse` with a reviver that strips these keys, applied to the Terraform plan and state parsers and to the HCL-JSON merge in `module-resolver`.
- **Output-channel prompt injection ("Poison Everywhere", MED)**: User-supplied filenames, module names, and error strings were echoed verbatim into error responses and warnings. Added `sanitizeForMessage` which strips ASCII control characters, zero-width / bidi-override characters, and caps length; applied at every point where tool results flow back to the MCP client.
- **Input-size DoS (LOW-MED)**: Tool inputs had no size limits. Added Zod `.max()` on every accepting schema — 5 MiB per file, 20 MiB per plan/state payload, 1 KiB per path, max 2000 files per request.

### Tests

- Added `test/unit/security/mcp-hardening.test.ts` with 19 regression tests covering sanitisation, prototype-pollution guards, path-boundary enforcement, symlink rejection, and every new Zod size limit.

## [1.0.0] - 2026-04-15

First stable release. No breaking API changes from 0.5 — this version ratifies the existing surface as SemVer-locked. See [`VERSIONING.md`](./VERSIONING.md#migration-notes) for details.

### Added

- **`VERSIONING.md`**: Formal stability contract defining the SemVer-locked public surface (12 MCP tools, CLI binaries, package entry points), the change-classification policy, and the 0.x → 1.0 migration notes. (At release this lived in two files, `STABILITY.md` and `MIGRATION.md`; they were later consolidated.)
- **Smoke integration tests**: Live-API smoke coverage for AWS Bulk Pricing, Azure Retail Prices, and GCP Cloud Billing Catalog, gated behind `RUN_INTEGRATION=1`. New `integration-smoke` CI job runs on manual dispatch and weekly schedule (Mondays 12:00 UTC).
- **Publish workflow gates**: `npm audit --audit-level=high` and `npm test` now run before `npm publish`, preventing broken or vulnerable releases.

### Security

- Resolved transitive advisories via npm `overrides`:
  - `hono` → `^4.12.12` (GHSA-26pp-8wgv-hjvm, GHSA-r5rp-j6wh-rvv4, GHSA-xf4j-xp2r-rqqx, GHSA-wmmm-f939-6g9c, GHSA-xpcf-pg52-r92g)
  - `@hono/node-server` → `^1.19.13` (GHSA-92pp-h63x-v22m)
  - `path-to-regexp` → `^8.4.0` (GHSA-j3q9-mxjg-w52f, GHSA-27v5-c462-wpq7)
  - `vite` → `^7.3.2` (GHSA-4w7w-66w2-5vf9, GHSA-v2wj-q39q-566r)
- `npm audit --audit-level=high` now reports zero vulnerabilities.

### Packaging

- `VERSIONING.md` and `CHANGELOG.md` are now included in the published npm tarball. (Originally shipped as `STABILITY.md` + `MIGRATION.md`, now merged.)

## [0.4.0] - 2026-03-28

### Added

- **Multi-IaC support**: CloudFormation (JSON/YAML), Pulumi (stack export), and Bicep/ARM template parsing via unified `IaCParser` interface with auto-format detection
- **`analyze_plan` tool**: Parse `terraform plan -json` output for precise before/after cost-of-change analysis
- **`compare_actual` tool**: Parse `.tfstate` files to compare actual infrastructure costs against estimates
- **`price_trends` tool**: Historical pricing with SQLite-backed price snapshots, change tracking, and trend queries
- **`detect_anomalies` tool**: Cost anomaly detection with budget checks, price change alerts, concentration risk, and right-sizing hints
- **API Gateway pricing**: AWS REST/HTTP/WebSocket, Azure API Management, GCP API Gateway
- **WAF pricing**: AWS WAFv2, Azure WAF Policy
- **OpenSearch pricing**: AWS OpenSearch Domain with per-instance-type tables
- **Messaging pricing**: AWS SNS/MQ Broker, Azure Service Bus/Event Hubs, GCP Pub/Sub
- **ML/AI pricing**: AWS SageMaker endpoints (40+ instance types), GCP Vertex AI (confidence: low)
- **Expanded Redis**: Full Azure Redis Cache and GCP Redis Instance support
- **ESLint + Prettier**: Flat config ESLint with TypeScript rules, Prettier formatting enforced
- **Coverage thresholds**: 70%+ statement/branch/function/line coverage enforced via vitest
- **Performance benchmarks**: Parsing, pricing cache, and calculator benchmarks via `vitest bench`
- **CI hardening**: Security audit job, Prettier format check, concurrency groups, job timeouts
- **SECURITY.md**: Vulnerability reporting policy and security design documentation
- **`docs/architecture.md`**: Layered architecture documentation with extension guides (originally at repo root, moved to `docs/` in a later cleanup).

### Changed

- Refactored `bulk-loader.ts` (929 -> 708 lines) into focused modules: csv-parser, fallback-data
- Refactored `resource-extractor.ts` (778 -> 299 lines) into per-provider extractors
- Refactored `retail-client.ts` (614 -> 499 lines) with extracted fallback-data
- Replaced ~40 `any` types in pricing modules with proper TypeScript interfaces
- Updated CI pipeline with security audit job and format checking

### Fixed

- picomatch HIGH severity vulnerability (ReDoS + method injection)
- Unused imports and variables across codebase (ESLint cleanup)

### Security

- Resolved picomatch 4.0.0-4.0.3 vulnerability via npm audit fix
- Added `npm audit --audit-level=high` to CI pipeline

## [0.3.0] - 2026-03-14

### Added

- `what_if` MCP tool for hypothetical pricing scenarios (change instance types, regions, commitment levels; see cost delta without modifying Terraform)
- Multi-currency support on `estimate_cost`, `compare_providers`, `what_if`: USD, EUR, GBP, JPY, CAD, AUD, INR, BRL
- Spot/preemptible instance pricing model via `CLOUDCOST_PRICING_MODEL` or per-scenario in `what_if`
- Cost projections over 3/6/12/36-month horizons with reserved instance comparisons (`src/calculator/projection.ts`)
- Tag-based cost attribution and `group_by` report option for grouping by team, environment, or any resource tag
- Budget alerts via `CLOUDCOST_BUDGET_MONTHLY`, `CLOUDCOST_BUDGET_PER_RESOURCE`, `CLOUDCOST_BUDGET_WARN_PCT`
- Terraform module expansion: referenced modules (`source = "..."`) resolved during parsing; controlled by `CLOUDCOST_RESOLVE_MODULES`
- Resource dependency graph via `include_dependencies` option on `analyze_terraform`
- OpenTofu `.tofu` file support alongside `.tf` files
- Data transfer cost integration (inter-region and internet egress) via `CLOUDCOST_INCLUDE_DATA_TRANSFER`
- FOCUS-compliant export format. Pass `format: "focus"` to `compare_providers`
- Live GCP Cloud Billing Catalog API client with automatic fallback to bundled data
- Container Registries, Secrets Management, and DNS resource types across all three providers
- GitHub Actions composite action for posting cost estimates as PR comments
- `currency` input on the GitHub Actions composite action

### Changed

- GCP pricing now attempts the live Cloud Billing Catalog API first and falls back to bundled data; `pricing_source` reflects `"live"` or `"bundled"` accordingly
- `compare_providers` `format` parameter now accepts `focus` in addition to `markdown`, `json`, and `csv`
- `analyze_terraform` `include_dependencies` option now returns a full dependency adjacency list alongside the resource inventory

### Fixed

- Variable references that were not resolved when a `terraform.tfvars` file contained complex expressions are now handled with a safe fallback rather than surfacing a parse error
- Concurrent pricing fetches for the same AWS region no longer trigger duplicate CSV downloads; a single in-flight request is now shared across callers

## [0.1.0] - 2026-03-09

### Added

- Six MCP tools exposed over stdio: `analyze_terraform`, `estimate_cost`, `compare_providers`, `get_equivalents`, `get_pricing`, and `optimize_cost`
- Multi-cloud cost analysis across AWS, Azure, and GCP from a single Terraform codebase
- HCL/Terraform parsing via `@cdktf/hcl2json` with full variable resolution, including `terraform.tfvars` support
- Real-time pricing from public APIs with no API keys or cloud credentials required (AWS Bulk Pricing CSV/JSON, Azure Retail Prices REST API)
- Streaming ingestion of the AWS EC2 bulk pricing CSV (~267 MB) line-by-line to avoid loading the full file into memory; all on-demand prices for a region are extracted in one pass
- Bundled GCP pricing data covering Compute Engine, Cloud SQL, Cloud Storage, Persistent Disk, and infrastructure services across all major regions
- Graceful fallback to built-in pricing tables with size-interpolation when live sources are unavailable; every price includes a `pricing_source` field (`live`, `fallback`, or `bundled`) for transparency
- SQLite-backed pricing cache (`better-sqlite3`) at `~/.cloudcost/cache.db` with a configurable TTL (default 24 hours), shared across all tools per server lifetime
- Cross-provider resource and instance type mapping covering 70+ AWS instance types (including Graviton/ARM families), 40+ Azure VM sizes, and 20+ GCP machine types with full bidirectional lookup
- Support for five resource categories: compute, database, storage, networking, and Kubernetes, across all three providers
- Reserved instance and savings plan pricing analysis within the `optimize_cost` tool alongside right-sizing and cross-provider switching recommendations
- Cost reports in Markdown, JSON, and CSV formats with per-resource monthly and yearly breakdowns and confidence scores
- Three-layer configuration system: built-in defaults → `~/.cloudcost/config.json` → `CLOUDCOST_*` environment variables
- ESM-only package targeting Node.js 20+, built with `tsup` and tested with `vitest`
