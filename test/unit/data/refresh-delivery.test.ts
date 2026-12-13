import { describe, expect, it, vi } from "vitest";
import {
  MAX_OPEN_DAYS,
  REFRESH_BRANCH,
  deliveryDecision,
  describeChange,
  fetchRefreshDelivery,
  formatDelivery,
} from "../../../scripts/refresh-delivery.mjs";

const DAY_MS = 86_400_000;
const now = Date.parse("2026-12-13T12:07:00Z");
const scope = { repository: "JadenRazo/CloudCostMCP", defaultBranch: "main", now };

function pull(number: number, ageMs: number, change: Record<string, unknown> = {}) {
  return {
    number,
    state: "open",
    html_url: `https://github.com/JadenRazo/CloudCostMCP/pull/${number}`,
    created_at: new Date(now - ageMs).toISOString(),
    head: { ref: REFRESH_BRANCH, repo: { full_name: "JadenRazo/CloudCostMCP" } },
    base: { ref: "main" },
    ...change,
  };
}

const metadataOnly = [
  { filename: "data/aws-pricing/metadata.json" },
  { filename: "data/azure-pricing/metadata.json" },
  { filename: "data/gcp-pricing/metadata.json" },
];

describe("refresh delivery decision", () => {
  it("is healthy when no refresh pull request is open", () => {
    expect(deliveryDecision([], scope)).toEqual({
      healthy: true,
      maxOpenDays: MAX_OPEN_DAYS,
      waiting: [],
      overdue: [],
    });
  });

  it("is healthy while the refresh pull request has been open 3 days", () => {
    const decision = deliveryDecision([pull(52, 3 * DAY_MS)], scope);
    expect(decision.healthy).toBe(true);
    expect(decision.overdue).toEqual([]);
    expect(decision.waiting).toEqual([
      {
        number: 52,
        url: "https://github.com/JadenRazo/CloudCostMCP/pull/52",
        createdAt: "2026-12-10T12:07:00.000Z",
        ageDays: 3,
      },
    ]);
  });

  it("allows exactly 8 days and fails at 9", () => {
    expect(MAX_OPEN_DAYS).toBe(8);
    const eight = deliveryDecision([pull(52, 8 * DAY_MS)], scope);
    expect(eight.healthy).toBe(true);
    expect(eight.waiting[0].ageDays).toBe(8);
    expect(eight.overdue).toEqual([]);

    const nine = deliveryDecision([pull(52, 9 * DAY_MS)], scope);
    expect(nine.healthy).toBe(false);
    expect(nine.overdue.map((p: { number: number }) => p.number)).toEqual([52]);
    expect(nine.overdue[0].ageDays).toBe(9);
  });

  it("counts whole days, so 8 days and 23 hours is still within the limit", () => {
    const decision = deliveryDecision([pull(52, 9 * DAY_MS - 3_600_000)], scope);
    expect(decision.waiting[0].ageDays).toBe(8);
    expect(decision.healthy).toBe(true);
  });

  it.each([
    ["a fork head", { head: { ref: REFRESH_BRANCH, repo: { full_name: "someone/CloudCostMCP" } } }],
    ["a deleted head repository", { head: { ref: REFRESH_BRANCH, repo: null } }],
    [
      "another head ref",
      { head: { ref: "dependabot/npm_and_yarn/security", repo: { full_name: scope.repository } } },
    ],
    ["another base", { base: { ref: "release" } }],
    ["a closed pull request", { state: "closed" }],
  ])("ignores %s however old it is", (_label, change) => {
    const decision = deliveryDecision([pull(52, 60 * DAY_MS, change)], scope);
    expect(decision).toMatchObject({ healthy: true, waiting: [], overdue: [] });
  });

  it("throws on an invalid creation timestamp instead of scoring it", () => {
    expect(() => deliveryDecision([pull(52, 0, { created_at: "not a date" })], scope)).toThrow(
      "invalid creation timestamp for pull request 52",
    );
    expect(() => deliveryDecision([pull(52, 0, { created_at: undefined })], scope)).toThrow(
      "invalid creation timestamp",
    );
  });

  it("throws on a creation timestamp in the future beyond clock skew", () => {
    expect(() => deliveryDecision([pull(52, -10 * 60 * 1000)], scope)).toThrow(
      "future creation timestamp for pull request 52",
    );
    expect(deliveryDecision([pull(52, -4 * 60 * 1000)], scope).waiting[0].ageDays).toBe(0);
  });

  it.each([
    ["an error object", { message: "Not Found" }],
    ["null", null],
    ["a string", "[]"],
  ])("throws on %s instead of an array of pull requests", (_label, response) => {
    expect(() => deliveryDecision(response, scope)).toThrow(
      "invalid refresh delivery scope or response",
    );
  });

  it("throws when the repository or default branch is missing", () => {
    expect(() => deliveryDecision([], { ...scope, repository: "" })).toThrow(
      "invalid refresh delivery scope or response",
    );
    expect(() => deliveryDecision([], { ...scope, defaultBranch: undefined })).toThrow(
      "invalid refresh delivery scope or response",
    );
  });

  it("orders waiting and overdue pull requests oldest first", () => {
    const decision = deliveryDecision(
      [pull(70, 2 * DAY_MS), pull(52, 12 * DAY_MS), pull(61, 9 * DAY_MS), pull(55, 12 * DAY_MS)],
      scope,
    );
    expect(decision.waiting.map((p: { number: number }) => p.number)).toEqual([52, 55, 61, 70]);
    expect(decision.overdue.map((p: { number: number }) => p.number)).toEqual([52, 55, 61]);
    expect(decision.healthy).toBe(false);
  });
});

describe("refresh change description", () => {
  it("reports only metadata files when every file is named as provider metadata", () => {
    expect(describeChange(metadataOnly)).toBe(
      "only metadata files changed, no price table in the diff",
    );
    expect(describeChange(metadataOnly.slice(2))).toBe(
      "only metadata files changed, no price table in the diff",
    );
  });

  it("goes by file names only and does not claim anything was verified", () => {
    // A removed metadata file is still only a metadata file by name. Whether a
    // change is a re-verification is for scripts/refresh-merge.mjs to judge.
    const removed = [{ filename: "data/aws-pricing/metadata.json", status: "removed" }];
    expect(describeChange(removed)).toBe("only metadata files changed, no price table in the diff");
    expect(describeChange(metadataOnly)).not.toMatch(/verif/i);
  });

  it.each([
    "data/gcp-pricing/compute-engine.json",
    "src/pricing/aws/fallback-data.ts",
    "src/pricing/azure/fallback-data.ts",
    "data/aws-pricing/extra/metadata.json",
    "data/other-pricing/metadata.json",
  ])("reports changed price tables when %s is in the diff", (filename) => {
    expect(describeChange([...metadataOnly, { filename }])).toBe(
      "price tables changed, review the numbers",
    );
    expect(describeChange([{ filename }])).toBe("price tables changed, review the numbers");
  });

  it("says the change is unknown for an empty or non-array file list", () => {
    expect(describeChange([])).toBe("changed files unknown");
    expect(describeChange({ message: "Not Found" })).toBe("changed files unknown");
    expect(describeChange(undefined)).toBe("changed files unknown");
  });
});

describe("refresh delivery API handoff", () => {
  it("queries open refresh pull requests by owner:branch head and base, then each file list", () => {
    const api = vi
      .fn()
      .mockReturnValueOnce([pull(52, 10 * DAY_MS)])
      .mockReturnValueOnce(metadataOnly);
    const decision = fetchRefreshDelivery({ ...scope, api });
    expect(api.mock.calls).toEqual([
      [
        "repos/JadenRazo/CloudCostMCP/pulls?state=open&head=JadenRazo%3Abot%2Fpricing-refresh&base=main&per_page=100",
      ],
      ["repos/JadenRazo/CloudCostMCP/pulls/52/files?per_page=100"],
    ]);
    expect(decision.healthy).toBe(false);
    expect(decision.waiting[0]).toMatchObject({
      number: 52,
      ageDays: 10,
      change: "only metadata files changed, no price table in the diff",
    });
    expect(decision.overdue[0].change).toBe(
      "only metadata files changed, no price table in the diff",
    );
  });

  it("encodes the base branch and skips the file query when nothing is waiting", () => {
    const api = vi.fn().mockReturnValueOnce([]);
    const decision = fetchRefreshDelivery({ ...scope, defaultBranch: "release/2.x", api });
    expect(api.mock.calls).toEqual([
      [
        "repos/JadenRazo/CloudCostMCP/pulls?state=open&head=JadenRazo%3Abot%2Fpricing-refresh&base=release%2F2.x&per_page=100",
      ],
    ]);
    expect(decision).toMatchObject({ healthy: true, waiting: [] });
  });

  it("fails closed without a scope or when the API fails", () => {
    const api = vi.fn();
    expect(() => fetchRefreshDelivery({ ...scope, repository: undefined, api })).toThrow(
      "repository and default branch are required",
    );
    expect(() => fetchRefreshDelivery({ ...scope, defaultBranch: "", api })).toThrow(
      "repository and default branch are required",
    );
    expect(api).not.toHaveBeenCalled();
    expect(() =>
      fetchRefreshDelivery({
        ...scope,
        api: () => {
          throw new Error("HTTP 403");
        },
      }),
    ).toThrow("HTTP 403");
    expect(() => fetchRefreshDelivery({ ...scope, api: () => ({ message: "Not Found" }) })).toThrow(
      "invalid refresh delivery scope or response",
    );
  });
});

describe("refresh delivery wording", () => {
  it("says nothing is waiting when there is no pull request", () => {
    expect(formatDelivery(deliveryDecision([], scope))).toEqual([
      "No pricing refresh pull request is waiting.",
    ]);
  });

  it("reports a waiting pull request with its age, limit, change and URL", () => {
    const api = vi
      .fn()
      .mockReturnValueOnce([pull(52, 3 * DAY_MS)])
      .mockReturnValueOnce(metadataOnly);
    expect(formatDelivery(fetchRefreshDelivery({ ...scope, api }))).toEqual([
      "Pricing refresh #52 has been open 3d (limit 8d): only metadata files changed, no price table in the diff. " +
        "https://github.com/JadenRazo/CloudCostMCP/pull/52",
    ]);
  });

  it("tells the owner to merge or close an overdue pull request and links it", () => {
    const api = vi
      .fn()
      .mockReturnValueOnce([pull(52, 9 * DAY_MS)])
      .mockReturnValueOnce([{ filename: "data/gcp-pricing/compute-engine.json" }]);
    expect(formatDelivery(fetchRefreshDelivery({ ...scope, api }))).toEqual([
      "Pricing refresh #52 has waited 9d to be merged (limit 8d): price tables changed, review the numbers. " +
        "Merge it, or close it if it is wrong: https://github.com/JadenRazo/CloudCostMCP/pull/52",
    ]);
  });
});
