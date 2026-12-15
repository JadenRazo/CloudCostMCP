import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
const action = parse(readFileSync(".github/actions/cost-estimate/action.yml", "utf8"));
const publish = parse(readFileSync(".github/workflows/publish.yml", "utf8"));

describe("release delivery contract", () => {
  it("keeps the lockfile and published package versions aligned", () => {
    expect(lock.name).toBe(pkg.name);
    expect(lock.version).toBe(pkg.version);
    expect(lock.packages[""].version).toBe(pkg.version);
  });

  const stepNamed = (name: string) =>
    action.runs.steps.findIndex((step: { name: string }) => step.name === name);

  it("keeps the cost-estimate Action on the release being shipped", () => {
    expect(action.inputs.version.default).toBe(pkg.version);
    const verify = stepNamed("Verify the pinned release exists");
    const install = stepNamed("Install cloudcost-mcp");
    expect(verify).toBeGreaterThanOrEqual(0);
    expect(install).toBeGreaterThan(verify);
    expect(action.runs.steps[install].run).toBe(`npm install -g "${pkg.name}@$CLOUDCOST_VERSION"`);
    // Inputs reach the shell through env, never by interpolation into the script.
    for (const step of action.runs.steps as { run?: string }[])
      expect(step.run ?? "").not.toContain("${{");
  });

  it("stops the Action when the pinned release is not published, with no substitute", () => {
    const dir = mkdtempSync(join(tmpdir(), "cloudcost-action-"));
    try {
      // A stand-in registry client: only 1.2.3 is "published".
      const npm = join(dir, "npm");
      writeFileSync(
        npm,
        '#!/usr/bin/env bash\necho "$@" >> "$NPM_LOG"\n' +
          'if [ "$1" = view ] && [ "$2" = "@jadenrazo/cloudcost-mcp@1.2.3" ]; then echo 1.2.3; exit 0; fi\n' +
          'echo "npm error code E404" >&2; exit 1\n',
      );
      chmodSync(npm, 0o755);
      const script = action.runs.steps[stepNamed("Verify the pinned release exists")].run;
      const verify = (version: string) =>
        spawnSync("bash", ["-euo", "pipefail", "-c", script], {
          encoding: "utf8",
          env: {
            PATH: dir + ":" + process.env.PATH,
            NPM_LOG: join(dir, "log"),
            CLOUDCOST_VERSION: version,
          },
        });
      expect(verify("1.2.3").status).toBe(0);
      const unpublished = verify(pkg.version === "1.2.3" ? "9.9.9" : pkg.version);
      expect(unpublished.status).toBe(1);
      expect(unpublished.stderr).toMatch(/is not published on the npm registry/);
      expect(unpublished.stderr).toMatch(/No other release is substituted/);
      for (const loose of ["latest", "^2.0.0", "2", "2.x", "2.0.0 || 1.2.3", ""]) {
        const refused = verify(loose);
        expect(refused.status).toBe(1);
        expect(refused.stderr).toMatch(/exact version/);
      }
      // The only registry calls were exact-version lookups.
      const log = readFileSync(join(dir, "log"), "utf8").trim().split("\n");
      expect(
        log.every((line) => /^view @jadenrazo\/cloudcost-mcp@\d+\.\d+\.\d+ version$/.test(line)),
      ).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("has no offline default that hides a missing price source in the Action", () => {
    const estimate = action.runs.steps[stepNamed("Run cost estimate")];
    expect(estimate.env.CLOUDCOST_OFFLINE).toBeUndefined();
    expect(estimate.run).toContain("no price source");
    expect(estimate.run).toContain('[ "$STATUS" = "2" ] && [ "$ALLOW_PARTIAL" = "true" ]');
    expect(action.inputs.post_comment.default).toBe("false");
    expect(action.inputs.live.default).toBe("");
  });

  it("blocks publishing on production advisories and unsafe package contents", () => {
    const steps = publish.jobs.publish.steps;
    const publishIndex = steps.findIndex((step: { run?: string }) =>
      step.run?.startsWith("npm publish"),
    );
    expect(publishIndex).toBeGreaterThan(0);
    for (const command of ["npm audit --audit-level=high --omit=dev", "npm run verify:package"]) {
      const gateIndex = steps.findIndex((step: { run?: string }) => step.run === command);
      expect(gateIndex).toBeGreaterThanOrEqual(0);
      expect(gateIndex).toBeLessThan(publishIndex);
      expect(steps[gateIndex]["continue-on-error"]).not.toBe(true);
    }
  });

  it("publishes through the release event with provenance and a release SBOM", () => {
    expect(publish.on.release.types).toEqual(["published"]);
    const steps = publish.jobs.publish.steps;
    expect(
      steps.some((step: { run?: string }) =>
        step.run?.includes("npm publish --access public --provenance"),
      ),
    ).toBe(true);
    expect(
      steps.some((step: { run?: string }) =>
        step.run?.includes("npm sbom --sbom-format cyclonedx"),
      ),
    ).toBe(true);
    expect(publish.jobs.publish.permissions["id-token"]).toBe("write");
  });
});
