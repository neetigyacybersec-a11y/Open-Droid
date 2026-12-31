// ISSUE-159: deterministic installer lifecycle coverage on every supported host.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildFixtureZip,
  hostSupport,
  runPrLifecycle,
} from "../scripts/installer-lifecycle.mjs";
import { stageInterruption, verifyRecovery } from "../scripts/clean-host-stage.mjs";
import { extractArchive, stripRoot } from "../scripts/installer/archive.mjs";
import { copyTree } from "../scripts/installer/copy.mjs";

test("host support reports unsupported operating systems and architectures explicitly", () => {
  assert.equal(hostSupport("linux", "x64").supported, true);
  assert.equal(hostSupport("darwin", "arm64").supported, true);
  assert.equal(hostSupport("win32", "arm64").supported, true);

  const os = hostSupport("plan9", "x64");
  assert.equal(os.supported, false);
  assert.match(os.reason, /unsupported operating system: plan9/);

  const arch = hostSupport("linux", "mips");
  assert.equal(arch.supported, false);
  assert.match(arch.reason, /unsupported architecture: linux\/mips/);
});

test("unsupported hosts return an explicit report instead of running silently", async () => {
  const report = await runPrLifecycle({ platform: "plan9" });
  assert.equal(report.status, "unsupported");
  assert.equal(report.host.supported, false);
  assert.match(report.host.reason, /unsupported operating system/);
  assert.deepEqual(report.stages, []);
});

test("fixture ZIP is a valid store-only archive", () => {
  const zip = buildFixtureZip({ "a.txt": "hello" });
  assert.equal(zip.readUInt32LE(0), 0x04034b50);
  assert.ok(zip.includes(Buffer.from("a.txt")));
});

test("clean-host interruption staging leaves a recoverable state", () => {
  const root = mkdtempSync(join(tmpdir(), "clean-host-stage-"));
  try {
    const manager = process.platform === "win32" ? "sdkmanager.bat" : "sdkmanager";
    const bin = join(root, "android-sdk", "cmdline-tools", "latest", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, manager), "probe\n");
    const staged = stageInterruption(root);
    assert.equal(staged.stage, "interrupt");
    // The installer rerun restores the probe and clears installer state.
    writeFileSync(join(bin, manager), "restored\n");
    rmSync(join(root, ".install.lock"), { force: true });
    rmSync(join(root, ".install-staging"), { recursive: true, force: true });
    const verified = verifyRecovery(root);
    assert.equal(verified.ok, true);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Windows ZIP extraction avoids the PowerShell 5.1 archive overload bug", () => {
  const root = mkdtempSync(join(tmpdir(), "archive-win32-"));
  try {
    const archive = join(root, "fixture.zip");
    writeFileSync(archive, buildFixtureZip({ "a.txt": "hello" }));
    const dest = join(root, "staged");
    const calls = [];
    extractArchive({
      archive,
      dest,
      platform: "win32",
      runner: (command, args) => calls.push({ command, args }),
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, "powershell");
    assert.match(calls[0].args.join(" "), /ZipFile\]::ExtractToDirectory/);
    assert.doesNotMatch(calls[0].args.join(" "), /Expand-Archive/);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("installer lifecycle covers install, doctor, registration, update, rollback and uninstall", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "Open Droid lifecycle 工具 "));
  try {
    const report = await runPrLifecycle({ workspace });
    if (!hostSupport().supported) {
      assert.equal(report.status, "unsupported");
      assert.ok(report.host.reason);
      return;
    }
    assert.equal(report.status, "ok");
    assert.equal(report.isolated, true);
    assert.equal(report.deterministicDownloads, true);
    const stages = report.stages.map((entry) => entry.stage);
    for (const stage of [
      "plan",
      "install",
      "doctor-install",
      "register",
      "update-plan",
      "rollback",
      "failed-upgrade-preserved",
      "interrupted-recovery",
      "concurrent-lock",
      "uninstall",
    ]) {
      assert.ok(stages.includes(stage), `lifecycle must cover ${stage}`);
    }
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("copyTree copies nested Unicode trees without recursive cpSync", () => {
  const root = mkdtempSync(join(tmpdir(), "copy tree ü 工具-"));
  try {
    const source = join(root, "source ü", "nested");
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, "file ü.txt"), "payload\n");
    const target = join(root, "target 工具");
    copyTree(join(root, "source ü"), target);
    assert.equal(readFileSync(join(target, "nested", "file ü.txt"), "utf8"), "payload\n");
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("stripRoot flattens the three-level macOS JDK archive layout", () => {
  const root = mkdtempSync(join(tmpdir(), "jdk strip ü 工具-"));
  try {
    const staged = join(root, "staged");
    mkdirSync(join(staged, "jdk-21", "Contents", "Home", "bin"), { recursive: true });
    writeFileSync(join(staged, "jdk-21", "Contents", "Home", "bin", "java"), "#!/bin/sh\n");
    stripRoot(staged, 3);
    assert.equal(existsSync(join(staged, "bin", "java")), true);
    assert.equal(existsSync(join(staged, "Contents")), false);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
