import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  CHECKS,
  REMINDER_DAYS,
  UNKNOWN_ACTION,
  readState,
  reportPlan,
} from "../../../scripts/health-report.mjs";

type Check = { key: string; label: string; action: string };
type Step = { id?: string; name?: string; run?: string; env?: Record<string, string> };

const now = Date.parse("2026-12-13T12:07:00Z");
const today = "2026-12-13";
const runUrl = "https://github.com/JadenRazo/CloudCostMCP/actions/runs/40000000001";
const green = { freshness: "0", smoke: "0", drift: "0", advisories: "0", loop: "0", delivery: "0" };
const red = { ...green, freshness: "1", delivery: "1" };

function issueBody(state: unknown) {
  return [
    "This issue is rewritten in place on every run.",
    "",
    "| Check | Status | What it means |",
    "",
    `<!-- health-state: ${JSON.stringify(state)} -->`,
    "",
  ].join("\n");
}

describe("health report plan", () => {
  it("reports healthy with no marker and no comment when every check passes", () => {
    const previous = { failing: ["delivery"], since: "2026-10-24", reminded: "2026-12-06" };
    for (const previousBody of [null, "legacy body", issueBody(previous)]) {
      expect(reportPlan({ codes: green, previousBody, runUrl, now })).toEqual({
        unhealthy: false,
        failing: [],
        marker: "",
        comment: null,
      });
    }
  });

  it("counts exit 1 as a check that ran and found the problem", () => {
    expect(
      reportPlan({ codes: { ...green, smoke: "1" }, previousBody: null, runUrl, now }),
    ).toMatchObject({ unhealthy: true, failing: ["smoke"] });
  });

  it.each([
    ["undefined", { ...green, smoke: undefined }],
    ["absent", { freshness: "0", drift: "0", advisories: "0", loop: "0", delivery: "0" }],
    ["empty", { ...green, smoke: "" }],
    ["exit 2", { ...green, smoke: "2" }],
    ["an unexpected exit", { ...green, smoke: "137" }],
  ])("counts %s as failing with an unknown answer, never as a pass", (_label, codes) => {
    expect(reportPlan({ codes, previousBody: null, runUrl, now })).toMatchObject({
      unhealthy: true,
      failing: ["smoke?"],
    });
  });

  it("does not tell the owner to merge a pull request it could not look up", () => {
    const plan = reportPlan({
      codes: { ...green, delivery: "2" },
      previousBody: "legacy",
      runUrl,
      now,
    });
    const delivery = CHECKS.find((check: Check) => check.key === "delivery");
    expect(plan.comment).toContain(
      `**Refresh delivery** could not be determined: ${UNKNOWN_ACTION}`,
    );
    expect(plan.comment).not.toContain(delivery.action);
  });

  it("notifies again when an unknown answer becomes a known failure", () => {
    const unknown = { failing: ["delivery?"], since: "2026-12-12", reminded: "2026-12-12" };
    const plan = reportPlan({
      codes: { ...green, delivery: "1" },
      previousBody: issueBody(unknown),
      runUrl,
      now,
    });
    expect(plan.failing).toEqual(["delivery"]);
    expect(plan.comment).toContain("the set of failing checks changed");
    expect(plan.comment).toContain("Failing since 2026-12-12");
  });

  it("tells the owner to dispatch a production refresh, not the default preview", () => {
    const freshness = CHECKS.find((check: Check) => check.key === "freshness");
    expect(freshness.action).toContain("preview=false");
  });

  it("writes a marker but no comment when no issue is open, since creating one notifies", () => {
    const plan = reportPlan({ codes: red, previousBody: null, runUrl, now });
    expect(plan.unhealthy).toBe(true);
    expect(plan.comment).toBeNull();
    expect(plan.marker).toBe(
      '<!-- health-state: {"failing":["freshness","delivery"],"since":"2026-12-13","reminded":"2026-12-13"} -->',
    );
  });

  it("comments on an open issue whose body predates the marker", () => {
    const plan = reportPlan({
      codes: red,
      previousBody: "| Pricing data freshness | FAILING |",
      runUrl,
      now,
    });
    expect(plan.comment).toMatch(
      /^Health: the set of failing checks changed\. Failing since 2026-12-13\.\n/,
    );
    expect(readState(plan.marker)).toEqual({
      failing: ["freshness", "delivery"],
      since: today,
      reminded: today,
    });
  });

  it("stays quiet for the same failing set reminded 6 days ago and keeps its dates", () => {
    const previous = {
      failing: ["freshness", "delivery"],
      since: "2026-10-24",
      reminded: "2026-12-07",
    };
    const plan = reportPlan({ codes: red, previousBody: issueBody(previous), runUrl, now });
    expect(plan.unhealthy).toBe(true);
    expect(plan.comment).toBeNull();
    expect(readState(plan.marker)).toEqual(previous);
  });

  it("posts a reminder once 7 days have passed with the same failing set", () => {
    expect(REMINDER_DAYS).toBe(7);
    const previous = {
      failing: ["freshness", "delivery"],
      since: "2026-10-24",
      reminded: "2026-12-06",
    };
    const plan = reportPlan({ codes: red, previousBody: issueBody(previous), runUrl, now });
    expect(plan.comment).toMatch(
      /^Health reminder: still failing after 7 more days\. Failing since 2026-10-24\.\n/,
    );
    expect(readState(plan.marker)).toEqual({ ...previous, reminded: today });
  });

  it("comments when the failing set changes and keeps the original since date", () => {
    const grown = reportPlan({
      codes: red,
      previousBody: issueBody({
        failing: ["freshness"],
        since: "2026-10-24",
        reminded: "2026-12-12",
      }),
      runUrl,
      now,
    });
    expect(grown.comment).toMatch(
      /^Health: the set of failing checks changed\. Failing since 2026-10-24\.\n/,
    );
    expect(readState(grown.marker)).toEqual({
      failing: ["freshness", "delivery"],
      since: "2026-10-24",
      reminded: today,
    });

    const shrunk = reportPlan({
      codes: { ...green, delivery: "1" },
      previousBody: issueBody({
        failing: ["freshness", "delivery"],
        since: "2026-10-24",
        reminded: "2026-12-12",
      }),
      runUrl,
      now,
    });
    expect(shrunk.comment).toMatch(/^Health: the set of failing checks changed\./);
    expect(readState(shrunk.marker)).toEqual({
      failing: ["delivery"],
      since: "2026-10-24",
      reminded: today,
    });
  });

  it("comments on the first run after the marker appears and then every 7 days", () => {
    let body = "legacy issue body without a marker";
    const commented: string[] = [];
    for (let day = 13; day <= 27; day++) {
      const at = Date.parse(`2026-12-${day}T12:07:00Z`);
      const plan = reportPlan({ codes: red, previousBody: body, runUrl, now: at });
      if (plan.comment) commented.push(new Date(at).toISOString().slice(0, 10));
      body = `rewritten table\n\n${plan.marker}\n`;
    }
    expect(commented).toEqual(["2026-12-13", "2026-12-20", "2026-12-27"]);
    expect(readState(body)).toEqual({
      failing: ["freshness", "delivery"],
      since: "2026-12-13",
      reminded: "2026-12-27",
    });
  });

  it("lists each failing check's label and action and links the run log", () => {
    const allFailing = Object.fromEntries(CHECKS.map((check: Check) => [check.key, "1"]));
    const plan = reportPlan({ codes: allFailing, previousBody: "legacy", runUrl, now });
    expect(plan.comment).toBe(
      [
        "Health: the set of failing checks changed. Failing since 2026-12-13.",
        "",
        ...CHECKS.map((check: Check) => `- **${check.label}**: ${check.action}`),
        "",
        `[run log](${runUrl})`,
      ].join("\n"),
    );

    const one = reportPlan({
      codes: { ...green, delivery: "1" },
      previousBody: "legacy",
      runUrl,
      now,
    });
    expect(one.comment).toContain(
      "- **Refresh delivery**: merge or close the waiting pricing refresh pull request",
    );
    expect(one.comment).not.toContain("Pricing data freshness");
    expect(one.comment).toContain(`[run log](${runUrl})`);
  });

  it("omits the run link without a run URL and leaves no trailing blank line", () => {
    const plan = reportPlan({ codes: red, previousBody: "legacy", runUrl: undefined, now });
    expect(plan.comment).not.toContain("[run log]");
    expect(plan.comment).toBe(plan.comment?.trimEnd());
  });

  it("keeps failing keys in CHECKS order whatever order the codes arrive in", () => {
    expect(CHECKS.map((check: Check) => check.key)).toEqual([
      "freshness",
      "smoke",
      "drift",
      "advisories",
      "loop",
      "delivery",
    ]);
    const codes = {
      delivery: "1",
      loop: "1",
      advisories: "0",
      drift: "0",
      smoke: "0",
      freshness: "1",
    };
    const plan = reportPlan({ codes, previousBody: "legacy", runUrl, now });
    expect(plan.failing).toEqual(["freshness", "loop", "delivery"]);
    expect(readState(plan.marker)?.failing).toEqual(["freshness", "loop", "delivery"]);
    const lines = plan.comment?.split("\n").filter((line: string) => line.startsWith("- **"));
    expect(lines).toEqual([
      expect.stringContaining("Pricing data freshness"),
      expect.stringContaining("Refresh loop liveness"),
      expect.stringContaining("Refresh delivery"),
    ]);
  });
});

describe("health state marker", () => {
  it("round-trips the planned marker through an issue body", () => {
    const plan = reportPlan({ codes: red, previousBody: null, runUrl, now });
    const body = `| Check | Status |\n\n<details>log</details>\n\n${plan.marker}\n`;
    expect(readState(body)).toEqual({
      failing: ["freshness", "delivery"],
      since: today,
      reminded: today,
    });
  });

  it("returns only the recorded fields", () => {
    expect(
      readState(
        issueBody({ failing: [], since: today, reminded: today, extra: "ignored", issue: 60 }),
      ),
    ).toEqual({ failing: [], since: today, reminded: today });
  });

  it.each([
    ["a null body", null],
    ["an undefined body", undefined],
    ["a non-string body", 42],
    ["a body without a marker", "| Refresh delivery | FAILING |"],
    [
      "a trailing comma",
      '<!-- health-state: {"failing":[],"since":"2026-12-13","reminded":"2026-12-13",} -->',
    ],
    ["unquoted keys", "<!-- health-state: {failing:[delivery],since:2026-12-13} -->"],
    [
      "a marker split across lines",
      '<!-- health-state: {"failing":[],\n"since":"2026-12-13","reminded":"2026-12-13"} -->',
    ],
    ["failing as a string", issueBody({ failing: "delivery", since: today, reminded: today })],
    ["a non-string failing key", issueBody({ failing: [1], since: today, reminded: today })],
    ["a numeric since", issueBody({ failing: [], since: 20261213, reminded: today })],
    ["a missing reminded", issueBody({ failing: [], since: today })],
    ["a short since date", issueBody({ failing: [], since: "2026-12-1", reminded: today })],
    ["a prose reminded date", issueBody({ failing: [], since: today, reminded: "13 Dec 2026" })],
    [
      "a timestamp instead of a day",
      issueBody({ failing: [], since: today, reminded: "2026-12-13T12:07:00Z" }),
    ],
    // A reminder measured from a day that never parses would never come due.
    [
      "a month that does not exist",
      issueBody({ failing: [], since: today, reminded: "2026-13-45" }),
    ],
    ["a day that does not exist", issueBody({ failing: [], since: "2026-02-30", reminded: today })],
  ])("rejects %s by returning null", (_label, body) => {
    expect(readState(body)).toBeNull();
  });
});

describe("health report workflow contract", () => {
  it("gives the Report step every check's code and a table row for every label", () => {
    const health = parse(readFileSync(".github/workflows/health.yml", "utf8"));
    const steps: Step[] = health.jobs.health.steps;
    const report = steps.find((step) => step.name === "Report");
    for (const check of CHECKS as Check[]) {
      expect(steps.some((step) => step.id === check.key)).toBe(true);
      expect(report?.env?.[check.key.toUpperCase()]).toBe(
        "${{ steps." + check.key + ".outputs.code }}",
      );
      expect(report?.run).toContain(`| ${check.label} |`);
    }
  });
});
