#!/usr/bin/env node
// ISSUE-159: deterministic first-party installer lifecycle exercised on every
// supported host. Uses isolated temp home/repo paths with spaces and Unicode
// and a mock provider layer so PRs never download the full toolchain.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { registerClient } from "./clients.mjs";
import { createGeneration, rollbackGeneration } from "./generations.mjs";
import { runInstall } from "./install.mjs";
import { collectDoctor } from "./installer/doctor.mjs";
import { readManifest } from "./installer/manifest.mjs";
import { formatPlan, readPins, resolvePlan } from "./installer/profiles.mjs";
import { InstallLock } from "./installer/transaction.mjs";
import { executeUninstall } from "./uninstall.mjs";

const REPO = resolve(fileURLToPath(new URL("..", import.meta.url)));

let traceStart = Date.now();
function trace(event, detail = "") {
  if (process.env.LIFECYCLE_TRACE === "1") {
    writeSync(2, `[lifecycle +${Date.now() - traceStart}ms] ${event}${detail ? ` ${detail}` : ""}\n`);
  }
}
const TARGETS = {
  win32: ["x64", "arm64"],
  darwin: ["x64", "arm64"],
  linux: ["x64", "arm64"],
};

/** Explicitly classify host support so unsupported combinations are never skipped. */
export function hostSupport(platform = process.platform, arch = process.arch) {
  const arches = TARGETS[platform];
  const target = { os: platform, arch };
  if (!arches) {
    return { ...target, supported: false, reason: `unsupported operating system: ${platform}` };
  }
  if (!arches.includes(arch)) {
    return { ...target, supported: false, reason: `unsupported architecture: ${platform}/${arch}` };
  }
  return { ...target, supported: true, reason: null };
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let value = 0xffffffff;
  for (const byte of buffer) value = CRC_TABLE[(value ^ byte) & 0xff] ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}

/** Minimal store-only ZIP writer for the fake Android command-line tools fixture. */
export function buildFixtureZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries)) {
    const nameBytes = Buffer.from(name);
    const data = Buffer.from(content);
    const sum = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(sum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    localParts.push(local, nameBytes, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(sum, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const central = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, central, end]);
}

function sdkManagerFixtureBytes() {
  return buildFixtureZip({
    "cmdline-tools/bin/sdkmanager": "#!/bin/sh\nexit 0\n",
    "cmdline-tools/bin/sdkmanager.bat": "@exit /b 0\r\n",
  });
}

function fakeExec({ repoRoot, calls }) {
  const installFixtureRuntime = () => {
    mkdirSync(join(repoRoot, "dist"), { recursive: true });
    mkdirSync(join(repoRoot, "node_modules", "fixture"), { recursive: true });
    writeFileSync(join(repoRoot, "dist", "index.js"), "console.log('healthy');\n");
    writeFileSync(
      join(repoRoot, "dist", "build-manifest.json"),
      `${JSON.stringify({ builtAt: "fixture", sourceFingerprint: "fixture" })}\n`,
    );
    writeFileSync(join(repoRoot, "node_modules", "fixture", "index.js"), "module.exports = 1;\n");
  };
  return (command, args = []) => {
    calls.push({ command, args });
    const name = String(command).split(/[\\/]/).pop().toLowerCase();
    if (name.startsWith("java")) return 'openjdk version "21.0.1" 2024-01-16\n';
    if (name.startsWith("node")) return "v22.0.0\n";
    if (name.startsWith("npm")) {
      if (args.includes("ci") || (args.includes("run") && args.includes("build"))) {
        installFixtureRuntime();
      }
      return "";
    }
    return "";
  };
}

function writeUserFixture(repoRoot, home) {
  const projectFile = join(repoRoot, "projects", "user app ü", "App.kt");
  const secret = join(repoRoot, ".env");
  const credentials = join(home, ".config", "opencode", "credentials.json");
  const config = join(home, ".config", "opencode", "opencode.jsonc");
  mkdirSync(dirname(projectFile), { recursive: true });
  mkdirSync(dirname(credentials), { recursive: true });
  mkdirSync(join(repoRoot, "scripts"), { recursive: true });
  writeFileSync(projectFile, "fun main() = println(\"user work\")\n");
  writeFileSync(secret, "API_TOKEN=user-secret\n");
  writeFileSync(credentials, '{"refresh_token":"keep-me"}\n');
  if (process.platform !== "win32") chmodSync(credentials, 0o600);
  writeFileSync(
    config,
    '// keep my config\n{\n  "mcpServers": {\n    "other": { "command": "echo" }\n  },\n  "theme": "dark"\n}\n',
  );
  writeFileSync(join(repoRoot, "scripts", "run-mcp.sh"), "#!/bin/sh\nexit 0\n");
  return { projectFile, secret, credentials, config };
}

function doctorFor({ repoRoot, installRoot, home, platform, lookup }) {
  return collectDoctor({
    root: repoRoot,
    installRoot,
    platform,
    env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH ?? "" },
    lookup,
  });
}

function git(cwd, args) {
  trace("git", args.join(" "));
  const result = spawnSync(
    "git",
    ["-c", "user.name=Lifecycle Fixture", "-c", "user.email=fixture@example.test", ...args],
    {
      cwd,
      encoding: "utf8",
      env: { ...process.env, GIT_AUTHOR_NAME: "Lifecycle Fixture", GIT_AUTHOR_EMAIL: "fixture@example.test" },
    },
  );
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function exerciseUpdatePlan(workspace) {
  const base = join(workspace, "update plan ü");
  const origin = join(base, "origin.git");
  const seed = join(base, "seed");
  const work = join(base, "work");
  mkdirSync(base, { recursive: true });
  git(base, ["init", "--bare", "origin.git"]);
  git(origin, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  git(base, ["clone", origin, seed]);
  writeFileSync(join(seed, "package.json"), '{"name":"fixture","version":"1.0.0"}\n');
  writeFileSync(join(seed, "tracked.txt"), "one\n");
  git(seed, ["add", "."]);
  git(seed, ["commit", "-m", "initial"]);
  git(seed, ["branch", "-M", "main"]);
  git(seed, ["push", "origin", "HEAD:main"]);
  git(base, ["clone", origin, work]);
  writeFileSync(join(seed, "tracked.txt"), "two\n");
  git(seed, ["add", "."]);
  git(seed, ["commit", "-m", "upstream change"]);
  git(seed, ["push", "origin", "HEAD:main"]);
  const before = git(work, ["rev-parse", "HEAD"]);
  trace("update-plan");
  const plan = spawnSync(
    process.execPath,
    [join(REPO, "scripts", "update.mjs"), "--root", work, "--plan", "--no-register"],
    { cwd: work, encoding: "utf8" },
  );
  assert.equal(plan.status, 0, plan.stderr || plan.stdout);
  const parsed = JSON.parse(plan.stdout);
  assert.equal(parsed.action, "fast-forward");
  assert.equal(parsed.behind, 1);
  assert.deepEqual(parsed.stages, ["snapshot", "fast-forward", "install", "build", "verify"]);
  assert.equal(git(work, ["rev-parse", "HEAD"]), before, "update planning must not advance HEAD");
  assert.equal(existsSync(join(work, ".toolchain")), false, "update planning must not create state");
  return parsed;
}

function assertPreserved(fixture, home, mode, originalConfig) {
  assert.equal(readFileSync(fixture.projectFile, "utf8"), "fun main() = println(\"user work\")\n");
  assert.equal(readFileSync(fixture.secret, "utf8"), "API_TOKEN=user-secret\n");
  assert.equal(readFileSync(fixture.credentials, "utf8"), '{"refresh_token":"keep-me"}\n');
  if (process.platform !== "win32") assert.equal(statSync(fixture.credentials).mode & 0o777, mode);
  const config = readFileSync(fixture.config, "utf8");
  assert.match(config, /keep my config/);
  assert.match(config, /"other"/);
  assert.match(config, /"theme": "dark"/);
  assert.doesNotMatch(config, /"android-mcp"/);
  assert.notEqual(config, originalConfig);
  assert.equal(statSync(fixture.credentials).isFile(), true);
  assert.equal(existsSync(join(home, ".config", "opencode", "credentials.json")), true);
}

function stageInterruptedRecovery(installRoot, platform) {
  const manager = platform === "win32" ? "sdkmanager.bat" : "sdkmanager";
  const relativeTarget = `android-sdk/cmdline-tools/latest/bin/${manager}`;
  const target = join(installRoot, "android-sdk", "cmdline-tools", "latest", "bin", manager);
  const backup = join(installRoot, ".install-backup", "sdkmanager-probe");
  mkdirSync(dirname(backup), { recursive: true });
  copyFileSync(target, backup);
  writeFileSync(`${backup}.target`, `${relativeTarget}\n`);
  rmSync(target, { force: true });
  writeFileSync(join(installRoot, ".install.lock"), "999999\n");
  mkdirSync(join(installRoot, ".install-staging", "partial"), { recursive: true });
  writeFileSync(join(installRoot, ".install-staging", "partial", "junk"), "incomplete\n");
  return relativeTarget;
}

export async function runPrLifecycle({ workspace, platform = process.platform, outDir } = {}) {
  const host = hostSupport(platform, process.arch);
  if (!host.supported) return { status: "unsupported", host, stages: [] };
  traceStart = Date.now();
  trace("start", `${platform}/${process.arch}`);
  const rootWorkspace = workspace ?? mkdtempSync(join(tmpdir(), "Open-Droid lifecycle ü 工具-"));
  const repoRoot = join(rootWorkspace, "repo with space ü");
  const home = join(rootWorkspace, "home with space ü");
  const installRoot = join(repoRoot, ".toolchain");
  mkdirSync(join(repoRoot, "skills", "fixture-skill"), { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(repoRoot, "skills", "fixture-skill", "SKILL.md"),
    "---\nname: fixture-skill\n---\nfixture\n",
  );
  const pins = readPins(REPO);
  writeFileSync(
    join(repoRoot, "versions.env"),
    Object.entries(pins)
      .map(([key, value]) => `${key}=${value}`)
      .join("\n") + "\n",
  );
  const fixture = writeUserFixture(repoRoot, home);
  const mode = process.platform === "win32" ? null : statSync(fixture.credentials).mode & 0o777;
  const originalConfig = readFileSync(fixture.config, "utf8");
  const stages = [];
  const calls = [];
  const zip = sdkManagerFixtureBytes();
  const fetches = [];
  const fetchImpl = async (url) => {
    fetches.push(url);
    return { ok: true, status: 200, arrayBuffer: async () => zip };
  };
  const exec = fakeExec({ repoRoot, calls });
  const lookup = (name) => join(rootWorkspace, "fake bin", name);

  const plan = resolvePlan({ profile: "core", pins, root: repoRoot, platform });
  assert.ok(plan.components.every((component) => component.status === "available"));
  assert.match(formatPlan(plan), /install profile: core/);
  stages.push({ stage: "plan", components: plan.components.map((component) => component.id) });

  trace("install");
  const first = await runInstall({ root: repoRoot, profile: "core", pins, platform, exec, fetchImpl });
  trace("install-done");
  assert.equal(first.changed, true);
  assert.equal(fetches.length, 1);
  assert.equal(first.components.node.reused, true, "compatible host Node must be reused");
  assert.equal(first.components.java.reused, true, "compatible host JDK must be reused");
  const manifest = readManifest(installRoot);
  assert.equal(manifest.profile, "core");
  assert.deepEqual(Object.keys(manifest.components).sort(), ["android-sdk", "java", "mcp", "node"]);
  const manager = platform === "win32" ? "sdkmanager.bat" : "sdkmanager";
  const installedManager = join(installRoot, "android-sdk", "cmdline-tools", "latest", "bin", manager);
  assert.equal(
    existsSync(installedManager),
    true,
    `installed SDK is missing ${installedManager}`,
  );
  assert.equal(existsSync(join(installRoot, ".install.lock")), false);
  assert.equal(calls.filter((call) => call.args.includes("--install")).length, 1);
  stages.push({ stage: "install", manifest: join(installRoot, "install-manifest.json") });

  trace("doctor-install");
  const doctorInstall = doctorFor({ repoRoot, installRoot, home, platform, lookup });
  assert.equal(doctorInstall.installation.manifestPresent, true);
  assert.equal(doctorInstall.installation.profile, "core");
  assert.equal(doctorInstall.summary.ok, true);
  stages.push({ stage: "doctor-install", ok: doctorInstall.summary.ok });

  trace("register");
  const registration = registerClient("opencode", {
    home,
    project: repoRoot,
    scope: "global",
    command: join(repoRoot, "scripts", "run-mcp.sh"),
    args: [],
    skillsSource: join(repoRoot, "skills"),
  });
  assert.equal(registration.registered, true);
  assert.equal(existsSync(join(home, ".config", "opencode", "skills", "fixture-skill", "SKILL.md")), true);
  assert.match(readFileSync(fixture.config, "utf8"), /"other"/);
  const doctorRegistration = doctorFor({ repoRoot, installRoot, home, platform, lookup });
  assert.equal(doctorRegistration.registration.status, "ok");
  stages.push({ stage: "register", registration: doctorRegistration.registration.status });

  const updatePlan = exerciseUpdatePlan(rootWorkspace);
  trace("update-plan-done");
  stages.push({ stage: "update-plan", plan: updatePlan });

  trace("rollback");
  const generation = createGeneration(installRoot, {
    mode: "source",
    reason: "lifecycle",
    version: "1.0.0",
  });
  writeFileSync(join(repoRoot, "dist", "index.js"), "broken\n");
  rmSync(join(installRoot, "android-sdk"), { recursive: true, force: true });
  const rolled = rollbackGeneration(installRoot, { id: generation.id });
  assert.ok(rolled.restored.includes("dist"));
  assert.ok(rolled.restored.some((entry) => entry.includes("android-sdk")));
  assert.equal(readFileSync(join(repoRoot, "dist", "index.js"), "utf8"), "console.log('healthy');\n");
  assert.equal(
    existsSync(installedManager),
    true,
    `rollback did not restore ${installedManager}`,
  );
  const doctorRollback = doctorFor({ repoRoot, installRoot, home, platform, lookup });
  assert.equal(doctorRollback.summary.ok, true);
  stages.push({ stage: "rollback", restored: rolled.restored.length });

  trace("failed-upgrade");
  rmSync(join(installRoot, ".install-cache"), { recursive: true, force: true });
  await assert.rejects(
    () =>
      runInstall({
        root: repoRoot,
        profile: "core",
        pins,
        platform,
        exec,
        fetchImpl: async () => {
          throw new Error("simulated upgrade network failure");
        },
      }),
    /simulated upgrade network failure/,
  );
  assert.equal(readManifest(installRoot).profile, "core");
  assert.equal(doctorFor({ repoRoot, installRoot, home, platform, lookup }).summary.ok, true);
  stages.push({ stage: "failed-upgrade-preserved" });

  trace("interrupted-recovery");
  stageInterruptedRecovery(installRoot, platform);
  const recovered = await runInstall({ root: repoRoot, profile: "core", pins, platform, exec, fetchImpl });
  assert.ok(recovered.recovery.restored.includes("sdkmanager-probe"));
  assert.equal(existsSync(join(installRoot, ".install.lock")), false);
  assert.equal(existsSync(join(installRoot, ".install-staging")), false);
  assert.equal(
    existsSync(installedManager),
    true,
    `recovery left SDK without ${installedManager}`,
  );
  assert.equal(doctorFor({ repoRoot, installRoot, home, platform, lookup }).summary.ok, true);
  stages.push({ stage: "interrupted-recovery", restored: recovered.recovery.restored });

  trace("concurrent-lock");
  const lock = new InstallLock(installRoot);
  lock.acquire();
  try {
    await assert.rejects(
      () => runInstall({ root: repoRoot, profile: "core", pins, platform, exec, fetchImpl }),
      /another installer is running/,
    );
  } finally {
    lock.release();
  }
  assert.equal(doctorFor({ repoRoot, installRoot, home, platform, lookup }).summary.ok, true);
  stages.push({ stage: "concurrent-lock" });

  const dry = executeUninstall({ root: installRoot, home, project: repoRoot, dryRun: true });
  assert.ok(dry.deleted.length > 0);
  const repoRuntime = new Set([join(repoRoot, "dist"), join(repoRoot, "node_modules")]);
  assert.ok(
    dry.deleted.every((entry) => entry.path.startsWith(installRoot) || repoRuntime.has(entry.path)),
  );
  const removed = executeUninstall({
    root: installRoot,
    home,
    project: repoRoot,
    dryRun: false,
    yes: true,
  });
  assert.ok(removed.deleted.some((entry) => entry.path === join(installRoot, "android-sdk")));
  assert.equal(existsSync(join(installRoot, "android-sdk")), false);
  assert.equal(existsSync(join(repoRoot, "dist")), false);
  assert.equal(existsSync(join(repoRoot, "node_modules")), false);
  assertPreserved(fixture, home, mode, originalConfig);
  stages.push({ stage: "uninstall", deleted: removed.deleted.length });

  const report = {
    status: "ok",
    host,
    workspace: rootWorkspace,
    isolated: true,
    unprivileged: typeof process.getuid === "function" ? process.getuid() !== 0 : null,
    deterministicDownloads: true,
    preExistingReuse: { node: first.components.node.reused, java: first.components.java.reused },
    stages,
  };
  if (outDir) {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "pr-lifecycle-report.json"), `${JSON.stringify(report, null, 2)}\n`);
  }
  return report;
}

async function main() {
  const argv = process.argv.slice(2);
  const value = (flag) => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const outDir = value("--out") ? resolve(value("--out")) : undefined;
  const workspace = value("--workspace") ? resolve(value("--workspace")) : undefined;
  const report = await runPrLifecycle({ workspace, outDir });
  console.log(JSON.stringify(report, null, 2));
  if (report.status === "unsupported") {
    console.error(`UNSUPPORTED: ${report.host.reason} (os=${report.host.os}, arch=${report.host.arch})`);
    process.exitCode = 2;
  }
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  main().catch((error) => {
    console.error(error.stack ?? error.message);
    process.exitCode = 1;
  });
}
