#!/usr/bin/env node
// ISSUE-159: stage and verify a real interrupted install on clean-host runners.
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = resolve(fileURLToPath(new URL("..", import.meta.url)));

function probeRelativePath() {
  const manager = process.platform === "win32" ? "sdkmanager.bat" : "sdkmanager";
  return join("android-sdk", "cmdline-tools", "latest", "bin", manager);
}

export function stageInterruption(root) {
  const installRoot = resolve(root);
  const relative = probeRelativePath();
  const target = join(installRoot, relative);
  assert.ok(existsSync(target), `healthy install is missing ${relative}`);
  const backup = join(installRoot, ".install-backup", "clean-host-probe");
  mkdirSync(dirname(backup), { recursive: true });
  copyFileSync(target, backup);
  writeFileSync(`${backup}.target`, `${relative}\n`);
  rmSync(target, { force: true });
  writeFileSync(join(installRoot, ".install.lock"), "999999\n");
  mkdirSync(join(installRoot, ".install-staging", "partial"), { recursive: true });
  writeFileSync(join(installRoot, ".install-staging", "partial", "junk"), "partial\n");
  return { stage: "interrupt", root: installRoot, probe: relative };
}

export function verifyRecovery(root) {
  const installRoot = resolve(root);
  const target = join(installRoot, probeRelativePath());
  assert.ok(existsSync(target), "recovery did not leave a usable probe file");
  assert.equal(existsSync(join(installRoot, ".install.lock")), false, "stale lock was not cleared");
  assert.equal(existsSync(join(installRoot, ".install-staging")), false, "partial staging was not removed");
  return { stage: "verify-recovery", root: installRoot, ok: true };
}

const argv = process.argv.slice(2);
const value = (flag) => {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : undefined;
};

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  const root = resolve(value("--root") ?? join(REPO, ".toolchain"));
  const stage = value("--stage");
  const result =
    stage === "interrupt"
      ? stageInterruption(root)
      : stage === "verify"
        ? verifyRecovery(root)
        : (() => {
            throw new Error(`unknown stage: ${stage ?? "(missing)"} (expected interrupt or verify)`);
          })();
  console.log(JSON.stringify(result));
}
