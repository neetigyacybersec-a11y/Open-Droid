// ISSUE-150: doctor JSON, schema, capability semantics and conservative repair.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { collectDoctor, DOCTOR_SCHEMA, formatDoctor } from "../scripts/installer/doctor.mjs";
import { readManifest, writeManifest } from "../scripts/installer/manifest.mjs";
import { repairPlan, runRepair } from "../scripts/repair.mjs";

const REPO = resolve(import.meta.dirname, "..");
const work = mkdtempSync(join(tmpdir(), "doctor-"));
test.after(() => rmSync(work, { recursive: true, force: true }));
const schema = JSON.parse(readFileSyncText(join(REPO, "install", "doctor.schema.json")));
function readFileSyncText(path) {
  return readFileSyncLocal(path);
}
import { readFileSync as readFileSyncLocal } from "node:fs";

function validate(instance, definition, path = "$") {
  if (definition.const !== undefined) assert.equal(instance, definition.const, path);
  if (definition.enum) assert.ok(definition.enum.includes(instance), `${path}: ${instance}`);
  const types = definition.type ? [].concat(definition.type) : [];
  if (types.length) {
    const actual = Array.isArray(instance) ? "array" : instance === null ? "null" : typeof instance;
    assert.ok(types.includes(actual) || (actual === "object" && types.includes("object")), `${path}: ${actual}`);
  }
  if (definition.properties && typeof instance === "object" && instance !== null) {
    for (const required of definition.required ?? []) assert.ok(required in instance, `${path}.${required}`);
    if (definition.additionalProperties === false) {
      for (const key of Object.keys(instance)) assert.ok(key in definition.properties, `${path}.${key} is not in the schema`);
    }
    for (const [key, child] of Object.entries(definition.properties)) {
      if (key in instance) validate(instance[key], child, `${path}.${key}`);
    }
  }
  if (definition.items && Array.isArray(instance)) {
    instance.forEach((item, index) => validate(item, definition.items, `${path}[${index}]`));
  }
}

function lookupFound(name) {
  return ["/bin/true", null][0];
}
test("doctor JSON validates against the committed schema", () => {
  const root = join(work, "repo");
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(
    join(root, "docs", "tool-catalogue.md"),
    ["adb_install", "gradle_task", "apk_info"]
      .map((name) => `| \`${name}\` | \`read-only\` | \`read-only\` | none | yes | \`mcp\` |`)
      .join("\n"),
  );
  const report = collectDoctor({
    root,
    platform: "linux",
    lookup: (name) => (name === "adb" ? "/bin/true" : null),
  });
  assert.equal(report.schema, DOCTOR_SCHEMA);
  validate(report, schema);
  assert.equal(report.device.status, "absent");
  assert.ok(report.registeredTools.includes("gradle_task"));
  assert.ok(!report.runnableTools.includes("gradle_task"));
  assert.match(formatDoctor(report), /registered tools: \d+; runnable: \d+/);
});

test("doctor lists every catalogue tool instead of a fixed ten (audit 9)", () => {
  const root = join(work, "doctor-catalogue");
  mkdirSync(join(root, "docs"), { recursive: true });
  const names = ["android_test_plan", "privacy_scan", "adb_battery", "tool_catalog"];
  writeFileSync(
    join(root, "docs", "tool-catalogue.md"),
    names.map((name) => `| \`${name}\` | \`read-only\` | \`read-only\` | none | yes | \`mcp\` |`).join("\n"),
  );
  const report = collectDoctor({ root, platform: "linux", lookup: () => null });
  assert.deepEqual(report.registeredTools, names);
  // Host-only tools run without a binary; adb_battery needs the missing adb.
  assert.deepEqual(report.runnableTools, ["android_test_plan", "privacy_scan", "tool_catalog"]);
  assert.match(formatDoctor(report), /registered tools: 4; runnable: 3/);
});

// ISSUE-183: on Windows, URL.pathname starts with /C:/..., which the path
// resolver turns into a root-relative path rather than the real drive path.
// These entry points run natively on the Windows CI job with the real checkout.
test("CLI entry points default to the actual checkout root", () => {
  const checkout = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const expected = join(checkout, ".toolchain");
  // doctor exits non-zero when a capability is missing; its JSON is still
  // the contract under test, so do not treat that status as a spawn failure.
  const cli = (name, args = []) => {
    const spawned = spawnSync(process.execPath, [join(REPO, "scripts", name), ...args], {
      cwd: REPO,
      encoding: "utf8",
    });
    assert.equal(spawned.error, undefined);
    return JSON.parse(spawned.stdout);
  };
  assert.equal(cli("doctor-json.mjs").installation.root, expected);
  assert.equal(cli("uninstall.mjs", ["--dry-run"]).installRoot, expected);
  // A wrong REPO makes buildState stale and inserts a bogus build stage.
  assert.deepEqual(cli("repair.mjs", ["--dry-run", "--component", "java"]).stages, []);
});

test("managed executables are found even when absent from PATH", () => {
  const root = join(work, "managed-repo");
  const installRoot = join(root, ".toolchain");
  mkdirSync(join(installRoot, "bin"), { recursive: true });
  writeFileSync(join(installRoot, "bin", "gradle"), "#!/bin/sh\n");
  writeManifest(installRoot, {
    schema: 1,
    profile: "core",
    components: { gradle: { required: true, paths: [".toolchain/bin/gradle"] } },
  });
  const report = collectDoctor({ root, installRoot, platform: "linux", lookup: () => null });
  const gradle = report.capabilities.find((c) => c.id === "gradle");
  assert.equal(gradle.status, "path-only");
  assert.equal(gradle.managed, join(installRoot, "bin", "gradle"));
  assert.equal(gradle.provenance, "managed");
  assert.match(gradle.diagnostic, /not on PATH/);
  assert.ok(report.summary.missing.includes("gradle"));
});


test("managed JDK and Android SDK binaries resolve without PATH", () => {
  const root = join(work, "managed-sdk-repo");
  const installRoot = join(root, ".toolchain");
  mkdirSync(join(installRoot, "jdk", "bin"), { recursive: true });
  mkdirSync(join(installRoot, "android-sdk", "sdk", "build-tools", "36.0.0"), { recursive: true });
  writeFileSync(join(installRoot, "jdk", "bin", "java"), "#!/bin/sh\n");
  writeFileSync(join(installRoot, "android-sdk", "sdk", "build-tools", "36.0.0", "aapt2"), "#!/bin/sh\n");
  writeFileSync(join(root, "versions.env"), "ANDROID_BUILD_TOOLS=36.0.0\nJAVA_MAJOR=21\n");
  writeManifest(installRoot, {
    schema: 1,
    profile: "core",
    components: {
      java: { required: true, paths: [".toolchain/jdk"] },
      "android-sdk": { required: true, paths: [".toolchain/android-sdk"] },
    },
  });
  const report = collectDoctor({ root, installRoot, platform: "linux", lookup: () => null });
  const find = (id) => report.capabilities.find((c) => c.id === id);
  assert.equal(find("java").managed, join(installRoot, "jdk", "bin", "java"));
  assert.equal(
    find("aapt2").managed,
    join(installRoot, "android-sdk", "sdk", "build-tools", "36.0.0", "aapt2"),
  );
  assert.equal(find("mitmdump").required, false, "mitmproxy is part of the optional frida capability");
});

test("a malformed or missing manifest degrades to host-only checks", () => {
  const root = join(work, "no-manifest");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "install-manifest.json"), "{ not json");
  const report = collectDoctor({ root, platform: "linux", lookup: () => null });
  assert.equal(report.installation.manifestPresent, false);
  assert.equal(readManifest(root), null);
  assert.equal(report.summary.ok, false);
});

test("repair is dry-run by default, named and confirmed before mutation", async () => {
  const report = collectDoctor({
    root: work,
    platform: "linux",
    lookup: (name) => (name === "node" ? "/bin/true" : null),
  });
  const plan = repairPlan(report, "gradle");
  assert.ok(plan.some((stage) => stage.stage === "reinstall"));
  const preview = await runRepair({ component: "gradle", report, install: async () => ({ ok: true }) });
  assert.equal(preview.dryRun, true);
  assert.ok(preview.results.every((r) => r.status === "planned" || r.status === "manual"));
  await assert.rejects(
    () => runRepair({ component: "gradle", dryRun: false, report, install: async () => ({}) }),
    /requires --yes/,
  );
  await assert.rejects(
    () => runRepair({ component: "unknown", report, install: async () => ({}) }),
    /unknown component/,
  );
  const applied = await runRepair({
    component: "gradle",
    dryRun: false,
    yes: true,
    report,
    install: async (options) => {
      assert.equal(options.capabilities[1], "gradle");
      return { changed: true };
    },
  });
  assert.ok(applied.results.some((r) => r.stage === "reinstall" && r.status === "done"));
});

test("a failed repair stage is reported and stops subsequent stages", async () => {
  const report = collectDoctor({ root: work, platform: "linux", lookup: () => null });
  const result = await runRepair({
    component: "jadx",
    dryRun: false,
    yes: true,
    report,
    install: async () => {
      throw new Error("download failed");
    },
  });
  assert.equal(result.results[0].status, "failed");
  assert.match(result.results[0].detail, /download failed/);
});

test("adb capability resolves host or managed adb and exposes device tools", () => {
  const root = join(work, "adb-repo");
  const installRoot = join(root, ".toolchain");
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(
    join(root, "docs", "tool-catalogue.md"),
    "| `adb_devices` | `read-only` | `read-only` | none | yes | `mcp` |\n",
  );
  mkdirSync(join(installRoot, "android-sdk", "sdk", "platform-tools"), { recursive: true });
  writeFileSync(join(installRoot, "android-sdk", "sdk", "platform-tools", "adb"), "#!/bin/sh\n");
  writeManifest(installRoot, {
    schema: 1,
    profile: "core",
    components: { "android-sdk": { required: true, paths: [".toolchain/android-sdk"] } },
  });
  const managed = collectDoctor({ root, installRoot, platform: "linux", lookup: () => null });
  const capability = managed.capabilities.find((c) => c.id === "adb");
  assert.equal(capability.provenance, "managed");
  assert.equal(capability.path, join(installRoot, "android-sdk", "sdk", "platform-tools", "adb"));
  assert.equal(managed.device.adb, capability.path);
  assert.ok(managed.runnableTools.includes("adb_devices"));
  const host = collectDoctor({
    root,
    installRoot,
    platform: "linux",
    lookup: (name) => (name === "adb" ? "/usr/bin/adb" : null),
  });
  const hostAdb = host.capabilities.find((c) => c.id === "adb");
  assert.equal(hostAdb.status, "ok");
  assert.equal(hostAdb.provenance, "host");
  assert.ok(host.runnableTools.includes("adb_devices"));
});
