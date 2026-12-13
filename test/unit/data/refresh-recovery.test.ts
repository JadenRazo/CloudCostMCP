import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { recoveryDecision, recover } from "../../../scripts/refresh-recovery.mjs";
import { PREVIEW_RUN_TITLE } from "../../../scripts/latest-refresh-run.mjs";

const writes = vi.hoisted(() => vi.fn());
vi.mock("node:fs", async (original) => ({
  ...(await original<typeof import("node:fs")>()),
  writeFileSync: writes,
}));

const run = {
  name: "Refresh Pricing",
  status: "completed",
  conclusion: "failure",
  run_attempt: 1,
  event: "schedule",
  head_branch: "main",
  head_sha: "abc",
  head_repository: { full_name: "JadenRazo/CloudCostMCP" },
};
const jobs = [
  { name: "refresh", runner_id: 0, steps: [], conclusion: "cancelled" },
  { name: "Dispatch CI for fallback PR", conclusion: "skipped" },
];
const annotations = [
  { message: "The job was not acquired by Runner of type hosted even after multiple attempts" },
];
const scope = { repository: "JadenRazo/CloudCostMCP", defaultBranch: "main" };

describe("refresh recovery policy", () => {
  it("recovers the observed October 5 failure even when no logs exist", () => {
    expect(recoveryDecision(run, jobs, annotations, scope).retry).toBe(true);
  });
  it.each([2, 3])("never retries attempt %i again", (run_attempt) => {
    expect(recoveryDecision({ ...run, run_attempt }, jobs, annotations, scope).retry).toBe(false);
  });
  it("does not retry without the authoritative acquisition annotation", () => {
    expect(recoveryDecision(run, jobs, [], scope).retry).toBe(false);
  });
  it("cannot replay an older scheduled revision from a manual feature-branch recovery", () => {
    expect(recoveryDecision(run, jobs, annotations, { ...scope, manualSha: "other" }).retry).toBe(
      false,
    );
  });
  it("does not replay provider failures or partial writes", () => {
    expect(
      recoveryDecision(
        run,
        [
          {
            ...jobs[0],
            runner_id: 123,
            steps: [{ name: "Run pricing refresh", conclusion: "failure" }],
          },
        ],
        annotations,
        scope,
      ).retry,
    ).toBe(false);
  });
  it("does not rerun a successful handoff", () => {
    expect(
      recoveryDecision(run, [jobs[0], { ...jobs[1], conclusion: "success" }], annotations, scope)
        .retry,
    ).toBe(false);
  });
  it.each(["pull_request", "workflow_dispatch", "push"])(
    "rejects untrusted %s triggers",
    (event) => {
      expect(recoveryDecision({ ...run, event }, jobs, annotations, scope).retry).toBe(false);
    },
  );
  it("rejects forks, wrong workflows, non-default schedules and in-flight runs", () => {
    for (const change of [
      { head_repository: { full_name: "someone/CloudCostMCP" } },
      { name: "CI" },
      { head_branch: "unreviewed" },
      { status: "in_progress" },
      { conclusion: "success" },
    ])
      expect(recoveryDecision({ ...run, ...change }, jobs, annotations, scope).retry).toBe(false);
  });
  it("allows only an exact-commit manual preview probe before any side effects", () => {
    const preview = { ...run, event: "workflow_dispatch" };
    const probeJobs = [
      {
        ...jobs[0],
        runner_id: 123,
        steps: [
          { name: "Exercise recovery boundary", conclusion: "failure" },
          { name: "Checkout", conclusion: "skipped" },
        ],
      },
      jobs[1],
    ];
    const probeAnnotation = [{ title: "Refresh recovery probe", message: "preview" }];
    expect(
      recoveryDecision(preview, probeJobs, probeAnnotation, { ...scope, manualSha: "abc" }).retry,
    ).toBe(true);
    // GitHub reports the run-name in `name`. Observed on run 49078405511: a
    // preview dispatch arrives named "Refresh Pricing (preview)".
    expect(
      recoveryDecision({ ...preview, name: PREVIEW_RUN_TITLE }, probeJobs, probeAnnotation, {
        ...scope,
        manualSha: "abc",
      }).retry,
    ).toBe(true);
    expect(
      recoveryDecision(preview, probeJobs, probeAnnotation, { ...scope, manualSha: "other" }).retry,
    ).toBe(false);
    probeJobs[0].steps.push({ name: "Open pricing refresh PR", conclusion: "success" });
    expect(
      recoveryDecision(preview, probeJobs, probeAnnotation, { ...scope, manualSha: "abc" }).retry,
    ).toBe(false);
  });
});

type WorkflowStep = {
  id?: string;
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
};
type WorkflowJob = {
  name?: string;
  if?: string;
  needs?: string | string[];
  permissions?: Record<string, string>;
  env?: Record<string, string>;
  "runs-on"?: string;
  outputs?: Record<string, string>;
  steps: WorkflowStep[];
};

const flat = (text: string | undefined) => (text ?? "").replace(/\s+/g, " ");
const stepNames = (job: WorkflowJob) => job.steps.map((s) => s.name);
const refreshWorkflow = () => parse(readFileSync(".github/workflows/refresh-pricing.yml", "utf8"));

describe("workflow recovery and preview contract", () => {
  it("gives the catalog secret only to provider refresh and daily smoke steps", () => {
    const refresh = refreshWorkflow();
    const health = parse(readFileSync(".github/workflows/health.yml", "utf8"));
    const key = "${{ secrets.GCP_PRICING_API_KEY }}";
    expect(refresh.env).toBeUndefined();
    expect(refresh.jobs.refresh.env).toBeUndefined();
    expect(
      refresh.jobs.refresh.steps
        .filter(
          (s: { env?: { GCP_PRICING_API_KEY?: string } }) => s.env?.GCP_PRICING_API_KEY === key,
        )
        .map((s: { name: string }) => s.name),
    ).toEqual(["Run pricing refresh (write mode)"]);
    expect(
      health.jobs.health.steps
        .filter(
          (s: { env?: { GCP_PRICING_API_KEY?: string } }) => s.env?.GCP_PRICING_API_KEY === key,
        )
        .map((s: { name: string }) => s.name),
    ).toEqual(["Live provider pricing APIs still respond"]);
    expect(JSON.stringify(refresh.jobs["dispatch-fallback-ci"])).not.toContain(
      "GCP_PRICING_API_KEY",
    );
    for (const [name, job] of Object.entries(refresh.jobs as Record<string, WorkflowJob>)) {
      if (name !== "refresh") expect(JSON.stringify(job)).not.toContain("GCP_PRICING_API_KEY");
    }
    expect(readFileSync(".github/workflows/refresh-pricing-recovery.yml", "utf8")).not.toContain(
      "GCP_PRICING_API_KEY",
    );
  });

  it("keeps dispatch permission isolated and preview PR/issue writes disabled", () => {
    const workflow = refreshWorkflow();
    const jobs = workflow.jobs as Record<string, WorkflowJob>;
    expect(workflow.concurrency["cancel-in-progress"]).toBe(false);
    expect(workflow.on.workflow_dispatch.inputs.preview.default).toBe(true);
    expect(jobs.refresh["runs-on"]).toBe("ubuntu-24.04");
    // Each step that writes a pull request or an issue lives in a job that a
    // preview skips, and none of them is left in the refresh job.
    for (const [jobName, stepName] of [
      ["deliver", "Mint app token"],
      ["deliver", "Open pricing refresh PR"],
      ["report-failure", "File issue on refresh failure"],
    ]) {
      expect(stepNames(jobs[jobName])).toContain(stepName);
      expect(jobs[jobName].if).toContain("!inputs.preview");
      expect(stepNames(jobs.refresh)).not.toContain(stepName);
    }
    expect(jobs["dispatch-fallback-ci"].permissions).toEqual({ actions: "write" });
    expect(workflow.permissions.actions).toBeUndefined();
    expect(jobs["dispatch-fallback-ci"].if).toContain("always()");
    expect(jobs["dispatch-fallback-ci"].steps[0].run).toContain("Approve and run");
    expect(jobs["dispatch-fallback-ci"].steps[0].run).toContain(
      "It does not approve a pending PR-event run",
    );
  });

  it("grants read access by default and each job only what it does", () => {
    const workflow = refreshWorkflow();
    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(
      Object.fromEntries(
        Object.entries(workflow.jobs as Record<string, WorkflowJob>).map(([name, job]) => [
          name,
          job.permissions,
        ]),
      ),
    ).toEqual({
      refresh: { contents: "read" },
      deliver: { contents: "write", "pull-requests": "write" },
      "report-failure": { issues: "write" },
      "dispatch-fallback-ci": { actions: "write" },
    });
  });

  it("keeps the job that installs dependencies and calls providers read-only", () => {
    const refresh: WorkflowJob = refreshWorkflow().jobs.refresh;
    expect(refresh.permissions).toEqual({ contents: "read" });
    const checkouts = refresh.steps.filter((s) => s.uses?.startsWith("actions/checkout@"));
    expect(checkouts).toHaveLength(1);
    expect(checkouts[0].with?.["persist-credentials"]).toBe(false);
    const text = JSON.stringify(refresh);
    // Neither the names the App credentials had before the job split nor the
    // names they have now.
    for (const credential of [
      "PRICING_BOT",
      "PRICING_REFRESH_APP",
      "github.token",
      "GITHUB_TOKEN",
      "app-token",
    ]) {
      expect(text).not.toContain(credential);
    }
    expect([...text.matchAll(/secrets\.(\w+)/g)].map((match) => match[1])).toEqual([
      "GCP_PRICING_API_KEY",
    ]);
  });

  it("keeps the job and step names the recovery controller reads", () => {
    const jobs = refreshWorkflow().jobs as Record<string, WorkflowJob>;
    // A job without a display name is reported under its key, "refresh".
    expect(jobs.refresh.name).toBeUndefined();
    expect(jobs["dispatch-fallback-ci"].name).toBe("Dispatch CI for fallback PR");
    const names = stepNames(jobs.refresh);
    // The probe must fail before checkout or any write.
    expect(names[0]).toBe("Exercise recovery boundary");
    expect(names).toContain("Run pricing refresh (write mode)");
    expect(names).toContain("Retain refresh evidence");
    expect(names).toContain("Fail job if refresh failed");
    const step = (name: string) => jobs.refresh.steps.find((s) => s.name === name);
    expect(step("Retain refresh evidence")?.if).toBe("always()");
    expect(step("Fail job if refresh failed")?.if).toContain("!cancelled()");
  });

  it("delivers from a job that can write but runs no project code", () => {
    const workflow = refreshWorkflow();
    const jobs = workflow.jobs as Record<string, WorkflowJob>;
    const deliver = jobs.deliver;
    expect(deliver.name).toBe("Open pricing refresh PR");
    expect([deliver.needs].flat()).toEqual(["refresh"]);
    expect(deliver.permissions).toEqual({ contents: "write", "pull-requests": "write" });
    const condition = flat(deliver.if);
    for (const part of [
      "always()",
      "!inputs.preview",
      "needs.refresh.outputs.changed == 'true'",
      "github.ref == format('refs/heads/{0}', github.event.repository.default_branch)",
    ]) {
      expect(condition).toContain(part);
    }
    for (const step of deliver.steps) {
      expect(step.run ?? "").not.toMatch(/\b(npm|npx|node|tsx)\b/);
      expect(step.uses ?? "").not.toContain("actions/setup-node");
    }
    // The App credentials reach this job and no other, under their new names.
    for (const [name, job] of Object.entries(jobs)) {
      const text = JSON.stringify(job);
      expect(text.includes("PRICING_REFRESH_APP_PRIVATE_KEY")).toBe(name === "deliver");
      expect(text.includes("PRICING_REFRESH_APP_CLIENT_ID")).toBe(name === "deliver");
      expect(text).not.toContain("PRICING_BOT");
    }
    expect(
      deliver.steps
        .filter((s) => JSON.stringify(s).includes("PRICING_REFRESH_APP_"))
        .map((s) => s.name),
    ).toEqual(["Mint app token"]);
    const open = deliver.steps.find((s) => s.name === "Open pricing refresh PR");
    expect(open?.with?.branch).toBe("bot/pricing-refresh");
    expect(open?.with?.token).toBe("${{ steps.app-token.outputs.token || github.token }}");
  });

  it("applies only regular files from the artifact, and only into the refreshed directories", () => {
    const jobs = refreshWorkflow().jobs as Record<string, WorkflowJob>;
    const run = jobs.deliver.steps.find((s) => s.name === "Apply generated files")?.run ?? "";
    expect(run).toContain("set -euo pipefail");
    expect(run).toContain(
      'dirs="src/pricing data/aws-pricing data/azure-pricing data/gcp-pricing"',
    );
    // One loop checks every directory, a second copies them: nothing is copied
    // from an artifact that fails any check.
    expect(run.match(/for dir in \$dirs; do/g)).toHaveLength(2);
    expect(run).toContain('if [ "$files" -gt 200 ] || [ "$bytes" -gt 20971520 ]; then');
    expect(run.indexOf('"$files" -gt 200')).toBeLessThan(run.indexOf("cp -R"));
    expect(run).toContain('if [ -L "$out/$dir" ] || [ ! -d "$out/$dir" ]; then');
    expect(run).toContain('if [ -n "$(find "$out/$dir" ! -type f ! -type d -print -quit)" ]; then');
    expect(run).toContain('contains something that is not a regular file"; exit 1');
    // The refresh writes no dotfiles, so a hidden name (.git, .gitattributes)
    // anywhere under a refreshed directory stops the job before it is copied.
    expect(run).toContain(
      `if [ -n "$(find "$out/$dir" -mindepth 1 -name '.*' -print -quit)" ]; then`,
    );
    expect(run).toContain('contains a hidden file or directory"; exit 1');
    expect(run.indexOf("-name '.*'")).toBeLessThan(run.indexOf("cp -R"));
    const stage = jobs.refresh.steps.find((s) => s.name === "Stage generated files")?.run ?? "";
    expect(stage).toContain('if [ ! -f "$path" ] || [ -L "$path" ]; then');
  });

  it("files the failure issue from its own job with issues write only", () => {
    const job: WorkflowJob = refreshWorkflow().jobs["report-failure"];
    // A refresh whose pull request could not be opened has delivered nothing,
    // so a failed deliver job files the issue as well.
    expect([job.needs].flat()).toEqual(["refresh", "deliver"]);
    expect(job.permissions).toEqual({ issues: "write" });
    const condition = flat(job.if);
    expect(condition).toContain("always()");
    expect(condition).toContain("!cancelled()");
    expect(condition).toContain("!inputs.preview");
    expect(condition).toContain(
      "(needs.refresh.result == 'failure' || needs.deliver.result == 'failure')",
    );
    expect(stepNames(job)).toEqual(["File issue on refresh failure"]);
  });

  it("names the generated artifact once, in the refresh job, so deliver can be re-run alone", () => {
    const jobs = refreshWorkflow().jobs as Record<string, WorkflowJob>;
    expect(jobs.refresh.outputs?.artifact).toBe("${{ steps.stage.outputs.artifact }}");
    const stage = jobs.refresh.steps.find((s) => s.id === "stage");
    expect(stage?.name).toBe("Stage generated files");
    expect(stage?.run).toContain(
      'echo "artifact=pricing-refresh-generated-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT" >> "$GITHUB_OUTPUT"',
    );
    const upload = jobs.refresh.steps.find((s) => s.name === "Upload generated files");
    expect(upload?.with?.name).toBe("${{ steps.stage.outputs.artifact }}");
    expect(upload?.with?.["include-hidden-files"]).toBe(false);
    const download = jobs.deliver.steps.find((s) => s.name === "Download generated files");
    expect(download?.with?.name).toBe("${{ needs.refresh.outputs.artifact }}");
    // A re-run of deliver alone has a new attempt number. The refresh commit
    // names that attempt, but the artifact is never looked up by it.
    expect(JSON.stringify(download)).not.toContain("run_attempt");
    const open = jobs.deliver.steps.find((s) => s.name === "Open pricing refresh PR");
    expect(JSON.stringify(jobs.deliver).match(/run_attempt/g)).toHaveLength(1);
    expect(String(open?.with?.["commit-message"])).toContain("${{ github.run_attempt }}");
  });

  it("dispatches fallback CI only for previews and pull requests opened without the App", () => {
    const job: WorkflowJob = refreshWorkflow().jobs["dispatch-fallback-ci"];
    expect([job.needs].flat()).toEqual(["refresh", "deliver"]);
    const condition = flat(job.if);
    expect(condition).toContain("always()");
    expect(condition).toContain("needs.refresh.outputs.exit != ''");
    expect(condition).toContain("needs.deliver.outputs.app != 'true'");
  });

  it("runs recovery with trusted code, no PR credentials and a single run scope", () => {
    const workflow = parse(readFileSync(".github/workflows/refresh-pricing-recovery.yml", "utf8"));
    expect(workflow.on.workflow_run.workflows).toEqual(["Refresh Pricing"]);
    expect(workflow.concurrency.group).toContain("workflow_run.id");
    expect(workflow.jobs.recover.permissions).toEqual({
      contents: "read",
      checks: "read",
      actions: "write",
    });
    expect(workflow.jobs.recover.steps[0].with.ref).toBeUndefined();
    expect(workflow.jobs.recover.steps[0].with["persist-credentials"]).toBe(false);
  });
});

describe("recovery API handoff", () => {
  function apiFor(currentRun = run) {
    return vi.fn((path: string, method = "GET") => {
      if (method === "POST") return null;
      if (path.includes("/annotations")) return annotations;
      if (path.includes("/jobs?")) return { jobs: jobs.map((job) => ({ ...job, id: 42 })) };
      return {
        ...currentRun,
        id: 123,
        html_url: "https://github.com/JadenRazo/CloudCostMCP/actions/runs/123",
      };
    });
  }
  it("records diagnostics before requesting exactly one failed-job rerun", () => {
    const api = apiFor();
    const receipt = recover({ ...scope, runId: "123", apply: true, api });
    expect(receipt.applied).toBe(true);
    expect(api.mock.calls.filter(([, method]) => method === "POST")).toEqual([
      ["repos/JadenRazo/CloudCostMCP/actions/jobs/42/rerun", "POST"],
    ]);
    const first = writes.mock.calls.at(-2)!;
    expect(JSON.parse(first[1]).applied).toBe(false);
  });
  it("dry runs without mutating Actions", () => {
    const api = apiFor();
    expect(recover({ ...scope, runId: "123", apply: false, api }).applied).toBe(false);
    expect(api.mock.calls.every(([, method]) => method !== "POST")).toBe(true);
  });
  it("leaves provider failures and attempts after the retry untouched", () => {
    const api = apiFor({ ...run, run_attempt: 2 });
    expect(recover({ ...scope, runId: "123", apply: true, api }).applied).toBe(false);
    expect(api.mock.calls.every(([, method]) => method !== "POST")).toBe(true);
  });
});
