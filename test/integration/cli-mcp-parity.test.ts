import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Runs the two built executables against one synthetic inventory and one
// synthetic rates file. Nothing here reaches a provider: CLOUDCOST_OFFLINE is
// set for every child process.

const CLI = resolve("dist/cli.js");
const SERVER = resolve("dist/index.js");
const TOOLS = [
  "analyze_plan",
  "analyze_terraform",
  "check_cost_budget",
  "compare_actual",
  "compare_providers",
  "detect_anomalies",
  "estimate_cost",
  "get_equivalents",
  "get_pricing",
  "optimize_cost",
  "price_trends",
  "what_if",
];
const MAIN_TF = [
  'provider "aws" {',
  '  region = "us-east-1"',
  "}",
  'resource "aws_instance" "web" {',
  '  instance_type = "t3.micro"',
  "  root_block_device {",
  '    volume_type = "gp3"',
  "    volume_size = 20",
  "  }",
  "}",
  'resource "aws_db_instance" "db" {',
  '  instance_class    = "db.t3.micro"',
  '  engine            = "mysql"',
  "  allocated_storage = 10",
  "}",
  'resource "aws_s3_bucket" "assets" {}',
  'resource "aws_nat_gateway" "nat" {}',
  'resource "aws_lb" "front" {',
  '  load_balancer_type = "application"',
  "}",
  'resource "aws_eks_cluster" "k8s" {}',
  "",
].join("\n");
const aws = (service: string, sku: string, unit: string, price: number, variant?: string) => ({
  provider: "aws",
  region: "us-east-1",
  service,
  sku,
  unit,
  price,
  ...(variant ? { variant } : {}),
});
const RATES = [
  aws("compute", "t3.micro", "Hrs", 7),
  aws("compute", "t3.small", "Hrs", 9),
  aws("storage", "gp3", "GB-Mo", 0.5),
  aws("storage", "STANDARD", "GB-Mo", 0.25),
  aws("database", "db.t3.micro", "Hrs", 3, "mysql"),
  aws("nat-gateway", "nat", "Hrs", 2),
  aws("load-balancer", "application", "Hrs", 1),
  aws("kubernetes", "standard", "Hrs", 0.5),
  aws("component", "EGRESS_GB", "USD", 0.125),
  aws("component", "NAT_DATA_GB", "USD", 0.25),
];
// 7*730 + 0.5*20, 3*730 + 0.5*10, 0.25*100, 2*730 + 0.25*100, 730, 365, 0.125*100
const EXPECTED_MONTHLY = 5120 + 2195 + 25 + 1485 + 730 + 365 + 12.5;
const SECRET = "synthetic-secret-do-not-print";

let dir: string;
let env: NodeJS.ProcessEnv;
const ratesFile = (name: string, rates: object[], ageDays = 0, extra: object = {}) => {
  const file = join(dir, name);
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      currency: "USD",
      as_of: new Date(Date.now() - ageDays * 86_400_000).toISOString(),
      rates,
      ...extra,
    }),
  );
  return file;
};
function cli(args: string[], overrides: NodeJS.ProcessEnv = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: dir,
    env: { ...env, ...overrides },
    encoding: "utf8",
    timeout: 60_000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}
// Parsed CLI or tool output. Each assertion states the shape it relies on.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
async function withServer<T>(
  overrides: NodeJS.ProcessEnv,
  run: (
    call: (name: string, args: object) => Promise<{ isError: boolean; body: Json }>,
    client: Client,
  ) => Promise<T>,
) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    cwd: dir,
    env: { ...env, ...overrides } as Record<string, string>,
    stderr: "pipe",
  });
  const client = new Client({ name: "parity", version: "1.0.0" });
  const protocolErrors: unknown[] = [];
  client.onerror = (error) => protocolErrors.push(error);
  try {
    await client.connect(transport);
    const result = await run(async (name, args) => {
      const response = await client.callTool({ name, arguments: args as Record<string, unknown> });
      const content = response.content as { type: string; text: string }[];
      expect(content).toHaveLength(1);
      expect(content[0].type).toBe("text");
      return { isError: response.isError === true, body: JSON.parse(content[0].text) };
    }, client);
    expect(protocolErrors).toEqual([]);
    return result;
  } finally {
    await client.close();
  }
}
/** Drops clock-derived fields so two runs of the same calculation compare equal. */
function stable(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value, (key, v) =>
      ["generated_at", "retrieved_at", "age_days"].includes(key) ? undefined : v,
    ),
  );
}
const files = () => [{ path: join(dir, "main.tf"), content: MAIN_TF }];

beforeAll(() => {
  expect(existsSync(CLI) && existsSync(SERVER), "run npm run build first").toBe(true);
  dir = realpathSync(mkdtempSync(join(tmpdir(), "cloudcost-parity-")));
  writeFileSync(join(dir, "main.tf"), MAIN_TF);
  writeFileSync(
    join(dir, "changes.json"),
    JSON.stringify([
      { resource_id: "aws_instance.web", attribute: "instance_type", new_value: "t3.small" },
    ]),
  );
  env = {
    PATH: process.env.PATH,
    HOME: dir,
    CLOUDCOST_OFFLINE: "true",
    CLOUDCOST_LOG_LEVEL: "info",
    CLOUDCOST_RATES_FILE: ratesFile("rates.json", RATES),
    CLOUDCOST_CACHE_PATH: join(dir, "legacy-cache.db"),
    GCP_PRICING_API_KEY: SECRET,
  };
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("cloudcost CLI contract", () => {
  it("keeps all five commands and prints help with status 0", () => {
    const help = cli(["--help"]);
    expect(help.status).toBe(0);
    for (const command of ["analyze", "estimate", "compare", "optimize", "what-if"])
      expect(help.stdout).toContain("cloudcost " + command);
    expect(cli([]).status).toBe(1);
    expect(cli(["frobnicate", "."]).status).toBe(1);
    expect(cli(["estimate"]).status).toBe(1);
    const bad = cli(["estimate", ".", "--provider", "oracle"]);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toMatch(/Invalid --provider/);
    const missing = cli(["estimate", "no-such-dir"]);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toMatch(/Path not found/);
  });

  it("estimates a complete inventory with status 0 and the expected arithmetic", () => {
    const result = cli(["estimate", ".", "--provider", "aws", "--json"]);
    expect(result.status).toBe(0);
    const body = JSON.parse(result.stdout);
    expect(body.coverage).toMatchObject({ complete: true, priced: 7, requested: 7, missing: [] });
    expect(body.total_monthly).toBe(EXPECTED_MONTHLY);
    expect(body.total_yearly).toBe(EXPECTED_MONTHLY * 12);
    expect(body.estimated_egress_monthly).toBe(12.5);
    expect(body.pricing_metadata).toMatchObject({ source: "local", staleness: "fresh" });
    expect(body.warnings.join(" ")).toMatch(/synthetic estimate of 100 GB\/month internet egress/);
    // The human form is the same result as text.
    const human = cli(["estimate", ".", "--provider", "aws"]);
    expect(human.status).toBe(0);
    expect(JSON.parse(human.stdout).total_monthly).toBe(EXPECTED_MONTHLY);
  });

  it("exits 2 with known subtotals, no total and no ranking when a rate is missing", () => {
    const partial = ratesFile(
      "partial.json",
      RATES.filter((row) => row.sku !== "EGRESS_GB"),
    );
    const result = cli(["estimate", ".", "--provider", "aws", "--json"], {
      CLOUDCOST_RATES_FILE: partial,
    });
    expect(result.status).toBe(2);
    const body = JSON.parse(result.stdout);
    expect(body.total_monthly).toBeNull();
    expect(body.total_yearly).toBeNull();
    expect(body.known_monthly).toBe(EXPECTED_MONTHLY - 12.5);
    expect(body.coverage.complete).toBe(false);
    expect(body.coverage.missing).toHaveLength(1);
    expect(body.coverage.missing[0].reason).toMatch(
      /Supply aws\/us-east-1\/component\/EGRESS_GB\//,
    );
    expect(body.coverage.missing[0].reason).toMatch(/CLOUDCOST_OFFLINE is set/);

    // AWS is fully rated and Azure has no rates at all: no format may rank them.
    const compare = (format: string) => {
      const result = cli(["compare", ".", "--providers", "aws,azure", "--format", format]);
      expect(result.status, format).toBe(2);
      return result.stdout;
    };
    const markdown = compare("markdown");
    expect(markdown).toMatch(/> azure USD INCOMPLETE - supply missing rates/);
    expect(markdown).toContain("| Azure | Incomplete | Incomplete | N/A |");
    expect(markdown).not.toMatch(/cheaper|more expensive|Savings Potential/);
    const csv = compare("csv");
    expect(csv).toMatch(/# azure USD INCOMPLETE/);
    const rows = csv
      .split("\n")
      .filter((line) => line && !line.startsWith("#"))
      .slice(1);
    expect(rows.length).toBe(6);
    for (const row of rows) expect(row.endsWith(",N/A,N/A")).toBe(true);
    expect(compare("focus")).toContain("incomplete - check local rates and parser warnings");
    const json = JSON.parse(compare("json"));
    expect(json.savings_summary).toEqual([]);
    const azure = json.comparisons.find((b: Json) => b.provider === "azure");
    expect(azure.total_monthly).toBeNull();
    expect(azure.known_monthly).toBe(0);
    expect(azure.coverage.missing.length).toBeGreaterThan(0);
    const summary = JSON.parse(cli(["compare", ".", "--providers", "aws,azure", "--json"]).stdout);
    expect(summary.coverage.complete).toBe(false);
    expect(summary.comparison.savings_summary).toEqual([]);
    expect(
      summary.comparison.providers.find((p: Json) => p.provider === "azure").total_monthly,
    ).toBeNull();
    expect(summary.comparison.providers.find((p: Json) => p.provider === "aws").total_monthly).toBe(
      EXPECTED_MONTHLY,
    );
  });

  it("compares in all four formats with status 0 when coverage is complete", () => {
    for (const format of ["markdown", "json", "csv", "focus"]) {
      const result = cli(["compare", ".", "--providers", "aws", "--format", format]);
      expect(result.status, format + result.stderr).toBe(0);
      expect(result.stdout.length, format).toBeGreaterThan(50);
    }
    expect(cli(["compare", ".", "--providers", "aws", "--format", "markdown"]).stdout).toMatch(
      /# Cloud Cost Comparison Report/,
    );
    expect(
      JSON.parse(cli(["compare", ".", "--providers", "aws", "--format", "json"]).stdout),
    ).toBeTypeOf("object");
  });

  it("converts currency while keeping the original USD figures", () => {
    const body = JSON.parse(
      cli(["estimate", ".", "--provider", "aws", "--currency", "EUR", "--json"]).stdout,
    );
    expect(body.currency).toBe("EUR");
    expect(body.original_usd.total_monthly).toBe(EXPECTED_MONTHLY);
    expect(body.total_monthly).not.toBe(EXPECTED_MONTHLY);
  });

  it("fails closed on a malformed, stale or unreadable rates file and never calls it free", () => {
    const cases: [string, string][] = [
      ["garbage.json", "{not json"],
      [
        "wrong-version.json",
        JSON.stringify({
          version: 2,
          currency: "USD",
          as_of: new Date().toISOString(),
          rates: RATES,
        }),
      ],
      [
        "extra-key.json",
        JSON.stringify({
          version: 1,
          currency: "USD",
          as_of: new Date().toISOString(),
          rates: RATES,
          note: "x",
        }),
      ],
      [
        "negative.json",
        JSON.stringify({
          version: 1,
          currency: "USD",
          as_of: new Date().toISOString(),
          rates: [{ ...RATES[0], price: -1 }],
        }),
      ],
      [
        "duplicate.json",
        JSON.stringify({
          version: 1,
          currency: "USD",
          as_of: new Date().toISOString(),
          rates: [RATES[0], RATES[0]],
        }),
      ],
      [
        "bad-unit.json",
        JSON.stringify({
          version: 1,
          currency: "USD",
          as_of: new Date().toISOString(),
          rates: [{ ...RATES[0], unit: "GB-Mo" }],
        }),
      ],
    ];
    for (const [name, content] of cases) {
      writeFileSync(join(dir, name), content);
      const result = cli(["estimate", ".", "--provider", "aws", "--json"], {
        CLOUDCOST_RATES_FILE: join(dir, name),
      });
      expect(result.status, name).toBe(2);
      const body = JSON.parse(result.stdout);
      expect(body.total_monthly, name).toBeNull();
      expect(body.coverage.priced, name).toBe(0);
      expect(JSON.stringify(body.coverage.missing), name).toMatch(/Invalid CLOUDCOST_RATES_FILE/);
    }
    const absent = cli(["estimate", ".", "--provider", "aws", "--json"], {
      CLOUDCOST_RATES_FILE: join(dir, "absent.json"),
    });
    expect(absent.status).toBe(2);
    expect(absent.stdout).toMatch(/Invalid CLOUDCOST_RATES_FILE/);
    const stale = cli(["estimate", ".", "--provider", "aws", "--json"], {
      CLOUDCOST_RATES_FILE: ratesFile("stale.json", RATES, 46),
    });
    expect(stale.status).toBe(2);
    expect(stale.stdout).toMatch(/Local rates expired/);
    const none = cli(["estimate", ".", "--provider", "aws", "--json"], {
      CLOUDCOST_RATES_FILE: "",
    });
    expect(none.status).toBe(2);
    expect(JSON.parse(none.stdout).coverage.priced).toBe(0);
  });

  it("labels aging rates without blocking them", () => {
    const body = JSON.parse(
      cli(["estimate", ".", "--provider", "aws", "--json"], {
        CLOUDCOST_RATES_FILE: ratesFile("aging.json", RATES, 20),
      }).stdout,
    );
    expect(body.total_monthly).toBe(EXPECTED_MONTHLY);
    expect(body.pricing_metadata.staleness).toBe("aging");
  });

  it("asks for a key instead of calling Google when live GCP is allowed without one", () => {
    const result = cli(["estimate", ".", "--provider", "gcp", "--json"], {
      CLOUDCOST_OFFLINE: "",
      CLOUDCOST_LIVE: "gcp",
      GCP_PRICING_API_KEY: "",
    });
    expect(result.status).toBe(2);
    expect(result.stdout).toMatch(/GCP_PRICING_API_KEY/);
  });

  it("runs optimize and what-if and rejects a what-if without changes", () => {
    const optimize = cli(["optimize", ".", "--providers", "aws", "--json"]);
    expect(optimize.status, optimize.stderr).toBe(0);
    expect(JSON.parse(optimize.stdout)).toHaveProperty("recommendations");
    const whatIf = cli([
      "what-if",
      ".",
      "--changes",
      "changes.json",
      "--provider",
      "aws",
      "--json",
    ]);
    expect(whatIf.status, whatIf.stderr).toBe(0);
    expect(JSON.parse(whatIf.stdout).total_delta_monthly).toBe((9 - 7) * 730);
    const missing = cli(["what-if", ".", "--provider", "aws"]);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toMatch(/requires --changes/);
  });

  it("never prints the configured key and never opens the legacy cache", () => {
    // The key value turns up where a user could plausibly paste it: a file
    // name, a resource attribute and, through those, error text and logs.
    const planted = join(dir, SECRET + ".tf");
    writeFileSync(
      planted,
      'resource "aws_instance" "x" {\n  instance_type = "' + SECRET + '"\n}\n',
    );
    try {
      for (const args of [
        ["analyze", ".", "--json"],
        ["analyze", "."],
        ["estimate", ".", "--provider", "aws", "--json"],
        ["compare", ".", "--providers", "aws"],
        ["estimate", SECRET + "-missing-dir"],
        [SECRET, "."],
      ]) {
        const result = cli(args, { CLOUDCOST_LOG_LEVEL: "debug" });
        expect(result.stdout + result.stderr, args.join(" ")).not.toContain(SECRET);
      }
      const analyzed = cli(["analyze", ".", "--json"]);
      expect(analyzed.status).toBe(0);
      expect(analyzed.stdout).toContain("[redacted]");
    } finally {
      rmSync(planted);
    }
    expect(existsSync(join(dir, "legacy-cache.db"))).toBe(false);
    expect(existsSync(join(dir, ".cloudcost"))).toBe(false);
  });
});

describe("cloudcost-mcp contract and parity with the CLI", () => {
  it("lists the twelve stable tools as read-only", async () => {
    await withServer({}, async (_call, client) => {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name).sort()).toEqual(TOOLS);
      expect(tools.every((tool) => tool.annotations?.readOnlyHint === true)).toBe(true);
    });
  });

  it("returns the same estimate, comparison, optimization and what-if as the CLI", async () => {
    await withServer({}, async (call) => {
      const estimate = await call("estimate_cost", { files: files(), provider: "aws" });
      expect(estimate.isError).toBe(false);
      expect(estimate.body.total_monthly).toBe(EXPECTED_MONTHLY);
      expect(stable(estimate.body)).toEqual(
        stable(JSON.parse(cli(["estimate", ".", "--provider", "aws", "--json"]).stdout)),
      );
      for (const format of ["markdown", "csv", "focus"]) {
        const compared = await call("compare_providers", {
          files: files(),
          providers: ["aws"],
          format,
        });
        const fromCli = JSON.parse(
          cli(["compare", ".", "--providers", "aws", "--format", format, "--json"]).stdout,
        );
        expect(stable({ ...compared.body, report: undefined }), format).toEqual(
          stable({ ...fromCli, report: undefined }),
        );
        // Reports differ only in their embedded generation time.
        const strip = (report: string) => report.replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, "<time>");
        expect(strip(compared.body.report), format).toBe(strip(fromCli.report));
      }
      const optimized = await call("optimize_cost", { files: files(), providers: ["aws"] });
      expect(stable(optimized.body)).toEqual(
        stable(JSON.parse(cli(["optimize", ".", "--providers", "aws", "--json"]).stdout)),
      );
      const changed = await call("what_if", {
        files: files(),
        provider: "aws",
        changes: [
          { resource_id: "aws_instance.web", attribute: "instance_type", new_value: "t3.small" },
        ],
      });
      expect(stable(changed.body)).toEqual(
        stable(
          JSON.parse(
            cli(["what-if", ".", "--changes", "changes.json", "--provider", "aws", "--json"])
              .stdout,
          ),
        ),
      );
    });
  });

  it("returns the same partial result as the CLI and blocks the budget on missing evidence", async () => {
    const partial = ratesFile(
      "partial-mcp.json",
      RATES.filter((row) => row.sku !== "EGRESS_GB"),
    );
    await withServer({ CLOUDCOST_RATES_FILE: partial }, async (call) => {
      const estimate = await call("estimate_cost", { files: files(), provider: "aws" });
      const fromCli = cli(["estimate", ".", "--provider", "aws", "--json"], {
        CLOUDCOST_RATES_FILE: partial,
      });
      expect(fromCli.status).toBe(2);
      expect(stable(estimate.body)).toEqual(stable(JSON.parse(fromCli.stdout)));
      expect(estimate.body.total_monthly).toBeNull();
      const budget = await call("check_cost_budget", {
        files: files(),
        provider: "aws",
        max_monthly: 1_000_000,
      });
      expect(budget.isError).toBe(true);
      expect(budget.body).toMatchObject({ verdict: "block", error: "incomplete_coverage" });
    });
  });

  it("allows, warns and blocks on complete evidence, and treats a zero total as a real total", async () => {
    await withServer({}, async (call) => {
      const verdict = async (max_monthly: number) =>
        (await call("check_cost_budget", { files: files(), provider: "aws", max_monthly })).body
          .verdict;
      expect(await verdict(EXPECTED_MONTHLY * 2)).toBe("allow");
      expect(await verdict(EXPECTED_MONTHLY * 1.1)).toBe("warn");
      expect(await verdict(EXPECTED_MONTHLY / 2)).toBe("block");
    });
    const free = ratesFile(
      "zero.json",
      RATES.map((row) => ({ ...row, price: 0 })),
    );
    await withServer({ CLOUDCOST_RATES_FILE: free }, async (call) => {
      const estimate = await call("estimate_cost", { files: files(), provider: "aws" });
      expect(estimate.body.coverage.complete).toBe(true);
      expect(estimate.body.total_monthly).toBe(0);
      const budget = await call("check_cost_budget", {
        files: files(),
        provider: "aws",
        max_monthly: 10,
      });
      expect(budget.body.verdict).toBe("allow");
    });
  });

  it("rejects invalid arguments and unknown tools as tool errors, not crashes", async () => {
    await withServer({}, async (call, client) => {
      const invalid = await client.callTool({
        name: "get_pricing",
        arguments: { provider: "invalid" },
      });
      expect(invalid.isError).toBe(true);
      const unknown = await client.callTool({ name: "no_such_tool", arguments: {} }).then(
        (result) => result.isError === true,
        () => true,
      );
      expect(unknown).toBe(true);
      const empty = await call("estimate_cost", { files: [], provider: "aws" }).catch(() => null);
      expect(empty === null || empty.isError || empty.body.total_monthly === null).toBe(true);
      // The server is still answering after the failures.
      const after = await call("estimate_cost", { files: files(), provider: "aws" });
      expect(after.body.total_monthly).toBe(EXPECTED_MONTHLY);
    });
  });

  it("returns only operator rows from get_pricing and reports missing rows without an error", async () => {
    await withServer({}, async (call) => {
      const found = await call("get_pricing", {
        provider: "aws",
        service: "compute",
        resource_type: "t3.micro",
        region: "us-east-1",
      });
      expect(found.body.price).toMatchObject({ price_per_unit: 7, unit: "Hrs", currency: "USD" });
      expect(found.body.price.attributes.pricing_source).toBe("local");
      const absent = await call("get_pricing", {
        provider: "azure",
        service: "compute",
        resource_type: "Standard_B1s",
        region: "eastus",
      });
      expect(absent.isError).toBe(false);
      expect(absent.body).toMatchObject({ price: null, coverage: { complete: false } });
      expect(found.body.price.attributes.pricing_source).toBe("local");
      const trends = await call("price_trends", {
        provider: "aws",
        service: "compute",
        resource_type: "t3.micro",
        region: "us-east-1",
      });
      expect(trends.body).toMatchObject({
        current_price: null,
        price_history: [],
        data_points: 0,
        warning: "History disabled. Legacy caches are ignored.",
      });
    });
  });

  it("keeps stdout pure JSON-RPC and sends logs to stderr, with the key redacted", async () => {
    const child = spawn(process.execPath, [SERVER], {
      cwd: dir,
      env: { ...env, CLOUDCOST_LOG_LEVEL: "debug" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const send = (message: object) => child.stdin.write(JSON.stringify(message) + "\n");
    const reply = (id: number) =>
      new Promise<Json>((resolvePromise, reject) => {
        const timer = setTimeout(
          () => reject(new Error("no reply for " + id + ": " + stderr)),
          20_000,
        );
        const poll = setInterval(() => {
          const line = stdout.split("\n").find((l) => l.includes('"id":' + id));
          if (!line) return;
          clearInterval(poll);
          clearTimeout(timer);
          resolvePromise(JSON.parse(line));
        }, 20);
      });
    try {
      send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: LATEST_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "raw", version: "1.0.0" },
        },
      });
      const init = await reply(1);
      expect(init.result.serverInfo.name).toBe("cloudcost-mcp");
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
      send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
      expect((await reply(2)).result.tools).toHaveLength(12);
      send({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "estimate_cost",
          arguments: { files: [{ path: SECRET + ".tf", content: MAIN_TF }], provider: "aws" },
        },
      });
      const called = await reply(3);
      expect(JSON.parse(called.result.content[0].text).total_monthly).toBe(EXPECTED_MONTHLY);
      send({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "no_such_tool", arguments: {} },
      });
      await reply(4);
    } finally {
      child.kill("SIGTERM");
      await new Promise((done) => child.once("exit", done));
    }
    const lines = stdout.split("\n").filter(Boolean);
    expect(lines.length).toBeGreaterThanOrEqual(4);
    for (const line of lines) expect(JSON.parse(line).jsonrpc).toBe("2.0");
    expect(stderr).toMatch(/Starting CloudCost MCP server/);
    expect(stdout + stderr).not.toContain(SECRET);
    expect(child.exitCode).toBe(0);
  });
});
