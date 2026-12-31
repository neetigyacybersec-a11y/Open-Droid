// ISSUE-148/149: the installer resolves an explicit plan, installs only
// owned components, and is idempotent under a repeated run.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { test } from "node:test";
import { ownedPath, ownedPaths, readManifest } from "../scripts/installer/manifest.mjs";
import { formatPlan, resolvePlan } from "../scripts/installer/profiles.mjs";
import {
  checkDiskSpace,
  downloadArtifact,
  InstallLock,
  recoverInstallation,
} from "../scripts/installer/transaction.mjs";
import { batchCommandLine, defaultExec, runInstall } from "../scripts/install.mjs";
import { writeToolchainEnv } from "../scripts/installer/toolchain-env.mjs";
import { buildFixtureZip } from "../scripts/installer-lifecycle.mjs";

const REPO = resolve(import.meta.dirname, "..");
const work = mkdtempSync(join(tmpdir(), "installer-"));
test.after(() => rmSync(work, { recursive: true, force: true }));
const pins = {
  NODE_MAJOR: "22",
  JAVA_MAJOR: "21",
  NODE_VERSION: "22.18.0",
  GRADLE_VERSION: "8.10.2",
  GRADLE_SHA256: "a".repeat(64),
  JADX_VERSION: "1.5.7",
  JADX_SHA256: "b".repeat(64),
  APKTOOL_VERSION: "3.0.3",
  APKTOOL_SHA256: "c".repeat(64),
  COMPOSE_PREVIEW_VERSION: "2.103.1",
  COMPOSE_PREVIEW_SHA256: "d".repeat(64),
  MAESTRO_VERSION: "cli-2.12.1",
  MAESTRO_SHA256: "e".repeat(64),
  FRIDA_VERSION: "17.24.3",
  FRIDA_TOOLS_VERSION: "14.11.0",
  MITMPROXY_VERSION: "12.3.1",
  FRIDA_SERVER_X86_64_SHA256: "f".repeat(64),
  FRIDA_SERVER_ARM64_SHA256: "0".repeat(64),
  ANDROID_CLI_URL: "https://example.test/android",
};

test("profiles resolve every dependency explicitly, including unavailable optional ones", () => {
  const core = resolvePlan({ profile: "core", pins, root: work });
  assert.deepEqual(
    core.components.map((c) => c.id),
    ["node", "java", "android-sdk", "mcp"],
  );
  assert.ok(core.components.every((c) => c.required));
  const full = resolvePlan({ profile: "full", pins, root: work, platform: "win32" });
  assert.ok(full.components.some((c) => c.id === "gradle" && c.required === false));
  assert.equal(full.components.find((c) => c.id === "android_cli").status, "unavailable");
  assert.match(formatPlan(full), /UNAVAILABLE: android_cli/);
  const custom = resolvePlan({
    profile: "custom",
    capabilities: ["no-core", "jadx"],
    pins,
    root: work,
  });
  assert.deepEqual(
    custom.components.map((c) => c.id),
    ["jadx"],
  );
  assert.throws(
    () => resolvePlan({ profile: "custom", capabilities: ["nope"], pins, root: work }),
    /unknown capabilities: nope/,
  );
});

test("manifest ownership refuses traversal and absolute paths", () => {
  const manifest = {
    schema: 1,
    components: {
      gradle: { paths: [".toolchain/gradle"] },
      bad: { paths: ["../outside", "/etc/passwd"] },
    },
  };
  const owned = ownedPaths(manifest, work);
  assert.equal(owned.length, 1);
  assert.equal(owned[0].absolute, join(work, ".toolchain/gradle"));
  assert.throws(() => ownedPath(work, "a/../../b"), /escapes/);
});

function fetchOf(bytes) {
  let calls = 0;
  const fn = async () => {
    calls += 1;
    return new Response(bytes, { status: 200 });
  };
  fn.calls = () => calls;
  return fn;
}

test("a clean install writes a manifest; a rerun reuses the verified artifact", async () => {
  const root = join(work, "clean");
  const bytes = Buffer.from("fake apktool jar");
  const localPins = { ...pins, APKTOOL_SHA256: createHash("sha256").update(bytes).digest("hex") };
  const fetchImpl = fetchOf(bytes);
  const exec = () => "";
  const options = {
    root,
    profile: "custom",
    capabilities: ["no-core", "apktool"],
    pins: localPins,
    fetchImpl,
    exec,
  };
  const dry = await runInstall({ ...options, dryRun: true });
  assert.equal(dry.changed, false);
  assert.equal(existsSync(root), false);
  const first = await runInstall(options);
  assert.equal(first.changed, true);
  assert.equal(fetchImpl.calls(), 1);
  const installed = join(root, ".toolchain/apktool/apktool.jar");
  assert.equal(readFileSync(installed, "utf8"), bytes.toString());
  const manifest = readManifest(join(root, ".toolchain"));
  assert.equal(manifest.profile, "custom");
  assert.match(manifest.components.apktool.paths[0], /apktool\.jar$/);
  const second = await runInstall(options);
  assert.equal(fetchImpl.calls(), 1, "verified artifact must be reused");
  assert.equal(second.components.apktool.reused, true);
  assert.equal(existsSync(installed), true);
});

test("a corrupt download is quarantined and never published", async () => {
  const root = join(work, "corrupt");
  const dest = join(root, "archive.bin");
  const bad = fetchOf(Buffer.from("not the expected bytes"));
  await assert.rejects(
    () =>
      downloadArtifact({
        url: "https://example.test/a.bin",
        sha256: "a".repeat(64),
        dest,
        fetchImpl: bad,
      }),
    /checksum mismatch/,
  );
  assert.equal(existsSync(dest), false);
  assert.equal(existsSync(`${dest}.quarantine`), true);
});

test("a resumable download keeps valid bytes across an interrupted response", async () => {
  const root = join(work, "resume");
  mkdirSync(root, { recursive: true });
  const bytes = Buffer.from("resumable payload");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const dest = join(root, "payload.bin");
  writeFileSync(`${dest}.resume`, `${JSON.stringify({ url: "u", sha256, bytes: 5 })}\n`);
  writeFileSync(`${dest}.part`, bytes.subarray(0, 5));
  let range = null;
  const fetchImpl = async (_url, options) => {
    range = options.headers?.Range;
    return new Response(bytes.subarray(5), { status: 206 });
  };
  const size = await downloadArtifact({ url: "u", sha256, dest, fetchImpl });
  assert.equal(range, "bytes=5-");
  assert.equal(size, bytes.length);
  assert.equal(readFileSync(dest, "utf8"), bytes.toString());
});

test("a transient network failure never publishes an artifact; rerun restarts safely", async () => {
  const root = join(work, "transient");
  mkdirSync(root, { recursive: true });
  const bytes = Buffer.from("eventually available");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const dest = join(root, "payload.bin");
  let attempt = 0;
  const fetchImpl = async () => {
    attempt += 1;
    if (attempt === 1) throw new Error("network reset");
    return new Response(bytes, { status: 200 });
  };
  await assert.rejects(() => downloadArtifact({ url: "u", sha256, dest, fetchImpl }), /network reset/);
  assert.equal(existsSync(dest), false);
  await downloadArtifact({ url: "u", sha256, dest, fetchImpl });
  assert.equal(readFileSync(dest, "utf8"), bytes.toString());
});

test("recovery restores a last-known-good component after an interrupted activation", () => {
  const root = join(work, "recover");
  const target = join(root, ".toolchain", "gradle");
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "healthy"), "ok");
  const lock = new InstallLock(root);
  lock.acquire();
  const backup = join(root, ".install-backup", "gradle");
  mkdirSync(backup, { recursive: true });
  writeFileSync(join(backup, "healthy"), "ok");
  writeFileSync(`${backup}.target`, ".toolchain/gradle\n");
  rmSync(target, { recursive: true, force: true });
  lock.release();
  writeFileSync(join(root, ".install.lock"), "999999\n");
  const result = recoverInstallation(root);
  assert.deepEqual(result.restored, ["gradle"]);
  assert.equal(readFileSync(join(target, "healthy"), "utf8"), "ok");
});

test("recovery refuses backup targets that escape the managed root (issue 177)", () => {
  const root = join(work, "recover-escape");
  const outside = join(work, "outside");
  mkdirSync(outside, { recursive: true });
  const escape = join(outside, "escape-target");
  const absolute = join(outside, "absolute-target");
  const backupDir = join(root, ".install-backup");
  mkdirSync(backupDir, { recursive: true });
  for (const [id, value] of [
    ["relative", relative(root, escape)],
    ["absolute", absolute],
  ]) {
    const backup = join(backupDir, id);
    mkdirSync(backup, { recursive: true });
    writeFileSync(join(backup, "payload"), "crafted");
    writeFileSync(`${backup}.target`, `${value}\n`);
  }
  const result = recoverInstallation(root);
  assert.deepEqual(result.restored, []);
  assert.equal(result.skipped.length, 2, "both crafted targets are rejected");
  assert.ok(result.skipped.every((entry) => /escapes installation root|not a managed relative path/.test(entry.reason)));
  assert.equal(existsSync(escape), false);
  assert.equal(existsSync(absolute), false);
});

test("recovery never follows symlinks in backup or target paths (issue 177)", () => {
  const root = join(work, "recover-symlink");
  const outside = join(work, "outside-symlink");
  mkdirSync(root, { recursive: true });
  mkdirSync(outside, { recursive: true });
  const sentinel = join(outside, "sentinel");
  writeFileSync(sentinel, "untouched");
  const backupRoot = join(root, ".install-backup");
  mkdirSync(backupRoot, { recursive: true });

  symlinkSync(outside, join(root, "linked"));
  const linked = join(backupRoot, "linked");
  mkdirSync(linked, { recursive: true });
  writeFileSync(join(linked, "payload"), "crafted");
  writeFileSync(`${linked}.target`, "linked/escaped\n");

  const outsideBackup = join(outside, "backup");
  mkdirSync(outsideBackup, { recursive: true });
  writeFileSync(join(outsideBackup, "payload"), "crafted");
  symlinkSync(outsideBackup, join(backupRoot, "linked-backup"));
  writeFileSync(join(backupRoot, "linked-backup.target"), "safe-target\n");

  const result = recoverInstallation(root);
  assert.equal(result.restored.length, 0);
  assert.equal(result.skipped.length, 2);
  assert.ok(result.skipped.every((entry) => /symlink/.test(entry.reason)));
  assert.equal(existsSync(join(outside, "escaped")), false);
  assert.equal(existsSync(join(root, "safe-target")), false);
  assert.equal(readFileSync(sentinel, "utf8"), "untouched");
});

test("the lock rejects a live installer and recovery clears a dead one", () => {
  const root = join(work, "locked");
  const lock = new InstallLock(root);
  lock.acquire();
  assert.throws(() => new InstallLock(root).acquire(), /another installer is running/);
  lock.release();
  writeFileSync(join(root, ".install.lock"), "999999\n");
  mkdirSync(join(root, ".install-staging"), { recursive: true });
  writeFileSync(join(root, ".install-staging", "junk"), "x");
  const recovered = recoverInstallation(root);
  assert.equal(existsSync(join(root, ".install.lock")), false);
  assert.equal(recovered.stagingRemoved, true);
});

test("disk checks use the filesystem and report shortfalls before mutation", () => {
  const free = checkDiskSpace(work, 0);
  assert.ok(free > 0);
  assert.throws(() => checkDiskSpace(work, free * 4), /insufficient disk space/);
});

test("managed JDK download uses platform archive roots", async () => {
  const layouts = {
    linux: { "jdk-21/bin/java": "#!/bin/sh\n" },
    darwin: { "jdk-21/Contents/Home/bin/java": "#!/bin/sh\n" },
  };
  for (const [platform, entries] of Object.entries(layouts)) {
    const root = join(work, `managed-jdk-${platform}`);
    const archive = buildFixtureZip(entries);
    const checksum = createHash("sha256").update(archive).digest("hex");
    const asset = [{
      version: { semver: "21.0.1" },
      binary: { package: { link: `https://example.test/jdk-${platform}.zip`, checksum, name: "jdk.zip" } },
    }];
    const fetchImpl = async (url) =>
      new Response(url.includes("api.adoptium.net") ? JSON.stringify(asset) : archive, { status: 200 });
    const result = await runInstall({
      root,
      profile: "custom",
      capabilities: ["no-core", "java"],
      pins,
      platform,
      // Missing host Java on Windows must fall back to the managed JDK too.
      exec: platform === "linux"
        ? () => { throw new Error("java -version failed (exit null: ENOENT)"); }
        : () => "",
      fetchImpl,
    });
    assert.equal(result.components.java.reused, false);
    assert.equal(existsSync(join(root, ".toolchain/jdk/bin/java")), true);
    const envSh = readFileSync(join(root, ".toolchain/env.sh"), "utf8");
    assert.match(envSh, /export JAVA_HOME=/);
    assert.match(envSh, /env\.sh|jdk[/\\]bin/);
    const envPs = readFileSync(join(root, ".toolchain/env.ps1"), "utf8");
    assert.match(envPs, /\$env:JAVA_HOME =/);
    assert.match(envPs, /jdk[/\\]bin/);
  }
});

test("generated toolchain env exports installed homes and PATH directories", () => {
  const root = join(work, "env-fixture");
  const installRoot = join(root, ".toolchain");
  mkdirSync(join(installRoot, "jdk", "bin"), { recursive: true });
  mkdirSync(join(installRoot, "gradle", "bin"), { recursive: true });
  mkdirSync(join(installRoot, "maestro", "bin"), { recursive: true });
  mkdirSync(join(installRoot, "android-sdk", "cmdline-tools", "latest", "bin"), { recursive: true });
  mkdirSync(join(installRoot, "android-sdk", "sdk", "platform-tools"), { recursive: true });
  mkdirSync(join(installRoot, "android-sdk", "sdk", "build-tools", "36.0.0"), { recursive: true });
  const manifest = {
    components: {
      java: { paths: [".toolchain/jdk"] },
      "android-sdk": { paths: [".toolchain/android-sdk"] },
      gradle: { paths: [".toolchain/gradle"] },
      maestro: { paths: [".toolchain/maestro"] },
    },
  };
  writeToolchainEnv({ repoRoot: root, installRoot, manifest });
  const sh = readFileSync(join(installRoot, "env.sh"), "utf8");
  assert.match(sh, /export JAVA_HOME=/);
  assert.match(sh, /export ANDROID_HOME=.*[/\\]sdk'/);
  assert.match(sh, /export ANDROID_SDK_ROOT=/);
  assert.match(sh, /export GRADLE_HOME=/);
  assert.match(sh, /export MAESTRO_HOME=/);
  assert.match(sh, /export GRADLE_USER_HOME=/);
  assert.match(sh, /platform-tools/);
  assert.match(sh, /build-tools[/\\]36\.0\.0/);
  const ps = readFileSync(join(installRoot, "env.ps1"), "utf8");
  assert.match(ps, /\$env:ANDROID_HOME =/);
  assert.match(ps, /\$env:PATH = .*platform-tools/);
  writeToolchainEnv({ repoRoot: root, installRoot, manifest: { components: {} } });
  assert.equal(existsSync(join(installRoot, "env.sh")), false);
  assert.equal(existsSync(join(installRoot, "env.ps1")), false);
});

test("native Windows MCP launcher avoids Git Bash and loads env.ps1", () => {
  const source = readFileSync(join(REPO, "scripts", "run-mcp.ps1"), "utf8");
  assert.match(source, /env\.ps1/);
  assert.match(source, /build-state\.mjs/);
  assert.match(source, /dist\\index\.js/);
  assert.doesNotMatch(source, /\bbash\b/i);
});

test("Windows batch command lines quote spaced executables and args", () => {
  assert.equal(
    batchCommandLine("C:\\Users\\My Name\\sdkmanager.bat", ["--licenses", "--sdk_root=C:\\A B"]),
    '"C:\\Users\\My Name\\sdkmanager.bat" "--licenses" "--sdk_root=C:\\A B"',
  );
  assert.match(batchCommandLine("x.bat", ["--token=%PATH%"]), /%%PATH%%/);
  assert.throws(() => batchCommandLine("x.bat", ['--x="a b"']), /quotes or control/);
});

test("Windows defaultExec runs a spaced .bat path and argument", { skip: process.platform !== "win32" }, () => {
  const dir = join(work, "space bin ü 工具");
  mkdirSync(dir, { recursive: true });
  const bat = join(dir, "echo-args.cmd");
  writeFileSync(bat, "@echo off\r\necho %~1^|%~2\r\n");
  const output = defaultExec(bat, ["hello world", "second"], { stdio: "pipe" });
  assert.equal(output.trim(), "hello world|second");
});

test("reused host JDK is not recorded as an owned installation path", async () => {
  const root = join(work, "host-jdk");
  const result = await runInstall({
    root,
    profile: "custom",
    capabilities: ["no-core", "java"],
    pins,
    exec: () => 'openjdk version "21.0.1" 2024-01-16\n',
    fetchImpl: async () => { throw new Error("must not download"); },
  });
  assert.equal(result.components.java.reused, true);
  assert.deepEqual(readManifest(join(root, ".toolchain")).components.java.paths, []);
});
