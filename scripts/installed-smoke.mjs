import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const cwd = mkdtempSync(join(tmpdir(), "cloudcost-installed-"));
const env = {
  ...process.env,
  HOME: cwd,
  CLOUDCOST_OFFLINE: "true",
  CLOUDCOST_INCLUDE_DATA_TRANSFER: "false",
  CLOUDCOST_RATES_FILE: join(cwd, "synthetic.json"),
  CLOUDCOST_CACHE_PATH: join(cwd, "unused.db"),
  GCP_PRICING_API_KEY: "synthetic-secret-for-negative-test",
};
delete env.NODE_AUTH_TOKEN;
delete env.NPM_TOKEN;
function run(bin, args, status = 0) {
  const res = spawnSync(bin, args, { cwd, env, encoding: "utf8", timeout: 100000 });
  assert.equal(res.status, status, res.stderr);
  assert(![res.stdout, res.stderr].join("").includes(env.GCP_PRICING_API_KEY));
  return res.stdout;
}
const client = new Client({ name: "package-smoke", version: "1.0.0" });
try {
  writeFileSync(join(cwd, "package.json"), '{"private":true}');
  run(process.execPath, [
    process.env.npm_execpath,
    "install",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    process.argv[2],
  ]);
  const bin = (name) => join(cwd, "node_modules/.bin", name);
  const content =
    'provider "aws" { region = "us-east-1" }\nresource "aws_instance" "demo" { instance_type = "t3.micro" }\n';
  writeFileSync(join(cwd, "main.tf"), content);
  const args = ["estimate", "main.tf", "--provider", "aws", "--region", "us-east-1"];
  writeFileSync(
    env.CLOUDCOST_RATES_FILE,
    JSON.stringify({
      version: 1,
      as_of: new Date().toISOString(),
      currency: "USD",
      rates: [
        {
          provider: "aws",
          service: "compute",
          sku: "t3.micro",
          unit: "Hrs",
          price: 7,
          region: "us-east-1",
        },
      ],
    }),
  );
  const cli = JSON.parse(run(bin("cloudcost"), [...args, "--json"]));
  assert.equal(cli.total_monthly, 5110);
  assert.match(run(bin("cloudcost"), args), /5110/);
  assert.match(
    run(process.execPath, [
      process.env.npm_execpath,
      "exec",
      "--offline",
      "--",
      "cloudcost",
      "--help",
    ]),
    /Usage:/,
  );
  const human = run(bin("cloudcost"), ["compare", "main.tf", "--format", "markdown"], 2);
  assert.match(human, /# Cloud Cost Comparison Report/);
  assert.match(human, /INCOMPLETE/);
  const partial = JSON.parse(run(bin("cloudcost"), ["compare", "main.tf", "--json"], 2));
  assert.equal(partial.coverage.complete, false);
  assert.deepEqual(partial.comparison.savings_summary, []);
  const transport = new StdioClientTransport({
    command: bin("cloudcost-mcp"),
    cwd,
    env,
    stderr: "pipe",
  });
  let errors = "";
  transport.stderr?.on("data", (chunk) => {
    errors += chunk;
  });
  await client.connect(transport);
  assert.equal((await client.listTools()).tools.length, 12);
  async function call(name, provider) {
    const res = await client.callTool({
      name,
      arguments: { files: [{ path: "main.tf", content }], provider },
    });
    assert(!JSON.stringify(res).includes(env.GCP_PRICING_API_KEY));
    return JSON.parse(res.content[0].text);
  }
  const estimate = await call("estimate_cost", "aws");
  for (const key of ["total_monthly", "total_yearly", "coverage", "pricing_metadata"])
    assert.deepEqual(estimate[key], cli[key]);
  assert.equal((await call("check_cost_budget", "gcp")).verdict, "block");
  assert(!errors.includes(env.GCP_PRICING_API_KEY));
  assert(!existsSync(env.CLOUDCOST_CACHE_PATH));
} finally {
  await client.close();
  rmSync(cwd, { recursive: true, force: true });
}
