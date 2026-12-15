import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// scripts/verify-package.mjs is the gate between a build and a release. These
// tests hand it archives seeded with the things it exists to stop and check
// that each one is refused for the stated reason. Seeded values are synthetic.

const root = process.cwd();
const mappings = Object.keys(JSON.parse(readFileSync("scripts/approved-mappings.json", "utf8")));
const SHIPPED = [
  "package.json",
  "LICENSE",
  "README.md",
  "VERSIONING.md",
  "THIRD_PARTY_NOTICES.md",
  "docs/PRICING_MIGRATION.md",
  "docs/PRICING_POLICY.md",
  "docs/README.md",
  ...mappings,
];
const hasTar = spawnSync("tar", ["--version"]).status === 0;
let work = "";
let serial = 0;

/** Copies what npm would pack into a fresh staging directory. */
function stage() {
  const dir = join(work, "stage-" + serial++);
  const pkg = join(dir, "package");
  for (const name of SHIPPED) {
    mkdirSync(dirname(join(pkg, name)), { recursive: true });
    cpSync(join(root, name), join(pkg, name));
  }
  mkdirSync(join(pkg, "dist"), { recursive: true });
  for (const name of readdirSync(join(root, "dist")))
    if (/\.(?:js|d\.ts)$/.test(name)) cpSync(join(root, "dist", name), join(pkg, "dist", name));
  return pkg;
}
/** Lists every entry under the staged package, files and links only, as npm pack would. */
function entries(pkg: string, prefix = "package"): string[] {
  return readdirSync(pkg, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? entries(join(pkg, entry.name), prefix + "/" + entry.name)
      : [prefix + "/" + entry.name],
  );
}
function scan(pkg: string) {
  const archive = join(dirname(pkg), "seeded.tgz");
  const packed = spawnSync("tar", ["-czf", archive, "-C", dirname(pkg), ...entries(pkg)], {
    encoding: "utf8",
  });
  if (packed.status !== 0) throw new Error("tar failed: " + packed.stderr);
  const result = spawnSync(process.execPath, ["scripts/verify-package.mjs", archive], {
    cwd: root,
    encoding: "utf8",
    timeout: 120_000,
  });
  return { status: result.status, output: result.stdout + result.stderr };
}
function refused(seed: (pkg: string) => void, why: string | RegExp) {
  const pkg = stage();
  seed(pkg);
  const result = scan(pkg);
  expect(result.status, result.output).not.toBe(0);
  expect(result.output).toMatch(why);
  expect(result.output).not.toMatch(/^Reviewed \d+ files/m);
}

describe.skipIf(!hasTar)("package scanner", () => {
  beforeAll(() => {
    if (!existsSync(join(root, "dist/cli.js")))
      throw new Error("Run npm run build before the integration tests.");
    work = mkdtempSync(join(tmpdir(), "cloudcost-scanner-"));
  });
  afterAll(() => {
    if (work) rmSync(work, { recursive: true, force: true });
  });

  it("accepts the files this build would ship", () => {
    const result = scan(stage());
    expect(result.output).toMatch(/^Reviewed \d+ files$/m);
    expect(result.status).toBe(0);
  });

  it("refuses a file outside the allowlist", () => {
    refused(
      (pkg) => writeFileSync(join(pkg, "data/rates.json"), "{}"),
      "Unapproved file data/rates.json",
    );
    refused(
      (pkg) => writeFileSync(join(pkg, ".env"), "CLOUDCOST_OFFLINE=true\n"),
      "Unapproved file .env",
    );
    refused(
      (pkg) => writeFileSync(join(pkg, "dist/extra.js"), "export {};\n"),
      "Unapproved file dist/extra.js",
    );
  });

  it("refuses a rate table in a bundle, however it is keyed", () => {
    const marker = (file: string) => "Unexpected rate or credential marker in " + file;
    refused(
      (pkg) => appendFileSync(join(pkg, "dist/index.js"), '\nconst table = { "t3.micro": 7 };\n'),
      marker("dist/index.js"),
    );
    refused(
      (pkg) => appendFileSync(join(pkg, "dist/cli.js"), '\nconst table = { "Standard_B1s": 7 };\n'),
      marker("dist/cli.js"),
    );
    refused(
      (pkg) =>
        appendFileSync(join(pkg, "dist/cli.js"), '\nconst table = { "e2-standard-2": 7 };\n'),
      marker("dist/cli.js"),
    );
    refused(
      (pkg) => appendFileSync(join(pkg, "dist/index.js"), "\nconst row = { price_per_unit: 7 };\n"),
      marker("dist/index.js"),
    );
    refused(
      (pkg) => appendFileSync(join(pkg, "dist/index.js"), "\nconst STORAGE_PER_GB = 7;\n"),
      marker("dist/index.js"),
    );
    refused(
      (pkg) => appendFileSync(join(pkg, "dist/index.js"), '\nimport "./fallback-data.js";\n'),
      marker("dist/index.js"),
    );
  });

  it("refuses a rate in shipped documentation and mapping data", () => {
    refused(
      (pkg) => appendFileSync(join(pkg, "README.md"), '\n{ "sku": "t3.micro", "price": 7 }\n'),
      "Unexpected rate or credential marker in README.md",
    );
    refused(
      (pkg) =>
        appendFileSync(join(pkg, "docs/PRICING_MIGRATION.md"), "\nretailPrice: 7 per hour\n"),
      "Unexpected rate or credential marker in docs/PRICING_MIGRATION.md",
    );
  });

  it("refuses a credential or a key-bearing URL", () => {
    // Shaped like a Google API key, assembled here so no key-like literal is committed.
    const keyLike = "AI" + "za" + "x".repeat(35);
    refused(
      (pkg) => appendFileSync(join(pkg, "dist/index.js"), '\nconst k = "' + keyLike + '";\n'),
      "Unexpected rate or credential marker in dist/index.js",
    );
    refused(
      (pkg) =>
        appendFileSync(
          join(pkg, "dist/cli.js"),
          '\nconst u = "https://example.invalid/v1/skus?' + "key" + '=synthetic";\n',
        ),
      "Unexpected rate or credential marker in dist/cli.js",
    );
    refused(
      (pkg) =>
        appendFileSync(join(pkg, "dist/cli.js"), "\nGCP_PRICING_API_KEY" + ' = "synthetic";\n'),
      "Unexpected rate or credential marker in dist/cli.js",
    );
  });

  it("refuses a changed mapping table, a link and binary content", () => {
    refused(
      (pkg) => appendFileSync(join(pkg, mappings[0]), "\n"),
      "Review mapping changes in " + mappings[0],
    );
    refused((pkg) => {
      rmSync(join(pkg, "LICENSE"));
      symlinkSync("/etc/hostname", join(pkg, "LICENSE"));
    }, "Only regular files may ship");
    refused(
      (pkg) => appendFileSync(join(pkg, "dist/index.js"), "\n// \0\n"),
      "Unexpected rate or credential marker in dist/index.js",
    );
  });

  it("refuses a package that would not start or is missing a required file", () => {
    refused((pkg) => rmSync(join(pkg, "dist/cli.d.ts")), "Missing dist/cli.d.ts");
    refused((pkg) => rmSync(join(pkg, "THIRD_PARTY_NOTICES.md")), "Missing THIRD_PARTY_NOTICES.md");
    refused((pkg) => {
      const file = join(pkg, "dist/cli.js");
      writeFileSync(file, "#!/usr/bin/env node\n" + readFileSync(file, "utf8"));
    }, /The input did not match the regular expression/);
    refused((pkg) => {
      const file = join(pkg, "package.json");
      const manifest = JSON.parse(readFileSync(file, "utf8"));
      manifest.bin = { cloudcost: "dist/cli.js" };
      writeFileSync(file, JSON.stringify(manifest, null, 2));
    }, /Expected values to be (?:loosely|strictly) deep-equal/);
  });
});
