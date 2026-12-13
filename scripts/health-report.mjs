import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The tracking issue is rewritten in place so it always states the present.
// Editing an issue body notifies nobody. Issue #60 was opened on 2026-10-24,
// edited daily for seven weeks, and produced exactly one notification. This
// module decides when a run must also post a comment, which does notify.
export const CHECKS = [
  {
    key: "freshness",
    label: "Pricing data freshness",
    // A refresh that failed for one provider still opens a pull request for the
    // others, so merging it does not by itself clear a stale provider.
    action:
      "confirm the open pricing refresh pull request covers the stale provider, then merge it; if there is none, or it does not, dispatch Refresh Pricing with preview=false and read its log",
  },
  {
    key: "smoke",
    label: "Live provider APIs",
    action: "read the smoke output: a provider endpoint or its response shape changed",
  },
  {
    key: "drift",
    label: "Live pricing drift",
    action: "compare the live price with the golden range before changing either",
  },
  {
    key: "advisories",
    label: "Production advisories",
    action: "merge the open Dependabot security pull request, or run npm audit fix",
  },
  {
    key: "loop",
    label: "Refresh loop liveness",
    action: "open the latest Refresh Pricing run and read why it did not succeed",
  },
  {
    key: "delivery",
    label: "Refresh delivery",
    action: "merge or close the waiting pricing refresh pull request",
  },
];

export const REMINDER_DAYS = 7;

export const UNKNOWN_ACTION =
  "open the run log; the check did not run or could not read what it needs";

const MS_PER_DAY = 86_400_000;
const MARKER = /<!-- health-state: (\{[^\n]*\}) -->/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

// A date that merely looks right is not enough: "2026-13-45" never parses, so
// a reminder measured from it would never come due and the alarm would fall
// silent again. Only a real calendar day counts.
function isDay(value) {
  if (typeof value !== "string" || !DAY.test(value)) return false;
  const at = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === value;
}

export function readState(body) {
  const match = MARKER.exec(typeof body === "string" ? body : "");
  if (!match) return null;
  try {
    const state = JSON.parse(match[1]);
    if (
      !Array.isArray(state.failing) ||
      !state.failing.every((key) => typeof key === "string") ||
      !isDay(state.since) ||
      !isDay(state.reminded)
    ) {
      return null;
    }
    return { failing: state.failing, since: state.since, reminded: state.reminded };
  } catch {
    return null;
  }
}

// previousBody is the open tracking issue's body, or null when no issue is
// open. Creating an issue notifies by itself, so a comment is only planned for
// an issue that already exists.
export function reportPlan({ codes, previousBody, runUrl, now = Date.now() }) {
  // Exit 1 means the check ran and found the problem. Anything else that is
  // not 0, including a check that never reported, means the answer is unknown:
  // still a failure, but a different one. It gets its own key so that "could
  // not read delivery" turning into "a pull request is overdue" counts as a
  // change and notifies again, and its own wording so nobody is told to merge
  // a pull request that may not exist.
  const failing = CHECKS.flatMap((check) => {
    const code = String(codes[check.key] ?? "");
    return code === "0" ? [] : [{ ...check, unknown: code !== "1" }];
  });
  if (failing.length === 0) return { unhealthy: false, failing: [], marker: "", comment: null };

  const keys = failing.map((check) => (check.unknown ? `${check.key}?` : check.key));
  const today = new Date(now).toISOString().slice(0, 10);
  const hasIssue = typeof previousBody === "string";
  const previous = hasIssue ? readState(previousBody) : null;
  const changed = !previous || previous.failing.join(",") !== keys.join(",");
  const due =
    previous !== null && now - Date.parse(previous.reminded) >= REMINDER_DAYS * MS_PER_DAY;
  const notify = hasIssue && (changed || due);
  const since = previous?.since ?? today;
  const state = { failing: keys, since, reminded: notify || !previous ? today : previous.reminded };

  const comment = notify
    ? [
        changed
          ? `Health: the set of failing checks changed. Failing since ${since}.`
          : `Health reminder: still failing after ${REMINDER_DAYS} more days. Failing since ${since}.`,
        "",
        ...failing.map((check) =>
          check.unknown
            ? `- **${check.label}** could not be determined: ${UNKNOWN_ACTION}`
            : `- **${check.label}**: ${check.action}`,
        ),
        "",
        runUrl ? `[run log](${runUrl})` : "",
      ]
        .join("\n")
        .trimEnd()
    : null;

  return {
    unhealthy: true,
    failing: keys,
    marker: `<!-- health-state: ${JSON.stringify(state)} -->`,
    comment,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const previousFile = process.argv[2];
  const plan = reportPlan({
    codes: Object.fromEntries(
      CHECKS.map((check) => [check.key, process.env[check.key.toUpperCase()]]),
    ),
    previousBody: previousFile ? readFileSync(previousFile, "utf8") : null,
    runUrl: process.env.RUN_URL,
  });
  writeFileSync("health-marker.txt", plan.marker ? plan.marker + "\n" : "");
  writeFileSync("health-comment.md", plan.comment ? plan.comment + "\n" : "");
  console.log(
    plan.unhealthy
      ? `failing: ${plan.failing.join(", ")}; comment: ${plan.comment ? "yes" : "no"}`
      : "all checks green",
  );
}
