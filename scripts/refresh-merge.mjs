import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fetchLatestRefreshRun } from "./latest-refresh-run.mjs";
import { REFRESH_BRANCH } from "./refresh-delivery.mjs";

// Merges the weekly pricing refresh pull request without a human, but only
// when it changes nothing a human would need to judge.
//
// The refresh re-reads every price from the provider and, most weeks, finds
// them unchanged: the pull request then touches only the three metadata.json
// files, moving verification dates, retrieval times and source hashes. That
// pull request waited for a manual merge every week, and twice (September and
// October to December 2026) nobody merged it until the 21-day freshness gate
// had been failing for weeks.
//
// This controller decides from facts read through the API at pinned commits.
// It never checks out or runs the pull request's content, and it merges
// through the ordinary protected merge with the head it evaluated, so branch
// protection still has the last word. A pull request that changes a price
// table, comes from a partial refresh, or fails any check below is left for
// its owner; Health's delivery check names it after eight days.

export const METADATA_FILES = [
  "data/aws-pricing/metadata.json",
  "data/azure-pricing/metadata.json",
  "data/gcp-pricing/metadata.json",
];

// The only values a refresh that found no price change is allowed to move.
// Everything else in a metadata file (policy, curated exclusions, generator
// inputs, source list, bundled price count, currency) must be identical.
const TOP_MUTABLE = new Set(["last_updated", "last_verified", "verified_at", "generated_at"]);
const SOURCE_MUTABLE = new Set(["retrieved_at", "sha256", "source_vintage", "pages", "sku_count"]);

// One refresh commit plus at most two catch-up merges of the default branch.
// Beyond that the pull request waits for the next weekly refresh to rebuild it.
export const MAX_COMMITS = 3;

const MAX_FILE_BYTES = 1024 * 1024;
const CLOCK_SKEW_MS = 5 * 60 * 1000;
const MS_PER_DAY = 86_400_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const SHA256 = /^[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sameKeys = (a, b) => same(Object.keys(a), Object.keys(b));

function dayMs(value) {
  if (typeof value !== "string" || !DAY.test(value)) return NaN;
  const at = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === value ? at : NaN;
}

// Date.parse rolls an impossible instant forward ("2026-02-30T10:00:00Z" becomes
// March 2), so the day part has to survive the round trip as well.
function instantMs(value) {
  if (typeof value !== "string" || !INSTANT.test(value)) return NaN;
  const at = Date.parse(value);
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === value.slice(0, 10)
    ? at
    : NaN;
}

// Compares one metadata.json before and after. Returns every reason the change
// is more than a re-verification; an empty list means it is exactly that.
export function metadataChangeProblems(base, head, { now = Date.now() } = {}) {
  const problems = [];
  if (!isObject(base) || !isObject(head)) return ["metadata is not a JSON object"];
  if (!sameKeys(base, head)) problems.push("top-level keys were added, removed or reordered");
  for (const key of Object.keys(base)) {
    if (key === "sources" || TOP_MUTABLE.has(key)) continue;
    if (!same(base[key], head[key])) problems.push(`${key} changed`);
  }

  const latest = now + CLOCK_SKEW_MS;
  const verified = dayMs(head.last_verified);
  const updated = dayMs(head.last_updated);
  const verifiedAt = instantMs(head.verified_at);
  if (!Number.isFinite(verified)) problems.push("last_verified is not a calendar day");
  else {
    if (verified > latest) problems.push("last_verified is in the future");
    if (!(verified > dayMs(base.last_verified))) problems.push("last_verified does not advance");
  }
  if (!Number.isFinite(updated)) problems.push("last_updated is not a calendar day");
  else {
    if (updated > latest) problems.push("last_updated is in the future");
    if (!(updated >= dayMs(base.last_updated))) problems.push("last_updated moves backwards");
    if (Number.isFinite(verified) && updated > verified) {
      problems.push("last_updated is later than last_verified");
    }
  }
  // verified_at is written a few lines after last_verified by the same call, so
  // it falls on that day (or just past midnight).
  if (!Number.isFinite(verifiedAt)) problems.push("verified_at is not a UTC timestamp");
  else if (verifiedAt > latest) problems.push("verified_at is in the future");
  else if (
    Number.isFinite(verified) &&
    (verifiedAt < verified || verifiedAt >= verified + MS_PER_DAY + CLOCK_SKEW_MS)
  ) {
    problems.push("verified_at is not on the last_verified day");
  }
  if ("generated_at" in head) {
    const generated = instantMs(head.generated_at);
    if (!Number.isFinite(generated)) problems.push("generated_at is not a UTC timestamp");
    else if (generated > latest) problems.push("generated_at is in the future");
    else if (!(generated >= instantMs(base.generated_at))) {
      problems.push("generated_at moves backwards");
    } else if (Number.isFinite(verifiedAt) && generated > verifiedAt + CLOCK_SKEW_MS) {
      problems.push("generated_at is later than verified_at");
    }
  }

  if (!Array.isArray(base.sources) || !Array.isArray(head.sources)) {
    problems.push("sources is not a list");
  } else if (base.sources.length !== head.sources.length || head.sources.length === 0) {
    problems.push("the number of sources changed");
  } else {
    head.sources.forEach((source, index) => {
      const before = base.sources[index];
      const label = `sources[${index}]`;
      if (!isObject(source) || !isObject(before)) return problems.push(`${label} is not an object`);
      if (!sameKeys(before, source)) problems.push(`${label} keys changed`);
      for (const key of Object.keys(before)) {
        if (!SOURCE_MUTABLE.has(key) && !same(before[key], source[key])) {
          problems.push(`${label}.${key} changed`);
        }
      }
      const retrieved = instantMs(source.retrieved_at);
      if (!Number.isFinite(retrieved))
        problems.push(`${label}.retrieved_at is not a UTC timestamp`);
      else if (retrieved > latest) problems.push(`${label}.retrieved_at is in the future`);
      else if (!(retrieved > instantMs(before.retrieved_at))) {
        problems.push(`${label}.retrieved_at does not advance`);
      } else if (
        Number.isFinite(verifiedAt) &&
        (retrieved > verifiedAt + CLOCK_SKEW_MS || retrieved < verifiedAt - MS_PER_DAY)
      ) {
        // A receipt belongs to the verification that cites it: retrieved
        // before it was written, and in the same run.
        problems.push(`${label}.retrieved_at is not from the verified refresh`);
      }
      if (typeof source.sha256 !== "string" || !SHA256.test(source.sha256)) {
        problems.push(`${label}.sha256 is not a SHA-256 digest`);
      }
      if ("source_vintage" in source) {
        const vintage = instantMs(source.source_vintage);
        if (!Number.isFinite(vintage)) {
          problems.push(`${label}.source_vintage is not a UTC timestamp`);
        } else if (vintage > latest) problems.push(`${label}.source_vintage is in the future`);
      }
      for (const count of ["pages", "sku_count"]) {
        if (count in source && !(Number.isSafeInteger(source[count]) && source[count] > 0)) {
          problems.push(`${label}.${count} is not a positive integer`);
        }
      }
    });
  }
  return problems;
}

// Pure decision over facts already gathered. `action` is "merge", "update"
// (bring the branch up to date with the default branch, then wait for CI on
// the new head), or "none"; `reasons` says why it is not "merge".
export function mergeDecision(facts, { repository, defaultBranch, now = Date.now() }) {
  const { pulls, baseSha, comparison, contents, headCommit, headPush, ciRuns, refreshRun } = facts;
  const none = (...reasons) => ({ action: "none", reasons });
  if (!Array.isArray(pulls)) throw new Error("invalid pull request response");
  const open = pulls.filter((pull) => pull.state === "open" && pull.head?.ref === REFRESH_BRANCH);
  if (open.length === 0) return none("no pricing refresh pull request is open");
  if (open.length > 1) return none("more than one pricing refresh pull request is open");

  const pull = open[0];
  const headSha = pull.head?.sha;
  const identity = {
    number: pull.number,
    url: pull.html_url,
    headSha,
    baseSha,
    author: pull.user?.login,
  };
  const reasons = [];
  const need = (ok, reason) => ok || reasons.push(reason);

  need(
    COMMIT.test(String(headSha)) && COMMIT.test(String(baseSha)),
    "commit identities are missing",
  );
  need(pull.head?.repo?.full_name === repository, "the head branch is in another repository");
  need(
    pull.base?.repo?.full_name === repository && pull.base?.ref === defaultBranch,
    "the base is not the default branch",
  );
  need(pull.draft !== true, "the pull request is a draft");
  // The App that opens the pull request is also what makes its CI run. A pull
  // request raised with the workflow token, or pushed by a person, is someone
  // else's to merge. The apply step checks the login against the App it holds.
  need(
    pull.user?.type === "Bot" && pull.user?.login !== "github-actions[bot]",
    "the pull request was not opened by the pricing App",
  );
  need(Number.isSafeInteger(pull.commits) && pull.commits >= 1, "the commit count is unknown");
  // Who opened the pull request says nothing about who pushed its current
  // head. A commit's author and date are whatever the pusher wrote, so the
  // binding is the push itself: GitHub's record of the branch must show this
  // exact head arriving from the same identity that opened the pull request.
  need(
    headPush?.after === headSha && headPush?.ref === `refs/heads/${REFRESH_BRANCH}`,
    "the latest push to the refresh branch is not this head",
  );
  need(
    typeof headPush?.actor?.login === "string" && headPush.actor.login === pull.user?.login,
    "the head was not pushed by the App that opened the pull request",
  );

  // The pull request must come from a refresh that completed for every
  // provider. A partial refresh still opens one and ends in failure.
  need(
    refreshRun?.status === "completed" && refreshRun?.conclusion === "success",
    `the latest production refresh did not succeed (${refreshRun?.conclusion ?? refreshRun?.status ?? "none found"})`,
  );
  const committed = Date.parse(headCommit?.commit?.committer?.date);
  const refreshed = Date.parse(refreshRun?.createdAt);
  need(
    Number.isFinite(committed) && Number.isFinite(refreshed) && committed >= refreshed,
    "the head commit is older than the latest production refresh",
  );
  need(
    Number.isFinite(committed) && committed <= now + CLOCK_SKEW_MS,
    "the head commit is dated in the future",
  );

  // The whole difference from the default branch, not a sample of it.
  const files = comparison?.files;
  if (!Array.isArray(files) || files.length === 0 || files.length >= 300) {
    reasons.push("the changed files could not be listed completely");
  } else {
    for (const file of files) {
      if (!METADATA_FILES.includes(file.filename))
        reasons.push(`${file.filename} is not verification metadata`);
      else if (file.status !== "modified")
        reasons.push(`${file.filename} was ${file.status}, not modified`);
      else {
        const pair = contents?.[file.filename];
        if (!isObject(pair?.base) || !isObject(pair?.head)) {
          reasons.push(`${file.filename} could not be read as JSON at both commits`);
        } else {
          for (const problem of metadataChangeProblems(pair.base, pair.head, { now })) {
            reasons.push(`${file.filename}: ${problem}`);
          }
        }
      }
    }
  }
  // A refresh that completed re-verifies every provider on the same day, so
  // all three files move together. Fewer means some provider was not checked.
  if (Array.isArray(files)) {
    for (const path of METADATA_FILES) {
      need(
        files.some((file) => file.filename === path),
        `${path} was not re-verified`,
      );
    }
  }
  need(
    Number.isSafeInteger(comparison?.behind_by),
    "the comparison with the default branch is incomplete",
  );
  if (reasons.length > 0) return { action: "none", reasons, ...identity };

  if (comparison.behind_by > 0) {
    // Protection requires the branch to be current, and a merge cannot be
    // judged against a base it has not seen. Catch up, then decide again when
    // CI finishes on the new head.
    return pull.commits >= MAX_COMMITS
      ? {
          action: "none",
          reasons: [
            "the branch is behind and has already been updated twice; waiting for the next refresh",
          ],
          ...identity,
        }
      : {
          action: "update",
          reasons: [`the branch is ${comparison.behind_by} commit(s) behind ${defaultBranch}`],
          ...identity,
        };
  }

  // Protection checks this again at merge time. Asking first keeps a pull
  // request whose CI is still running from being reported as a failed merge.
  const runs = (Array.isArray(ciRuns) ? ciRuns : [])
    .filter(
      (run) =>
        run.head_sha === headSha &&
        run.event === "pull_request" &&
        run.path === ".github/workflows/ci.yml",
    )
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id);
  if (!(runs[0]?.status === "completed" && runs[0]?.conclusion === "success")) {
    return {
      action: "none",
      reasons: ["pull-request CI has not succeeded on this head"],
      ...identity,
    };
  }
  return { action: "merge", reasons: [], ...identity };
}

function decodeJson(entry) {
  if (!isObject(entry) || entry.type !== "file" || entry.encoding !== "base64") return null;
  if (!(Number.isSafeInteger(entry.size) && entry.size > 0 && entry.size <= MAX_FILE_BYTES))
    return null;
  try {
    return JSON.parse(Buffer.from(entry.content, "base64").toString("utf8"));
  } catch {
    return null;
  }
}

export function evaluate({ repository, defaultBranch, api, now = Date.now() }) {
  if (!repository || !defaultBranch) throw new Error("repository and default branch are required");
  const base = `repos/${repository}`;
  const owner = repository.split("/")[0];
  const pulls = api(
    `${base}/pulls?state=open&head=${encodeURIComponent(`${owner}:${REFRESH_BRANCH}`)}` +
      `&base=${encodeURIComponent(defaultBranch)}&per_page=100`,
  );
  const facts = { pulls };
  const listed = Array.isArray(pulls) && pulls.length === 1 ? pulls[0] : null;
  if (listed && COMMIT.test(String(listed.head?.sha))) {
    const headSha = listed.head.sha;
    // The list response omits the commit count; the single-pull response has it.
    facts.pulls = [api(`${base}/pulls/${listed.number}`)];
    if (facts.pulls[0].head?.sha !== headSha)
      throw new Error("the pull request head moved during evaluation");
    facts.baseSha = api(`${base}/git/ref/heads/${encodeURIComponent(defaultBranch)}`).object?.sha;
    facts.comparison = api(`${base}/compare/${facts.baseSha}...${headSha}?per_page=100`);
    facts.headCommit = api(`${base}/commits/${headSha}`);
    // Newest first. Only the most recent entry can vouch for the current head.
    const pushes = api(
      `${base}/activity?ref=${encodeURIComponent(`refs/heads/${REFRESH_BRANCH}`)}&per_page=1`,
    );
    facts.headPush = Array.isArray(pushes) ? pushes[0] : undefined;
    facts.ciRuns = api(
      `${base}/actions/workflows/ci.yml/runs?head_sha=${headSha}&event=pull_request&per_page=100`,
    ).workflow_runs;
    facts.refreshRun = fetchLatestRefreshRun({
      repository,
      branch: defaultBranch,
      api,
      now,
    }).selected[0];
    facts.contents = {};
    for (const file of Array.isArray(facts.comparison?.files) ? facts.comparison.files : []) {
      if (!METADATA_FILES.includes(file.filename)) continue;
      const read = (sha) => {
        try {
          return decodeJson(api(`${base}/contents/${file.filename}?ref=${sha}`));
        } catch {
          return null;
        }
      };
      facts.contents[file.filename] = { base: read(facts.baseSha), head: read(headSha) };
    }
  }
  return mergeDecision(facts, { repository, defaultBranch, now });
}

// The one place that changes anything. It refuses unless the pull request was
// opened by the same App whose token it is about to use, and it names the head
// it evaluated, so a push after evaluation makes GitHub reject the request.
export function apply({ decision, repository, appSlug, api }) {
  if (decision.action !== "merge" && decision.action !== "update")
    return { applied: false, reason: "nothing to do" };
  if (!appSlug || decision.author !== `${appSlug}[bot]`) {
    return {
      applied: false,
      reason: `the pull request author ${decision.author} is not ${appSlug || "the pricing App"}[bot]`,
    };
  }
  const pull = `repos/${repository}/pulls/${decision.number}`;
  if (decision.action === "update") {
    api(`${pull}/update-branch`, "PUT", { expected_head_sha: decision.headSha });
    return { applied: true, reason: "branch update requested" };
  }
  api(`${pull}/merge`, "PUT", {
    sha: decision.headSha,
    merge_method: "squash",
    commit_title: `chore(pricing): weekly fallback refresh (#${decision.number})`,
  });
  return { applied: true, reason: "merged" };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repository = process.env.GITHUB_REPOSITORY;
  // Second argument is an HTTP method, or `true` for a paginated GET (the
  // calling convention scripts/latest-refresh-run.mjs already uses).
  const api = (path, option = "GET", fields) => {
    const args = ["api", "--method", option === true ? "GET" : option];
    if (option === true) args.push("--paginate", "--slurp");
    for (const [key, value] of Object.entries(fields ?? {})) args.push("-f", `${key}=${value}`);
    const output = execFileSync("gh", [...args, path], {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    return output.trim() ? JSON.parse(output) : null;
  };
  // Reasons quote names taken from the pull request. Keep each on one
  // printable line so a crafted name cannot start a `::command::`, and break
  // up `##[`, the older command form the runner still finds anywhere in a line.
  const say = (text) => {
    const line = String(text)
      .replace(/[^\x20-\x7e]/g, "?")
      .replace(/##\[/g, "# #[");
    console.log(line);
    if (process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, line + "\n");
  };
  const mode = process.argv[2];
  if (mode === "evaluate") {
    const decision = evaluate({ repository, defaultBranch: process.env.DEFAULT_BRANCH, api });
    // Written before anything acts on it, so the evidence survives a failed merge.
    writeFileSync(
      "refresh-merge.json",
      JSON.stringify({ decision, applied: false }, null, 2) + "\n",
    );
    if (process.env.GITHUB_OUTPUT)
      appendFileSync(process.env.GITHUB_OUTPUT, `action=${decision.action}\n`);
    say(`Pricing refresh pull request: ${decision.url ?? "none"}; decision: ${decision.action}`);
    for (const reason of decision.reasons) say(`- ${reason}`);
  } else if (mode === "apply") {
    const receipt = JSON.parse(readFileSync("refresh-merge.json", "utf8"));
    const result = apply({
      decision: receipt.decision,
      repository,
      appSlug: process.env.APP_SLUG,
      api,
    });
    writeFileSync("refresh-merge.json", JSON.stringify({ ...receipt, ...result }, null, 2) + "\n");
    say(`${result.applied ? "Applied" : "Not applied"}: ${result.reason}`);
    if (!result.applied) process.exitCode = 1;
  } else {
    console.error("usage: refresh-merge.mjs evaluate|apply");
    process.exitCode = 2;
  }
}
