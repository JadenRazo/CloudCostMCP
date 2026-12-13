import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import {
  PREVIEW_RUN_TITLE,
  fetchLatestRefreshRun,
  selectLatestRefreshRun,
} from "../../../scripts/latest-refresh-run.mjs";

type Step = {
  id?: string;
  name?: string;
  if?: string;
  run?: string;
  env?: Record<string, string>;
  "continue-on-error"?: boolean;
};

const scope = { branch: "main", workflowId: 261469346, now: Date.parse("2026-10-07T08:00:00Z") };
const old = {
  id: 29258028417,
  workflow_id: scope.workflowId,
  head_branch: "main",
  created_at: "2026-07-13T14:27:33Z",
  conclusion: "failure",
  head_sha: "old",
  status: "completed",
};
const current = {
  ...old,
  id: 37587843867,
  created_at: "2026-10-07T07:31:24Z",
  conclusion: "success",
  head_sha: "692aac5",
};

describe("refresh liveness run selection", () => {
  it("selects the October 7 success rather than the observed July 13 failure even if history is unordered", () => {
    expect(selectLatestRefreshRun([old, current], scope)[0].databaseId).toBe(current.id);
    expect(selectLatestRefreshRun([current, old], scope)[0].databaseId).toBe(current.id);
  });

  it("keeps the newest failure visible rather than choosing the last success", () => {
    const failed = {
      ...current,
      id: current.id + 1,
      created_at: "2026-10-07T07:40:00Z",
      conclusion: "failure",
    };
    expect(selectLatestRefreshRun([failed, current], scope)[0].conclusion).toBe("failure");
  });

  it("does not let a recently rerun old success mask the newest failed firing", () => {
    const failed = { ...current, conclusion: "failure" };
    expect(
      selectLatestRefreshRun(
        [{ ...old, conclusion: "success", updated_at: "2026-10-07T07:59:00Z" }, failed],
        scope,
      )[0].databaseId,
    ).toBe(current.id);
  });

  it("ignores another branch and another workflow regardless of date", () => {
    const newer = { ...current, created_at: "2026-10-07T07:59:00Z" };
    expect(
      selectLatestRefreshRun(
        [old, { ...newer, head_branch: "preview" }, { ...newer, workflow_id: 123 }],
        scope,
      )[0].databaseId,
    ).toBe(old.id);
  });

  // A record that cannot be identified is not set aside: it could be the
  // newest firing, and dropping it would report the last success instead.
  it.each([
    ["no workflow id", { workflow_id: undefined }],
    ["a workflow id that is a string", { workflow_id: String(scope.workflowId) }],
    ["no branch", { head_branch: undefined }],
    ["an empty branch", { head_branch: "" }],
    ["no id", { id: undefined }],
  ])("refuses the history when a newer failed run has %s", (_label, change) => {
    const failed = { ...current, id: current.id + 1, conclusion: "failure", ...change };
    for (const runs of [
      [current, failed],
      [failed, current],
    ]) {
      expect(() => selectLatestRefreshRun(runs, scope)).toThrow(/cannot be identified/);
    }
  });

  it.each([
    ["only a year", "2026"],
    ["a bare number", "1"],
    ["no time zone", "2026-10-07T07:40:00"],
    ["nothing in it", ""],
  ])("refuses the history when a newer failed run starts at %s", (_label, created_at) => {
    const failed = { ...current, id: current.id + 1, conclusion: "failure", created_at };
    expect(() => selectLatestRefreshRun([current, failed], scope)).toThrow(
      /invalid creation timestamp/,
    );
  });

  it("preserves queued/in-progress status and null conclusion for the existing gate", () => {
    expect(
      selectLatestRefreshRun([{ ...current, status: "queued", conclusion: null }], scope)[0],
    ).toMatchObject({ status: "queued", conclusion: null });
  });

  it("reports the attempt and last update the merge controller binds a delivery to", () => {
    const retried = { ...current, run_attempt: 2, updated_at: "2026-10-07T07:58:10Z" };
    expect(selectLatestRefreshRun([old, retried], scope)).toEqual([
      {
        databaseId: current.id,
        createdAt: current.created_at,
        conclusion: "success",
        headSha: current.head_sha,
        runAttempt: 2,
        status: "completed",
        updatedAt: "2026-10-07T07:58:10Z",
        workflowId: scope.workflowId,
      },
    ]);
  });

  it("reports an empty scope rather than accepting another branch's success", () => {
    expect(selectLatestRefreshRun([{ ...current, head_branch: "preview" }], scope)).toEqual([]);
  });

  describe("preview dispatches", () => {
    const scheduled = {
      ...current,
      event: "schedule",
      display_title: "Refresh Pricing",
      conclusion: "failure",
    };
    const preview = {
      ...current,
      id: current.id + 1,
      created_at: "2026-10-07T07:50:00Z",
      event: "workflow_dispatch",
      display_title: PREVIEW_RUN_TITLE,
      conclusion: "success",
    };

    it("does not let a newer preview on the same branch mask an older failed scheduled run", () => {
      for (const runs of [
        [preview, scheduled],
        [scheduled, preview],
      ]) {
        expect(selectLatestRefreshRun(runs, scope)[0]).toMatchObject({
          databaseId: scheduled.id,
          conclusion: "failure",
        });
      }
      expect(selectLatestRefreshRun([preview], scope)).toEqual([]);
    });

    it("still counts a production dispatch with another title", () => {
      const production = { ...preview, display_title: "Refresh Pricing" };
      expect(selectLatestRefreshRun([production, scheduled], scope)[0]).toMatchObject({
        databaseId: production.id,
        conclusion: "success",
      });
    });

    it("never excludes a scheduled run even if its title equals the preview title", () => {
      const titled = { ...scheduled, display_title: PREVIEW_RUN_TITLE };
      expect(selectLatestRefreshRun([old, titled], scope)[0]).toMatchObject({
        databaseId: titled.id,
        conclusion: "failure",
      });
    });
  });

  it.each(["invalid", "2026-10-07T08:10:00Z"])(
    "rejects an ambiguous timestamp %s rather than certifying the loop",
    (created_at) => {
      expect(() => selectLatestRefreshRun([{ ...current, created_at }], scope)).toThrow();
    },
  );

  it("queries the current workflow ID, explicit branch and all REST pages before selecting", () => {
    const api = vi
      .fn()
      .mockReturnValueOnce({
        id: scope.workflowId,
        path: ".github/workflows/refresh-pricing.yml",
        state: "active",
      })
      .mockReturnValueOnce([{ workflow_runs: [old] }, { workflow_runs: [current] }]);
    const receipt = fetchLatestRefreshRun({
      repository: "JadenRazo/CloudCostMCP",
      branch: "fix/a b",
      api,
      now: scope.now,
    });
    expect(api.mock.calls[1]).toEqual([
      "repos/JadenRazo/CloudCostMCP/actions/workflows/261469346/runs?branch=fix%2Fa%20b&per_page=100",
      true,
    ]);
    expect(receipt.observedRuns).toBe(2);
    expect(receipt.selected).toEqual([]);
    const mainApi = vi
      .fn()
      .mockReturnValueOnce({
        id: scope.workflowId,
        path: ".github/workflows/refresh-pricing.yml",
        state: "active",
      })
      .mockReturnValueOnce([{ workflow_runs: [old] }, { workflow_runs: [current] }]);
    expect(
      fetchLatestRefreshRun({
        repository: "JadenRazo/CloudCostMCP",
        branch: "main",
        api: mainApi,
        now: scope.now,
      }).selected[0].databaseId,
    ).toBe(current.id);
  });

  it("fails closed on an unavailable or disabled workflow instead of changing the threshold", () => {
    expect(() =>
      fetchLatestRefreshRun({
        repository: "JadenRazo/CloudCostMCP",
        branch: "main",
        api: () => {
          throw new Error("403");
        },
      }),
    ).toThrow("403");
    expect(() =>
      fetchLatestRefreshRun({
        repository: "JadenRazo/CloudCostMCP",
        branch: "main",
        api: () => ({ path: ".github/workflows/refresh-pricing.yml", state: "disabled_manually" }),
      }),
    ).toThrow("disabled");
  });

  it("keeps the health gate on validated REST selection with unknown failures reported", () => {
    const health = parse(readFileSync(".github/workflows/health.yml", "utf8"));
    const loop = health.jobs.health.steps.find((step: { id?: string }) => step.id === "loop");
    expect(loop.run).toContain("node scripts/latest-refresh-run.mjs");
    expect(loop.run).toContain('echo "code=2"');
    expect(loop.run).toContain('[ "$age" -gt 10 ]');
    expect(loop.run).toContain("last refresh concluded");
    expect(health.jobs.health.permissions.actions).toBe("read");
  });

  it("titles preview dispatches with the title liveness excludes", () => {
    const refresh = parse(readFileSync(".github/workflows/refresh-pricing.yml", "utf8"));
    expect(PREVIEW_RUN_TITLE).toBe("Refresh Pricing (preview)");
    expect(refresh["run-name"]).toContain(`'${PREVIEW_RUN_TITLE}'`);
    expect(refresh["run-name"]).toContain("github.event_name == 'workflow_dispatch'");
    expect(refresh["run-name"]).toContain("inputs.preview");
  });

  it("runs the delivery check, records its code and reports and fails on it", () => {
    const health = parse(readFileSync(".github/workflows/health.yml", "utf8"));
    const job = health.jobs.health;
    const steps: Step[] = job.steps;
    expect(job.permissions["pull-requests"]).toBe("read");

    const delivery = steps.find((step) => step.id === "delivery");
    expect(delivery?.run).toContain("node scripts/refresh-delivery.mjs");
    expect(delivery?.run).toContain('echo "code=${PIPESTATUS[0]}" >> "$GITHUB_OUTPUT"');
    expect(delivery?.env?.GH_TOKEN).toBe("${{ github.token }}");
    expect(delivery?.env?.DEFAULT_BRANCH).toBe("${{ github.event.repository.default_branch }}");
    expect(delivery?.["continue-on-error"]).toBeUndefined();

    const reportIndex = steps.findIndex((step) => step.name === "Report");
    const report = steps[reportIndex];
    expect(steps.findIndex((step) => step.id === "delivery")).toBeLessThan(reportIndex);
    expect(report.env?.DELIVERY).toBe("${{ steps.delivery.outputs.code }}");
    expect(report.run).toContain("node scripts/health-report.mjs");
    expect(report.run).toContain("gh issue comment");
    expect(report.run).toContain("--body-file health-comment.md");
    expect(report.run).toContain("cat health-marker.txt");
    // The body records the last reminder date, so the comment must be posted
    // before the body is written or a failed comment is remembered as sent.
    expect(report.run.indexOf("gh issue comment")).toBeGreaterThan(-1);
    expect(report.run.indexOf("gh issue comment")).toBeLessThan(
      report.run.indexOf('gh issue edit "$existing"'),
    );
    expect(delivery?.if).toContain("!cancelled()");

    // npm audit exits 1 for a registry failure as well as for an advisory.
    // Only a counted report may claim an advisory; anything else is unknown.
    const advisories = steps.find((step) => step.id === "advisories");
    expect(advisories?.run).toContain("npm audit --omit=dev --json");
    expect(advisories?.run).toContain(".metadata.vulnerabilities | (.high + .critical)");
    expect(advisories?.run).toContain("code=2");

    const fail = steps.find((step) => step.name === "Fail the run if anything is unhealthy");
    expect(fail?.if).toBe("always()");
    expect(fail?.env?.DELIVERY).toBe("${{ steps.delivery.outputs.code }}");
    expect(fail?.run).toContain('[ "${DELIVERY:-2}" = "0" ]');
  });
});
