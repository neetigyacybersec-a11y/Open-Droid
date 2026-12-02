// ISSUE-158: scheduled dependency audit must report real findings, never
// report unavailable/failed resolution as pass, and honor time-bounded waivers.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(REPO, "scripts", "dependency-audit.mjs");

function mkRepo() {
  const dir = mkdtempSync(join(tmpdir(), "android-mcp-dep-audit-"));
  writeFileSync(
    join(dir, "package-lock.json"),
    JSON.stringify({ name: "x", lockfileVersion: 3, packages: {}, dependencies: {} }),
  );
  writeFileSync(join(dir, "Dockerfile"), "FROM eclipse-temurin:21-jdk AS build\n");
  return dir;
}

function run(args, opts = {}) {
  return spawnSync("node", [SCRIPT, ...args], {
    cwd: opts.cwd ?? REPO,
    encoding: "utf8",
    env: { ...process.env, ...(opts.env ?? {}) },
    timeout: 120_000,
  });
}

test("dependency audit reports npm findings and never marks unavailable as pass", () => {
  const dir = mkRepo();
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const fakeNpm = join(bin, "npm");
  writeFileSync(
    fakeNpm,
    `#!/usr/bin/env node
process.stdout.write(JSON.stringify({
  metadata: { vulnerabilities: { info:0, low:0, moderate:0, high:1, critical:0, total:1 } },
  vulnerabilities: {
    "bad-pkg": {
      severity: "high",
      isDirect: true,
      range: "1.0.0 - 1.0.1",
      fixAvailable: { version: "1.0.2" },
      via: [{ title: "Bad thing", url: "https://example.test/GHSA-1", source: 1 }]
    }
  }
}));\n`,
  );
  chmodSync(fakeNpm, 0o755);
  const outJson = join(dir, "out.json");
  const outMd = join(dir, "out.md");
  const r = run(["--format", "json", "--output", outJson, "--summary", outMd, "--strict"], {
    cwd: dir,
    env: { PATH: `${bin}:${process.env.PATH}` },
  });
  assert.notEqual(r.status, 0, "unwaived high finding must fail strict mode");
  const report = JSON.parse(readFileSync(outJson, "utf8"));
  assert.equal(report.summary.counts.high, 1);
  assert.equal(report.findings[0].package, "bad-pkg");
  assert.equal(report.findings[0].advisory, "https://example.test/GHSA-1");
  assert.equal(report.findings[0].path, "package-lock.json");
  assert.equal(report.findings[0].direct, true);
  assert.match(report.findings[0].remediation, /upgrade|fix/i);
  assert.notEqual(report.status, "pass");
  const md = readFileSync(outMd, "utf8");
  assert.match(md, /Dependency audit/);
  assert.match(md, /bad-pkg/);
  assert.match(md, /high/);
  // Gradle fixtures absent in this temp dir -> unavailable, never pass.
  const gradle = report.surfaces.find((s) => s.surface === "gradle");
  assert.equal(gradle.status, "unavailable");
  rmSync(dir, { recursive: true, force: true });
});

test("dependency audit waivers require owner/rationale/expiry and expire", () => {
  const dir = mkRepo();
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const fakeNpm = join(bin, "npm");
  writeFileSync(
    fakeNpm,
    `#!/usr/bin/env node
process.stdout.write(JSON.stringify({
  metadata: { vulnerabilities: { info:0, low:0, moderate:0, high:1, critical:0, total:1 } },
  vulnerabilities: {
    "bad-pkg": { severity: "high", isDirect: false, range: "1.0.0", fixAvailable: false, via: [{ title: "Bad", url: "https://example.test/GHSA-2" }] }
  }
}));\n`,
  );
  chmodSync(fakeNpm, 0o755);

  const waivers = join(dir, "waivers.json");
  writeFileSync(
    waivers,
    JSON.stringify({
      waivers: [
        {
          id: "W-1",
          package: "bad-pkg",
          advisory: "https://example.test/GHSA-2",
          owner: "security",
          rationale: "accepted for test fixture",
          expires: "2999-01-01T00:00:00Z",
        },
      ],
    }),
  );
  let r = run(["--format", "json", "--waivers", waivers, "--strict"], {
    cwd: dir,
    env: { PATH: `${bin}:${process.env.PATH}` },
  });
  // strict fails on unavailable gradle surface? no, we changed strict to only fail on unwaived high/critical/waiverErrors.
  // but gradle unavailable makes status unavailable; strict should still pass if no unwaived high.
  const waivedReport = JSON.parse(r.stdout);
  assert.equal(waivedReport.findings[0].waived, true);
  assert.equal(waivedReport.summary.unwaived, 0);

  writeFileSync(
    waivers,
    JSON.stringify({
      waivers: [
        {
          id: "W-expired",
          package: "bad-pkg",
          advisory: "https://example.test/GHSA-2",
          owner: "security",
          rationale: "expired",
          expires: "2000-01-01T00:00:00Z",
        },
      ],
    }),
  );
  r = run(["--format", "json", "--waivers", waivers, "--strict"], {
    cwd: dir,
    env: { PATH: `${bin}:${process.env.PATH}` },
  });
  assert.notEqual(r.status, 0);
  const expiredReport = JSON.parse(r.stdout);
  assert.equal(expiredReport.findings[0].waived, false);

  writeFileSync(waivers, JSON.stringify({ waivers: [{ id: "bad", package: "x" }] }));
  r = run(["--format", "json", "--waivers", waivers, "--strict"], {
    cwd: dir,
    env: { PATH: `${bin}:${process.env.PATH}` },
  });
  assert.notEqual(r.status, 0);
  const bad = JSON.parse(r.stdout);
  assert.ok(bad.waiverErrors.length > 0);
  rmSync(dir, { recursive: true, force: true });
});

test("dependency audit reports container base image inventory and marks deep scan out of scope", () => {
  const dir = mkRepo();
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const fakeNpm = join(bin, "npm");
  writeFileSync(fakeNpm, "#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({metadata:{vulnerabilities:{info:0,low:0,moderate:0,high:0,critical:0,total:0}},vulnerabilities:{}}));\n");
  chmodSync(fakeNpm, 0o755);
  const r = run(["--format", "json"], { cwd: dir, env: { PATH: `${bin}:${process.env.PATH}` } });
  const report = JSON.parse(r.stdout);
  const container = report.surfaces.find((s) => s.surface === "container");
  assert.equal(container.status, "unknown");
  assert.match(container.reason, /out of scope/i);
  assert.ok(container.images.includes("eclipse-temurin:21-jdk"));
  assert.notEqual(report.status, "pass");
  rmSync(dir, { recursive: true, force: true });
});
