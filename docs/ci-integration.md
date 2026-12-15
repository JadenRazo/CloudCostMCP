# CI integration

CloudCostMCP ships a GitHub Actions composite action that runs a cost comparison on the Terraform changed in a pull request. This page describes the 2.x action. Read [migration](PRICING_MIGRATION.md) and [pricing policy](PRICING_POLICY.md) first.

The action installs one exact published version of the package, named by its `version` input. The default is 2.0.0, which is not published yet. Before installing, the action asks the npm registry for that exact version and stops with "is not published on the npm registry" when it is absent. It never installs a range, a tag or a different release, because 1.x and 2.x price differently. Until 2.0.0 is released the default fails on purpose.

## Minimal workflow

```yaml
name: Terraform Cost Estimate

on:
  pull_request:
    types: [opened, synchronize]

permissions:
  contents: read

jobs:
  cost-estimate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          fetch-depth: 0

      # Write your authorized rates to this path in an earlier step.
      # Pin the action to a commit you have reviewed.
      - uses: jadenrazo/CloudCostMCP/.github/actions/cost-estimate@<reviewed-commit-sha>
        with:
          github_token: ${{ secrets.GITHUB_TOKEN }}
          rates_file: ${{ runner.temp }}/approved.rates.json
```

A complete copy is in [examples/terraform-cost-estimate.yml](../examples/terraform-cost-estimate.yml).

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `github_token` | required | Used only to post the comment when `post_comment` is true. |
| `version` | `2.0.0` | Exact package version to install. Ranges and tags are refused. |
| `rates_file` | empty | Path on the runner to your rates file. Falls back to the `CLOUDCOST_RATES_FILE` environment variable. |
| `live` | empty | Comma-separated `aws`, `azure`, `gcp` allowed to make live price requests. Empty keeps the run offline. |
| `allow_partial` | `false` | When true, a report with incomplete coverage does not fail the step. |
| `post_comment` | `false` | Post the report on the pull request. Set it only when the report may be shown to everyone who can read the pull request. |
| `terraform_dir` | auto | Terraform directory. Defaults to the directory of the first changed `.tf` file. |
| `providers` | `aws,azure,gcp` | Providers to compare. |
| `format` | `markdown` | `markdown`, `json`, `csv` or `focus`. |
| `currency` | `USD` | Output currency. |

Outputs: `report_file` (path on the runner) and `coverage` (`complete` or `partial`).

## Behavior

- A price source is required. With no `rates_file` and no `live`, the step stops with "no price source" instead of producing a report of missing rates.
- With `live` empty the action sets `CLOUDCOST_OFFLINE=true`. No provider is contacted.
- `cloudcost compare` exits 0 for a complete report and 2 for a partial one. A partial report has known subtotals, no totals and no ranking. It fails the step unless `allow_partial` is true.
- The report is written from stdout only. Logs go to a separate file and are printed only when the step fails.
- The action skips when the pull request changes no `.tf` file.
- A live AWS lookup reads a large regional price file and can take up to two minutes per service and region. Nothing is cached between runs.
- Do not give rates, budgets or tokens to workflows that run untrusted pull request code.

## Outside GitHub

GitLab CI, Jenkins and Buildkite can run the CLI directly, for example `cloudcost compare ./terraform --providers aws,azure --format markdown`, and act on its exit status: 0 complete, 2 partial, 1 failure. `cloudcost` is the CLI with the `analyze`, `estimate`, `compare`, `optimize` and `what-if` commands. `cloudcost-mcp` is the stdio MCP server used by agents.
