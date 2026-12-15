> Historical 1.x documentation. Pricing, caching, automation and release instructions below are obsolete. See [migration](PRICING_MIGRATION.md) and [pricing policy](PRICING_POLICY.md) before use.

# Pricing health operations

The daily Health workflow runs at 12:07 UTC. The weekly Refresh Pricing workflow
runs Monday at 12:17 UTC. Both schedules remain subject to GitHub runner and
schedule availability. Inspect the tracking health issue and recent runs;
a successful CI build alone does not establish current pricing or audit health.

During deployment, [Health run 37588000478](https://github.com/JadenRazo/CloudCostMCP/actions/runs/37588000478)
passed freshness, API, drift and audit, but its hosted `gh run list --limit 1`
selected July 13 run 29258028417, ignoring newer successful main refreshes.
The same CLI query with the maintainer token did not reproduce that selection;
the underlying CLI/API response difference is not established. Health now
resolves the active workflow's ID, requests its explicit branch's paginated
[REST history](https://docs.github.com/en/rest/actions/workflow-runs#list-workflow-runs-for-a-workflow),
validates timestamps and selects by creation time. It records the workflow,
branch, run count and selected commit. It never selects only successful runs
or orders by rerun time, and unknown API/selection failures remain unhealthy.

## When Health is red

Health keeps one open issue labelled `health`. It still rewrites that issue's
body in place on every run, so the body always states the latest result. An
edit to an issue body notifies nobody, so Health also comments on the issue
when the set of failing checks changes, and every 7 days while it stays red.
The comment lists each failing check with its next action and links the run
log, and it notifies the assignee. A hidden marker at the end of the body
records the failing set, the date it started failing and the last reminder.
An issue opened before the marker existed gets one comment on the next run,
and its failing-since date starts from that run. When every check passes,
Health comments, closes the issue, and opens a new one on the next failure.

The Refresh delivery row fails when the `bot/pricing-refresh` pull request has
been open more than 8 full days, or when its state cannot be read. The weekly
refresh updates that same pull request, so its age counts from when it was
first opened. The row's log names the pull request, its age and what changed.
It goes by file names only: it does not read the files and does not say
whether any provider was verified. "only metadata files changed, no price
table in the diff" means every file in the diff is named
`data/*-pricing/metadata.json`. A diff with any other file is reported as
"price tables changed, review the numbers". That means a change outside the
metadata files that needs review, usually a generated table such as
`data/gcp-pricing/compute-engine.json` or `src/pricing/aws/fallback-data.ts`,
so the reviewer also compares the new numbers. A pull request that
changes only metadata files normally merges without a person
(see [How refreshed data reaches main](#how-refreshed-data-reaches-main)), so
one that is still waiting failed a condition; the latest Merge Verified
Pricing Refresh run summary says which. Merge the pull request, or close it if
it is wrong.

Refresh Pricing titles a dispatch with `preview=true` as
`Refresh Pricing (preview)`. The liveness check skips dispatches with that
title, because a preview opens no pull request and its success must not hide a
failed scheduled run. Scheduled runs and dispatches with `preview=false` still
count.

## How refreshed data reaches main

Refresh Pricing splits the work between two jobs. The `refresh` job installs
dependencies, fetches the configured provider sources, validates coverage and
source vintage, generates tables, then builds and tests against them.

Azure is asked for each VM size in two stages. On the first pass each request
may retry a throttled or failed attempt up to 3 times inside that one request,
and its 30 second timeout covers the request and its retries together. After
that pass, each size whose request failed is asked again in at most two more
rounds, each after a 30 second pause and with a single attempt per size. A size
Azure answered with no items is not asked again. All Azure requests share one 8
minute budget, counted from the moment Azure is first asked. Once it is spent no
new request starts, a round whose pause would reach the deadline is skipped, and
a size still unanswered keeps its bundled price as "no live data". Azure
therefore takes at most 8 minutes plus the one request already under way. An
item confirms a price only when it matches the request on every dimension: the
exact `armSkuName`, region `eastus`, service `Virtual Machines`, type
`Consumption`, currency `USD`, unit `1 Hour`, and a `unitPrice` that is a finite
number above zero, from a Linux item that is not Spot or Low Priority. The
matching items must give one price, compared as Azure sent it before any
rounding; otherwise the bundled price is kept as "no live data". The Azure
metadata lists its sources in the order of the price table, so a size answered
in a later round does not reorder them.

AWS prices come from the EC2 and RDS bulk CSV files for `us-east-1`. An EC2
price is the cheapest row for its instance type with product family
`Compute Instance`, tenancy `Shared`, term `OnDemand`, capacity status `Used`
and operating system `Linux`. An RDS price is the cheapest `OnDemand` row for
its instance type with engine `PostgreSQL` and deployment `Single-AZ`. In both
files a row counts only when its unit is `Hrs`, its currency is `USD` and its
price is a plain decimal number above zero, such as `0.6340000000`. A price
with anything after the number (`0.0116 per GB`), an exponent (`1e-2`) or a
sign is not read, and neither is an RDS row priced per `GB-Mo`, `IOPS-Mo`,
`ACU-hour` or `vCPU-hour`. A file without one of the columns these rules read
fails AWS, and no AWS file is written. A size with no row that passes keeps its
bundled price as "no live data".

The providers run one after another, each with its own limit: GCP 10 minutes,
AWS 3 minutes for each of its two files, and Azure 8 minutes. These limits are
deadlines on requests. A request already under way at the Azure deadline can run
to its own 30 second timeout, plus a few seconds of retry waits. The `refresh`
job's 35 minute limit covers their sum with time left for installing, building,
testing and uploading. A test reads the provider limits from the source, adds
one Azure request timeout to their sum, and fails unless the job limit is more
than five minutes longer than that total.

The `refresh` job's token can only read the repository, its checkout keeps no
credentials, and it never receives the App key or any token that can write. It
hands the generated files to the `deliver` job as an artifact. The `deliver` job
runs no project code and installs nothing: it checks out main, copies the
generated files into the four refreshed directories, and opens or updates
`bot/pricing-refresh`. Only those four directories are read from the artifact;
anything else in it is ignored. Inside them, a hidden name or anything that is
not a regular file stops the job before anything is copied, and so does an
artifact of more than 200 files or 20 MiB. The commit it pushes ends with four
lines that name the run and the attempt that delivered it, the refresh script's
exit code, how many prices the refresh kept without live confirmation, and how
many it added or changed. The files may have been generated by an earlier
attempt of the same run: a re-run of `deliver` alone uses the artifact that the
refresh job of an earlier attempt uploaded. If `deliver` fails, the run files
the refresh-failure issue, and the issue says whether the refresh or the
delivery failed. `deliver` can be re-run on its own while the artifact is kept
(3 days): it takes the artifact name from the refresh job, so a re-run finds the
files that attempt uploaded. A rates-unchanged metadata diff is valid only after
real successful retrieval and verification. Source vintage is distinct from
retrieval time and verification time. The 21-day freshness gate is unchanged.

When the repository variable `PRICING_REFRESH_APP_CLIENT_ID` and the secret
`PRICING_REFRESH_APP_PRIVATE_KEY` are set, `deliver` opens the pull request as
the pricing App, so its pull-request CI runs without an approval. The Merge
Verified Pricing Refresh workflow (`refresh-pricing-merge.yml`) then decides
what to do with it. It runs main's code when CI finishes on the refresh branch
and when a production refresh finishes on main. The controller job and `deliver`
both start with a step that stops unless the run is on exactly
`refs/heads/main`, because a workflow condition compares branch names without
regard to case. The controller reads the pull request through the API and never
checks out or runs its content. The step that merges runs main's own copy of
`scripts/refresh-merge.mjs`, which imports only Node built-ins and two sibling
scripts. No dependencies are installed in that job, so no third-party code runs
next to the App token. It merges only when every condition in
`scripts/refresh-merge.mjs` holds:

- The pricing App opened the pull request, it is the only open one from
  `bot/pricing-refresh` to main in this repository and it is not a draft. A
  pull request from that branch to any other branch is not looked at.
- The branch is one refresh commit followed only by catch-up merges of main,
  each made on top of the commit before it. A commit of any other kind leaves
  the pull request for the owner.
- Every push to the branch since the refresh commit was delivered came from the
  App that opened the pull request. GitHub's activity record for the branch
  must show an unbroken chain of the App's pushes from the current head back to
  the push that delivered the refresh commit. A push by anyone else, including
  a person's **Update branch**, stops the merge until the next refresh replaces
  the branch. GitHub's record of when the delivery push arrived must fall inside
  the run, from 5 minutes before it started to 5 minutes after it last updated.
  The date written in the commit does not count for this.
- The refresh commit names the run and the attempt that delivered it. The run
  must be the latest production refresh on main, and the attempt may be any
  attempt of that run up to its latest. A re-run of `deliver` alone that finds
  the branch already holding the same files pushes nothing, so the commit keeps
  the earlier attempt. That refresh completed successfully, which means every
  provider refreshed. Preview dispatches do not count.
- The refresh script exited 0 and kept no price without live confirmation. A
  price table passes the refresh's coverage floor when at least 80% of its
  prices come back from the live source, and the refresh keeps the old value
  for the rest. Any such price leaves the pull request for the owner. The run
  log shows each one as "no live data", and the pull request body gives the
  count.
- The refresh script itself reports zero added or changed prices. A table that
  changed in the run but did not reach the pull request therefore cannot pass
  for an unchanged one.
- Every timestamp the refresh wrote falls inside its run: no earlier than 5
  minutes before the run started and no later than 5 minutes after the refresh
  commit. The refresh commit itself is dated after the run started and no later
  than 5 minutes after the run last updated.
- No file under `src/pricing/`, `src/data/` or `data/` changed on main since
  the commit the refresh read, and neither did the generator's own inputs:
  `scripts/refresh-pricing.ts` and the mappings under `scripts/gcp/`.
  `src/data/` holds the source URLs and the vintage gate the refresh script
  imports. The verification then still describes main's tables and the rules
  that generated them. If that difference cannot be listed completely, the pull
  request waits.
- All three `data/*-pricing/metadata.json` files changed, so every provider was
  re-verified, and nothing else changed. The pull request and the comparison
  with main must agree on that count. At both commits each file must be byte
  for byte what the refresh writes: two-space JSON with a final newline. In
  them only verification fields moved: `last_verified`, `verified_at`,
  `last_updated`, `generated_at`, and each source's `retrieved_at`,
  `sha256`, `source_vintage`, `pages` and `sku_count`. `last_verified` and
  every `retrieved_at` must move forward, `last_updated` and `generated_at`
  must not move backwards, and no date may be in the future. A calendar day
  gets no allowance for clock skew. Every timestamp must be a real UTC instant
  ending in `Z`. Each `retrieved_at` must fall within the day before
  `verified_at`, and `generated_at` must not be later than it, with 5 minutes
  allowed for clock skew. Everything else, including the bundled price count,
  the source list, the refresh policy, the curated datasets and the generator
  inputs, must be identical.
- The newest pull-request CI run on that exact head commit passed, and it ran
  for this pull request: on `bot/pricing-refresh` in this repository and, when
  GitHub lists the pull requests the run belongs to, for this one against main.
  A CI run started by a dispatch does not count. GitHub sometimes leaves that
  list empty. Such a run is accepted on commit-level evidence alone: its
  repository, branch, head commit, event and workflow are checked. Every CI
  run GitHub lists for the head must name its commit, event, workflow file,
  run id and start time: a run that lacks one could be the newest, so the pull
  request waits and is not caught up either. Branch protection's required `ci` check is the final check.
- The branch is current with main. When it is behind, the controller updates
  the branch and decides again when CI finishes on the new head. It does this
  at most twice; after that the pull request waits for the next refresh to
  rebuild it.

Immediately before it acts, the controller decides a second time from scratch,
and acts only if the answer is the same: the same action on the same pull
request, head, main commit, author, refresh run and attempt. It reads with the
workflow's read-only token and uses the App token for the single merge or update
request only. Just before that request it reads the pull request and main once
more and stops if either changed. Its last read, immediately before the write,
is the latest production refresh run: it stops unless that is still the
evaluated run and attempt, completed and successful. The instant left between
that read and the write is covered by the pinned head: a refresh that delivers
in it moves the head, and GitHub then rejects the merge. The merge is a squash
merge through the normal protected merge, pinned to the head commit that was
evaluated, so a later push to the branch makes GitHub reject it. Branch
protection is unchanged and still applies, including the required `ci` check and
the rule that the branch is up to date.

A price change, a partial refresh or any failed condition leaves the pull
request for the owner to review. Review its provider receipts and generated
diff before merging. The Refresh delivery check in Health names a pull request
that has waited more than 8 days.

Each controller run writes its decision and every reason to the run summary, and
keeps them for 14 days in the `refresh-merge-<run id>` artifact. When the
second decision before acting differs from the first, its reasons follow the
`Not applied` line in the summary, and `refresh-merge.json` in the artifact
keeps that decision whole as `secondDecision`. A run that
cannot read what it needs from GitHub records that as its reason, does nothing
and fails. To see what it would decide without acting, run Merge Verified
Pricing Refresh from main with `workflow_dispatch` and leave `apply` off, which
is the default. With `apply` on, a manual run acts as an automatic one would.

To turn automatic merging off, delete the `PRICING_REFRESH_APP_CLIENT_ID`
variable. The refresh then opens its pull request with GITHUB_TOKEN as described
below, and the controller leaves that pull request alone.

### One-time App setup

1. Create a GitHub App owned by this account, with the webhook turned off.
2. Give it only the repository permissions Contents (read and write) and
   Pull requests (read and write). GitHub adds Metadata (read) itself.
3. Allow it to be installed only on this account, then install it on this
   repository only.
4. Store its client ID as the repository variable
   `PRICING_REFRESH_APP_CLIENT_ID` and a private key as the repository secret
   `PRICING_REFRESH_APP_PRIVATE_KEY`.

These names are new with the job split, on purpose. Revisions of Refresh
Pricing from before the split read `PRICING_BOT_CLIENT_ID` and
`PRICING_BOT_PRIVATE_KEY` in the same job that runs `npm ci`, and re-running
an old run uses that revision's workflow file. Never create those two names, and
delete them if they exist, so an old revision finds nothing to mint a token
with. As an optional stronger step, the key can be kept in an environment that
only the default branch may use, provided the `deliver` job and the
controller's `merge` job are given that environment. The workflows do not
declare an environment today, so this also needs a change to both workflow
files.

A pull request opened before the App was set up keeps its original author, so
the controller leaves it for review. Merge or close it once; later refreshes
open their pull request as the App.

### Without the App

This is the fallback when `PRICING_REFRESH_APP_CLIENT_ID` is not set. The pull
request is opened with GITHUB_TOKEN, and GitHub can quarantine its PR-event CI
run as `action_required`. An owner must inspect the PR Checks tab and use
**Approve and run**, then wait for the required `ci` check and review before
merging. The independently dispatched CI checks the exact branch commit but
does not release that approval gate. Production PR #52 demonstrated this:
[refresh](https://github.com/JadenRazo/CloudCostMCP/actions/runs/37579173013),
[dispatch CI](https://github.com/JadenRazo/CloudCostMCP/actions/runs/37579299923),
[approved PR-event CI](https://github.com/JadenRazo/CloudCostMCP/actions/runs/37579286447).

### GCP generation and receipts

GCP pricing generation is owned by this repository. The refresh and daily GCP
smoke steps use the repository's `GCP_PRICING_API_KEY`, restricted to Cloud
Billing API in project `cloudcost-pricing`. Consumer packages need no key. The
generator retrieves every Compute Engine and Cloud Storage catalog page, then
applies pinned Apache-2.0 mappings and machine definitions. There is no external
snapshot build dependency and no Go/Perl/apt dependency. Google API failure,
missing components, changed currency/units, ambiguous mappings and incomplete
pagination leave GCP metadata unchanged and fail the run. Every entry already in
a generated GCP table must be one the generator checks: a region the refresh
requests and a name in the mapping for that table. Any other entry is reported
as `<region>/<name> (not in the generator mapping)`, and GCP fails with nothing
written. Such an entry would otherwise be copied forward unchecked under each
new verification date.

A catalog price counts as current when its effective time is no more than 48
hours old and not in the future. The stamps recorded so far are daily, at
midnight Pacific time (08:00 UTC in winter, 07:00 in summer), and each is
published some hours after its own time, service by service: on 2026-12-13
Compute Engine's new stamp appeared between 12:12 and 12:28 UTC and Cloud
Storage still served the previous day's at 12:42. In those hours a healthy
catalog is more than a day behind. A catalog that has stopped updating fails the refresh and the daily
smoke step within two days.

Inspect `sources` for provider effective time, completed retrieval, page/SKU
counts and hashes. `generated_at` records successful snapshot generation;
`verified_at` records consumer validation. `generator_inputs` identifies the
pinned inputs. The 21-day gate still applies. Curated EBS, Azure disk/database
and GCP Cloud SQL tables remain outside automated certification and are
reported separately. See [generator maintenance](../scripts/gcp/README.md).

## Recover a failed refresh

The completion listener diagnoses GitHub jobs and check annotations. It retries
once only when a scheduled default-branch run failed to acquire a hosted runner
before any steps executed. It reruns the failed refresh job and the jobs that
depend on it: delivery, the failure issue and the CI dispatch. Provider errors,
partial execution, forks, successful handoffs and attempts beyond the first are
not automatically replayed. The diagnostic artifact
is written before any rerun request. The listener uses only Actions write,
Checks read and Contents read, with no provider or PR credentials.

To exercise the deployed recovery path without PR or issue writes:

1. Dispatch Refresh Pricing on main with `preview=true` and
   `exercise-recovery=true`. Its first attempt intentionally fails before
   checkout or mutation. The automatic listener rejects this manual event.
2. Without advancing main, dispatch Recover Pricing Refresh on main with that
   `run-id` and `retry=true`. The controller verifies the exact commit, the
   named probe annotation and that every later step of the `refresh` job was
   skipped, except `Retain refresh evidence` and `Fail job if refresh failed`,
   which may run after the probe. Those are the only steps it inspects. It also
   reads the conclusion of the fallback dispatch job; in a preview the delivery
   and issue jobs are skipped by their own conditions.
3. Inspect its diagnostic artifact, the second refresh attempt and the
   downstream CI run. The second attempt performs full provider retrieval,
   validation, build and tests. It cannot receive another automatic retry.

The deployed controller was exercised on October 7:
[manual controller](https://github.com/JadenRazo/CloudCostMCP/actions/runs/37582728979)
submitted the single retry,
[refresh attempt 2](https://github.com/JadenRazo/CloudCostMCP/actions/runs/37581414606/attempts/2)
passed, and its
[downstream CI](https://github.com/JadenRazo/CloudCostMCP/actions/runs/37582987593)
passed on the same `ecdc9dcf760880388155d1e0e050de1e28034456` revision.
The [automatic listener](https://github.com/JadenRazo/CloudCostMCP/actions/runs/37581434067)
correctly rejected the first manual failure without retrying it.

Do not use the probe for a production scheduled run. Preview refreshes source
files only on the runner, retains evidence for 14 days and creates no pricing
PR. Test results do not guarantee future provider or GitHub availability.

## Dependency advisories

The Production advisories row fails on any high or critical advisory reported
by `npm audit --audit-level=high --omit=dev`. Dependabot security updates are
grouped into one pull request by `.github/dependabot.yml`, and version updates
stay off. An owner still reviews and merges that pull request.

Dependabot cannot resolve every advisory, for example one held back by the
`overrides` block in `package.json`. Fix those by hand:

1. Under the Node version that Health and the release workflows pin (24.15.0),
   run `npm audit fix --package-lock-only --ignore-scripts`.
2. Raise the affected floor in `package.json`, in `dependencies` or
   `overrides`, so a later lockfile regeneration cannot resolve back into
   the vulnerable range.
3. Confirm `npm audit --audit-level=high --omit=dev` exits 0, then open a
   pull request.

## Release and verify

Ship through a reviewed version PR, protected main merge and a GitHub release.
The existing publish workflow blocks on a clean install, production audit,
lint, tests, build and freshness; it publishes with provenance and attaches a
CycloneDX SBOM. Keep the package, lockfile and cost-estimate Action pin aligned.
Before release, test the packed artifact in a clean consumer install. After
publication, install that exact registry version into another clean consumer,
audit its production tree and exercise CLI estimates and MCP stdio calls.
Verify the registry gitHead matches the released commit and all default-branch
Health gates pass. Never blindly rerun npm publish after a partial workflow
failure: first check whether the version already exists.
