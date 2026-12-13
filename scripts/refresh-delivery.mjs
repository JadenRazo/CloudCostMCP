import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// A successful refresh run proves the workflow fired and generated data. It
// says nothing about whether that data reached the default branch: the run
// opens a pull request and stops. Between 2026-10-12 and 2026-12-13 every
// weekly refresh succeeded, the liveness check scored each one healthy, and the
// single pull request they kept updating was never merged. The first signal
// was the 21-day freshness gate, whose message blamed the workflow.
export const REFRESH_BRANCH = "bot/pricing-refresh";

// The refresh fires weekly and reuses one open pull request. Past eight days
// a full cycle has gone by without delivery, and thirteen days remain before
// the freshness gate also fails.
export const MAX_OPEN_DAYS = 8;

const MS_PER_DAY = 86_400_000;
const METADATA_FILE = /^data\/(aws|azure|gcp)-pricing\/metadata\.json$/;

export function deliveryDecision(
  pulls,
  { repository, defaultBranch, now = Date.now(), maxOpenDays = MAX_OPEN_DAYS },
) {
  if (!Array.isArray(pulls) || !repository || !defaultBranch) {
    throw new Error("invalid refresh delivery scope or response");
  }
  const waiting = pulls
    .filter(
      (pull) =>
        pull.state === "open" &&
        pull.head?.ref === REFRESH_BRANCH &&
        pull.head?.repo?.full_name === repository &&
        pull.base?.ref === defaultBranch,
    )
    .map((pull) => {
      const created = Date.parse(pull.created_at);
      if (!Number.isFinite(created)) {
        throw new Error(`invalid creation timestamp for pull request ${pull.number}`);
      }
      if (created > now + 5 * 60 * 1000) {
        throw new Error(`future creation timestamp for pull request ${pull.number}`);
      }
      return {
        number: pull.number,
        url: pull.html_url,
        createdAt: pull.created_at,
        ageDays: Math.max(0, Math.floor((now - created) / MS_PER_DAY)),
      };
    })
    .sort((a, b) => b.ageDays - a.ageDays || a.number - b.number);
  const overdue = waiting.filter((pull) => pull.ageDays > maxOpenDays);
  return { healthy: overdue.length === 0, maxOpenDays, waiting, overdue };
}

// Tells the owner what kind of review is waiting. It goes by file names
// alone: it is a description for the alarm, not a merge decision, and it does
// not say that every provider was verified. scripts/refresh-merge.mjs makes
// that judgement.
export function describeChange(files) {
  if (!Array.isArray(files) || files.length === 0) return "changed files unknown";
  return files.every((file) => METADATA_FILE.test(file.filename))
    ? "only metadata files changed, no price table in the diff"
    : "price tables changed, review the numbers";
}

export function fetchRefreshDelivery({ repository, defaultBranch, api, now }) {
  if (!repository || !defaultBranch) throw new Error("repository and default branch are required");
  const owner = repository.split("/")[0];
  const pulls = api(
    `repos/${repository}/pulls?state=open&head=${encodeURIComponent(`${owner}:${REFRESH_BRANCH}`)}` +
      `&base=${encodeURIComponent(defaultBranch)}&per_page=100`,
  );
  const decision = deliveryDecision(pulls, { repository, defaultBranch, now });
  for (const pull of decision.waiting) {
    pull.change = describeChange(
      api(`repos/${repository}/pulls/${pull.number}/files?per_page=100`),
    );
  }
  return decision;
}

export function formatDelivery(decision) {
  if (decision.waiting.length === 0) return ["No pricing refresh pull request is waiting."];
  return decision.waiting.map((pull) =>
    pull.ageDays > decision.maxOpenDays
      ? `Pricing refresh #${pull.number} has waited ${pull.ageDays}d to be merged (limit ${decision.maxOpenDays}d): ` +
        `${pull.change}. Merge it, or close it if it is wrong: ${pull.url}`
      : `Pricing refresh #${pull.number} has been open ${pull.ageDays}d (limit ${decision.maxOpenDays}d): ` +
        `${pull.change}. ${pull.url}`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const decision = fetchRefreshDelivery({
      repository: process.env.GITHUB_REPOSITORY,
      defaultBranch: process.env.DEFAULT_BRANCH,
      api: (path) =>
        JSON.parse(
          execFileSync("gh", ["api", "--method", "GET", path], {
            encoding: "utf8",
            maxBuffer: 16 * 1024 * 1024,
          }),
        ),
    });
    console.log(formatDelivery(decision).join("\n"));
    process.exitCode = decision.healthy ? 0 : 1;
  } catch (err) {
    // Unknown is not healthy: report it as its own state instead of a pass.
    console.log(
      `could not determine pricing refresh delivery: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exitCode = 2;
  }
}
