import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const workflowPath = ".github/workflows/refresh-pricing.yml";

// refresh-pricing.yml gives preview dispatches this run-name. A preview
// refreshes files on the runner and opens nothing, so its success must not
// stand in for the scheduled refresh: a green preview on the default branch
// would otherwise hide a failed production run for a week.
export const PREVIEW_RUN_TITLE = "Refresh Pricing (preview)";

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

export function selectLatestRefreshRun(runs, { branch, workflowId, now = Date.now() }) {
  if (!Array.isArray(runs) || !branch || !Number.isSafeInteger(workflowId)) {
    throw new Error("invalid refresh run scope or response");
  }
  // Every record is checked before any is set aside. A newer failed run with
  // no branch or workflow id would otherwise drop out of the list, and one
  // whose start time is "2026" would sort as January: either way the last
  // success would be reported as the latest firing.
  for (const run of runs) {
    if (
      typeof run?.head_branch !== "string" ||
      run.head_branch === "" ||
      !Number.isSafeInteger(run?.workflow_id) ||
      !Number.isSafeInteger(run?.id)
    ) {
      throw new Error(`refresh run record ${run?.id ?? "without an id"} cannot be identified`);
    }
    if (
      typeof run.created_at !== "string" ||
      !INSTANT.test(run.created_at) ||
      !Number.isFinite(Date.parse(run.created_at))
    ) {
      throw new Error(`invalid creation timestamp for refresh run ${run.id}`);
    }
  }
  const scoped = runs.filter(
    (run) =>
      run.head_branch === branch &&
      run.workflow_id === workflowId &&
      !(run.event === "workflow_dispatch" && run.display_title === PREVIEW_RUN_TITLE),
  );
  // Creation time describes the latest firing. updated_at can move an old
  // rerun ahead of a more recent failure and falsely certify the loop.
  scoped.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id);
  const latest = scoped[0];
  if (!latest) return [];
  if (Date.parse(latest.created_at) > now + 5 * 60 * 1000) {
    throw new Error(`future creation timestamp for refresh run ${latest.id}`);
  }
  return [
    {
      databaseId: latest.id,
      createdAt: latest.created_at,
      conclusion: latest.conclusion,
      headSha: latest.head_sha,
      // The merge controller ties a pull request to the exact attempt that
      // delivered it, and to the span of time that attempt could have written in.
      runAttempt: latest.run_attempt,
      status: latest.status,
      updatedAt: latest.updated_at,
      workflowId: latest.workflow_id,
    },
  ];
}

export function fetchLatestRefreshRun({ repository, branch, api, now }) {
  if (!repository || !branch) throw new Error("repository and branch are required");
  const base = `repos/${repository}/actions/workflows`;
  const workflow = api(`${base}/refresh-pricing.yml`);
  if (workflow.path !== workflowPath || workflow.state !== "active") {
    throw new Error("the current pricing refresh workflow is missing or disabled");
  }
  const pages = api(
    `${base}/${workflow.id}/runs?branch=${encodeURIComponent(branch)}&per_page=100`,
    true,
  );
  if (!Array.isArray(pages) || pages.some((page) => !Array.isArray(page.workflow_runs))) {
    throw new Error("invalid paginated refresh run response");
  }
  const runs = pages.flatMap((page) => page.workflow_runs);
  const selected = selectLatestRefreshRun(runs, { branch, workflowId: workflow.id, now });
  return { repository, branch, workflow, observedRuns: runs.length, selected };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const receipt = fetchLatestRefreshRun({
    repository: process.env.GITHUB_REPOSITORY,
    branch: process.env.GITHUB_REF_NAME,
    api: (path, paginate = false) =>
      JSON.parse(
        execFileSync(
          "gh",
          ["api", "--method", "GET", ...(paginate ? ["--paginate", "--slurp"] : []), path],
          { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
        ),
      ),
  });
  writeFileSync("refresh-liveness.json", JSON.stringify(receipt, null, 2) + "\n");
  console.error(
    `Refresh workflow ${receipt.workflow.id} (${receipt.workflow.path}), branch ${receipt.branch}; ${receipt.observedRuns} runs inspected by creation time.`,
  );
  console.log(JSON.stringify(receipt.selected));
}
