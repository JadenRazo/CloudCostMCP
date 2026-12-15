import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, copyFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";

const temp = mkdtempSync(join(tmpdir(), "cloudcost-pack-"));
const reviewed = JSON.parse(readFileSync("scripts/approved-mappings.json", "utf8"));
const fixed = new Set([
  "package.json",
  "LICENSE",
  "README.md",
  "VERSIONING.md",
  "THIRD_PARTY_NOTICES.md",
  "docs/PRICING_MIGRATION.md",
  "docs/PRICING_POLICY.md",
  "docs/README.md",
  ...Object.keys(reviewed),
]);
const required = new Set([
  ...fixed,
  "dist/index.js",
  "dist/cli.js",
  "dist/index.d.ts",
  "dist/cli.d.ts",
]);
const banned =
  /fallback-data|region-price-multipliers|(?:aws|gcp|azure)-pricing\/|SPOT_DISCOUNT_FACTORS|DISCOUNT_RATES|GcpBundledLoader|(?:price_per_unit|unit_price|retailPrice|ratePerGb|pricePerUnit|hourlyPrice|monthlyPrice|price|[A-Z_]+_(?:PER_GB|PER_HOUR|MONTHLY_(?:RATE|PRICE|COST)))["']?\s*[:=]\s*\d|["'](?:[a-z]\d[a-z]*\.\w+|Standard_\w+|[a-z]\d-\w+-\d+)["']\s*:\s*[\d.]|AIza[\w-]{30,}|[?&]key=|GCP_PRICING_API_KEY\s*=\s*["'][^"']+/i;
try {
  assert(!existsSync("data/gcp-pricing") && !existsSync("scripts/refresh-pricing.ts"));
  let file;
  if (process.argv[2]) file = resolve(process.argv[2]);
  else {
    // npm 10 runs the build during pack and prints it ahead of its own report,
    // so the archive is found in the new directory, not read from npm's output.
    execFileSync(
      process.execPath,
      [process.env.npm_execpath, "pack", "--ignore-scripts", "--pack-destination", temp],
      { stdio: ["ignore", "inherit", "inherit"] },
    );
    const packed = readdirSync(temp).filter((name) => name.endsWith(".tgz"));
    assert.equal(packed.length, 1, "npm pack must leave exactly one archive");
    file = join(temp, packed[0]);
  }
  const tar = (...args) =>
    execFileSync("tar", args, { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  for (const line of tar("-tvf", file).trim().split(/\r?\n/))
    assert(line.startsWith("-"), "Only regular files may ship");
  const paths = new Set();
  for (const entry of tar("-tf", file).trim().split(/\r?\n/)) {
    assert(entry.startsWith("package/"));
    const name = entry.slice(8);
    assert(
      !paths.has(name) &&
        (fixed.has(name) ||
          /^dist\/(?:cli|index|[a-zA-Z0-9_-]+-[A-Z0-9]{8})\.(?:js|d\.ts)$/.test(name)),
      "Unapproved file " + name,
    );
    paths.add(name);
    required.delete(name);
    const body = tar("-xOf", file, entry);
    assert(
      !body.includes("\0") && !banned.test(body),
      "Unexpected rate or credential marker in " + name,
    );
    if (reviewed[name])
      assert.equal(
        createHash("sha256").update(body.replaceAll("\r\n", "\n")).digest("hex"),
        reviewed[name],
        "Review mapping changes in " + name,
      );
    if (name === "dist/index.js" || name === "dist/cli.js")
      assert.match(body, /^#!\/usr\/bin\/env node\r?\n(?!#!)/);
    if (name === "package.json")
      assert.deepEqual(JSON.parse(body).bin, {
        "cloudcost-mcp": "dist/index.js",
        cloudcost: "dist/cli.js",
      });
  }
  assert.equal(required.size, 0, "Missing " + [...required].join(", "));
  console.log("Reviewed " + paths.size + " files");
  if (!process.argv[2]) {
    execFileSync(process.execPath, ["scripts/installed-smoke.mjs", file], {
      stdio: "inherit",
      timeout: 180000,
    });
    copyFileSync(file, "cloudcost-reviewed.tgz");
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
