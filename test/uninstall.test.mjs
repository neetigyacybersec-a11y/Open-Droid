// ISSUE-154: uninstall removes only manifest-owned resources.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { executeUninstall, planUninstall, unsafeReason } from "../scripts/uninstall.mjs";
import { writeManifest } from "../scripts/installer/manifest.mjs";
import { registerClient } from "../scripts/clients.mjs";

const REPO = resolve(import.meta.dirname, "..");
const work = mkdtempSync(join(tmpdir(), "uninstall-"));
test.after(() => rmSync(work, { recursive: true, force: true }));

function fixture(name) {
  const root = join(work, name, "repo");
  const installRoot = join(root, ".toolchain");
  mkdirSync(join(installRoot, "gradle", "bin"), { recursive: true });
  mkdirSync(join(root, "projects", "my-app"), { recursive: true });
  writeFileSync(join(installRoot, "gradle", "bin", "gradle"), "owned");
  writeFileSync(join(root, "projects", "my-app", "Main.kt"), "user work");
  writeManifest(installRoot, {
    schema: 1,
    profile: "core",
    components: {
      gradle: { required: true, paths: [".toolchain/gradle"] },
      evil: { required: false, paths: ["../projects/my-app", "/etc/passwd"] },
    },
  });
  return { root, installRoot };
}

test("dry-run lists exact paths and preserves user projects", () => {
  const { root, installRoot } = fixture("dry");
  const report = executeUninstall({ root: installRoot, project: root, home: join(work, "dry-home") });
  assert.equal(report.dryRun, true);
  assert.equal(report.deleted.length, 1);
  assert.match(report.deleted[0].path, /gradle$/);
  assert.equal(existsSync(join(root, "projects", "my-app", "Main.kt")), true);
  assert.ok(report.deleted.every((entry) => !entry.path.includes("my-app")));
});

test("apply removes owned files only and can retain categories", () => {
  const { root, installRoot } = fixture("apply");
  const kept = executeUninstall({
    root: installRoot,
    project: root,
    home: join(work, "apply-home"),
    keep: ["toolchain"],
    dryRun: false,
    yes: true,
  });
  assert.equal(kept.deleted.length, 0);
  assert.ok(kept.retained.length > 0);
  assert.equal(existsSync(join(installRoot, "gradle", "bin", "gradle")), true);
  const removed = executeUninstall({
    root: installRoot,
    project: root,
    home: join(work, "apply-home"),
    dryRun: false,
    yes: true,
  });
  assert.equal(removed.deleted.length, 1);
  assert.equal(existsSync(join(installRoot, "gradle")), false);
  assert.equal(existsSync(join(root, "projects", "my-app", "Main.kt")), true);
});

test("missing or corrupt manifests are conservative", () => {
  const root = join(work, "conservative");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "install-manifest.json"), "{ broken");
  const report = planUninstall({ root, home: join(work, "c-home") });
  assert.equal(report.conservative, true);
  assert.equal(report.deleted.length, 0);
  assert.match(report.skipped[0].reason, /manifest/);
});

test("symlinks are never followed", () => {
  const { root, installRoot } = fixture("symlink");
  const link = join(installRoot, "linked");
  try {
    symlinkSync(join(root, "projects"), link, "dir");
  } catch {
    return; // symlink creation may be restricted on the host
  }
  const manifest = JSON.parse(readFileSync(join(installRoot, "install-manifest.json"), "utf8"));
  manifest.components.linked = { required: false, paths: [".toolchain/linked"] };
  writeManifest(installRoot, manifest);
  const report = planUninstall({ root: installRoot, project: root, home: join(work, "s-home") });
  assert.ok(report.skipped.some((entry) => /symlink/.test(entry.reason)));
});

test("a descendant under a symlinked directory is skipped and external data survives", () => {
  const root = join(work, "symlink-ancestor", "repo");
  const installRoot = join(root, ".toolchain");
  const external = join(root, "projects", "important", "subdir");
  mkdirSync(external, { recursive: true });
  writeFileSync(join(external, "sentinel.txt"), "user data");
  mkdirSync(join(installRoot, "gradle"), { recursive: true });
  writeFileSync(join(installRoot, "gradle", "owned.txt"), "owned");
  try {
    symlinkSync(join(root, "projects", "important"), join(installRoot, "linked"), "dir");
  } catch {
    return; // symlink creation may be restricted on the host
  }
  writeManifest(installRoot, {
    schema: 1,
    profile: "core",
    components: {
      linked: {
        required: true,
        paths: [".toolchain/linked/subdir", ".toolchain/linked/subdir/sentinel.txt"],
      },
      gradle: { required: true, paths: [".toolchain/gradle"] },
    },
  });
  const applied = executeUninstall({
    root: installRoot,
    project: root,
    home: join(work, "sa-home"),
    dryRun: false,
    yes: true,
  });
  const skipped = applied.skipped.filter((entry) => /symlink/.test(entry.reason));
  assert.equal(skipped.length, 2, "both the directory and its file descendant are skipped");
  assert.ok(skipped.some((entry) => entry.path.endsWith("subdir")));
  assert.ok(skipped.some((entry) => entry.path.endsWith("sentinel.txt")));
  assert.ok(applied.deleted.every((entry) => !entry.path.includes("linked")));
  assert.equal(existsSync(join(external, "sentinel.txt")), true);
  assert.equal(existsSync(join(installRoot, "gradle", "owned.txt")), false);
});

test("a link swapped in after planning is rejected by the pre-deletion check", () => {
  const root = join(work, "swapped", "repo");
  const installRoot = join(root, ".toolchain");
  const owned = join(installRoot, "linked", "subdir");
  const external = join(root, "projects", "important", "subdir");
  mkdirSync(owned, { recursive: true });
  mkdirSync(external, { recursive: true });
  writeFileSync(join(owned, "sentinel.txt"), "owned");
  writeFileSync(join(external, "sentinel.txt"), "user data");
  const reason = unsafeReason(owned, installRoot, installRoot);
  assert.equal(reason, null, "a plain owned directory is removable");
  try {
    rmSync(join(installRoot, "linked"), { recursive: true, force: true });
    symlinkSync(join(root, "projects", "important"), join(installRoot, "linked"), "dir");
  } catch {
    return; // symlink creation may be restricted on the host
  }
  assert.match(
    unsafeReason(owned, installRoot, installRoot),
    /symlink/,
    "the same planned path is now unsafe",
  );
});

test("registration entries are reported and removed with the manifest", () => {
  const { root, installRoot } = fixture("registration");
  const home = join(work, "reg-home");
  const options = { home, project: root, skillsSource: join(REPO, "skills") };
  registerClient("opencode", options);
  const report = planUninstall({ root: installRoot, project: root, home });
  assert.ok(report.registrations.some((entry) => entry.client === "opencode"));
  const applied = executeUninstall({ root: installRoot, project: root, home, dryRun: false, yes: true });
  assert.ok(applied.registrations[0].removed, true);
  assert.doesNotMatch(readFileSync(join(home, ".config", "opencode", "opencode.jsonc"), "utf8"), /"android-mcp"/);
});

test("uninstall source never uses destructive Git operations", () => {
  const source = readFileSync(join(REPO, "scripts", "uninstall.mjs"), "utf8");
  assert.doesNotMatch(source, /git\s+(reset|clean|checkout)|rm\s+-rf\s+~\//i);
});

test("uninstall removes owned MCP runtime but not other repo paths", () => {
  const root = join(work, "runtime", "repo");
  const installRoot = join(root, ".toolchain");
  mkdirSync(join(root, "dist"), { recursive: true });
  mkdirSync(join(root, "node_modules", "dep"), { recursive: true });
  mkdirSync(join(root, "projects", "my-app"), { recursive: true });
  writeFileSync(join(root, "dist", "index.js"), "built");
  writeFileSync(join(root, "node_modules", "dep", "index.js"), "dep");
  writeFileSync(join(root, "projects", "my-app", "Main.kt"), "user work");
  mkdirSync(join(installRoot, "android-sdk"), { recursive: true });
  writeFileSync(join(installRoot, "android-sdk", "marker"), "managed");
  writeManifest(installRoot, {
    schema: 1,
    profile: "core",
    components: {
      "android-sdk": { required: true, paths: [".toolchain/android-sdk"] },
      mcp: { required: true, paths: ["dist", "node_modules"] },
      evil: { required: false, paths: ["projects/my-app"] },
    },
  });
  writeFileSync(join(installRoot, "env.sh"), "# stale\n");
  writeFileSync(join(installRoot, "env.ps1"), "# stale\n");
  const report = planUninstall({ root: installRoot, project: root, home: join(work, "runtime-home") });
  assert.deepEqual(
    report.deleted.map((entry) => entry.path).sort(),
    [join(root, "dist"), join(root, "node_modules"), join(installRoot, "android-sdk")].sort(),
  );
  const applied = executeUninstall({
    root: installRoot,
    project: root,
    home: join(work, "runtime-home"),
    dryRun: false,
    yes: true,
  });
  assert.equal(applied.deleted.length, 3);
  assert.equal(existsSync(join(root, "dist")), false);
  assert.equal(existsSync(join(root, "node_modules")), false);
  assert.equal(existsSync(join(installRoot, "env.sh")), false);
  assert.equal(existsSync(join(installRoot, "env.ps1")), false);
  assert.equal(readFileSync(join(root, "projects", "my-app", "Main.kt"), "utf8"), "user work");
});

test("a symlinked MCP runtime directory is never removed", () => {
  const root = join(work, "runtime-link", "repo");
  const installRoot = join(root, ".toolchain");
  mkdirSync(join(root, "projects", "my-app"), { recursive: true });
  writeFileSync(join(root, "projects", "my-app", "Main.kt"), "user work");
  mkdirSync(installRoot, { recursive: true });
  try {
    symlinkSync(join(root, "projects", "my-app"), join(root, "dist"), "dir");
  } catch {
    return; // symlink creation may be restricted on the host
  }
  writeManifest(installRoot, {
    schema: 1,
    profile: "core",
    components: { mcp: { required: true, paths: ["dist"] } },
  });
  const report = executeUninstall({
    root: installRoot,
    project: root,
    home: join(work, "runtime-link-home"),
    dryRun: false,
    yes: true,
  });
  assert.equal(report.deleted.length, 0);
  assert.ok(report.skipped.some((entry) => /symlink/.test(entry.reason)));
  assert.equal(readFileSync(join(root, "projects", "my-app", "Main.kt"), "utf8"), "user work");
});
