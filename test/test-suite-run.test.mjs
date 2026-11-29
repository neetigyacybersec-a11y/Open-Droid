// ISSUE-32: unified test-suite runner: discovery, per-suite execution, failure
// triage, artifact scanning, exit-code preservation and skipped-with-reason.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderTestSuiteRun, runSuite } from "../dist/testSuiteRunner.js";
import { TOOL_REGISTRY } from "../dist/registry.js";
import { ToolSchemas } from "../dist/tools.js";

const XML = `<?xml version="1.0" encoding="UTF-8"?>
<testsuite name="com.example.NotesTest" tests="2" failures="1">
  <testcase name="savesNote" classname="com.example.NotesTest" time="0.12"/>
  <testcase name="duplicateSave" classname="com.example.NotesTest" time="0.31">
    <failure message="expected: &lt;1&gt; but was: &lt;2&gt;" type="junit.framework.AssertionFailedError">java.lang.AssertionError: expected: &lt;1&gt; but was: &lt;2&gt;
  at com.example.NotesTest.duplicateSave(NotesTest.kt:42)</failure>
  </testcase>
</testsuite>`;

function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), "od-test-suite-"));
  for (const [path, content] of Object.entries(files)) {
    const target = join(root, path);
    mkdirSync(target.slice(0, target.lastIndexOf("/")) || root, { recursive: true });
    writeFileSync(target, content);
  }
  return root;
}

function tree(root) {
  const walk = (dir) =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(join(dir, e.name)) : [e.name],
    );
  return walk(root).sort();
}

function fakeRunner(impl) {
  const calls = [];
  const runner = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return impl(cmd, args, opts);
  };
  return { runner, calls };
}

const UNIT_FIXTURE = {
  "settings.gradle.kts": 'rootProject.name = "app"\ninclude(":app")\n',
  "app/build.gradle.kts": `plugins { id("com.android.application") }
android { compileSdk = 35 }
dependencies { testImplementation("junit:junit:4.13.2") }
`,
  "app/src/test/java/com/demo/MathTest.kt": "class MathTest\n",
  "app/src/main/java/com/demo/Math.kt": "class Math\n",
};

test("unit suite is discovered and executed via gradle testDebugUnitTest", async () => {
  const root = fixture(UNIT_FIXTURE);
  try {
    const { runner, calls } = fakeRunner(() => ({ code: 0, stdout: "", stderr: "" }));
    const report = await runSuite({ projectPath: root }, runner);
    assert.equal(report.status, "ok");
    assert.equal(report.suites.length, 1);
    assert.equal(report.suites[0].name, "unit");
    assert.equal(report.suites[0].status, "ran");
    assert.equal(report.suites[0].exitCode, 0);
    // ISSUE-146: on Windows the resolved invocation is `cmd.exe /d /s /c "<argv>"`.
    const cmdline = [calls[0].cmd, ...calls[0].args].join(" ");
    assert.match(cmdline, /gradle.*:app:testDebugUnitTest/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("failing suite reports exit codes, failure summary with test id and stack", async () => {
  const root = fixture(UNIT_FIXTURE);
  try {
    const { runner } = fakeRunner(() => {
      // Emit fresh XML at run time, like Gradle would.
      const dir = join(root, "app", "build", "test-results", "testDebugUnitTest");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "results.xml"), XML);
      return { code: 1, stdout: "", stderr: "test failed" };
    });
    const report = await runSuite({ projectPath: root }, runner);
    assert.equal(report.suites[0].status, "ran");
    assert.equal(report.suites[0].exitCode, 1);
    assert.equal(report.suites[0].passed, 1);
    assert.equal(report.suites[0].failed, 1);
    assert.equal(report.passed, 1);
    assert.equal(report.failed, 1);
    const summary = report.suites[0].failureSummary[0];
    assert.equal(summary.testId, "com.example.NotesTest.duplicateSave");
    assert.ok(summary.stackLines.some((line) => line.includes("NotesTest.kt:42")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("standard AGP connected-test XML directory is parsed (173)", async () => {
  const root = fixture({
    ...UNIT_FIXTURE,
    "app/src/androidTest/java/com/demo/UiTest.kt": "class UiTest\n",
  });
  try {
    const { runner } = fakeRunner(() => {
      const dir = join(root, "app", "build", "outputs", "androidTest-results", "connected");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "results.xml"), XML);
      return { code: 0, stdout: "", stderr: "" };
    });
    const report = await runSuite({ projectPath: root, suite: "instrumented" }, runner);
    const suite = report.suites.find((item) => item.name === "instrumented");
    assert.ok(suite, "instrumented suite discovered");
    assert.equal(suite.passed, 1);
    assert.equal(suite.failed, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a byte-identical rewrite is still counted as a current-run result (173)", async () => {
  const root = fixture(UNIT_FIXTURE);
  try {
    const dir = join(root, "app", "build", "test-results", "testDebugUnitTest");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "results.xml"), XML);
    const { runner } = fakeRunner(() => {
      writeFileSync(join(dir, "results.xml"), XML);
      return { code: 0, stdout: "", stderr: "" };
    });
    const report = await runSuite({ projectPath: root, suite: "unit" }, runner);
    assert.equal(report.suites[0].passed, 1);
    assert.equal(report.suites[0].failed, 1);
    assert.equal(report.unknown, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pre-seeded XML is not counted as a fresh result", async () => {
  const root = fixture({
    ...UNIT_FIXTURE,
    "app/build/test-results/testDebugUnitTest/results.xml": XML,
  });
  try {
    const { runner } = fakeRunner(() => ({ code: 0, stdout: "", stderr: "" }));
    const report = await runSuite({ projectPath: root }, runner);
    assert.equal(report.passed, 0, "stale XML must not be reported as fresh evidence");
    assert.equal(report.failed, 0);
    assert.deepEqual(report.suites[0].artifactXmls, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("multi-module projects run every module's unit suite", async () => {
  const root = fixture({
    "settings.gradle.kts": 'rootProject.name = "multi"\ninclude(":app")\ninclude(":lib")\n',
    "app/build.gradle.kts": `plugins { id("com.android.application") }\ndependencies { testImplementation("junit:junit:4.13.2") }\n`,
    "lib/build.gradle.kts": `plugins { id("java-library") }\ndependencies { testImplementation("junit:junit:4.13.2") }\n`,
    "app/src/test/java/com/demo/AppTest.kt": "class AppTest\n",
    "lib/src/test/java/com/demo/LibTest.kt": "class LibTest\n",
  });
  try {
    const { runner, calls } = fakeRunner(() => ({ code: 0, stdout: "", stderr: "" }));
    const report = await runSuite({ projectPath: root }, runner);
    assert.equal(report.suites.length, 2, "one unit suite per module");
    const commands = calls.map((c) => c.args.join(" "));
    assert.ok(commands.some((c) => c.includes(":app:testDebugUnitTest")));
    assert.ok(commands.some((c) => c.includes(":lib:test")), "JVM modules use the standard test task");
    assert.ok(!commands.some((c) => c.includes(":lib:testDebugUnitTest")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("suite selection works against a task-discovery fixture, not a permissive fake", async () => {
  const root = fixture({
    "settings.gradle.kts": 'rootProject.name = "multi"\ninclude(":app")\ninclude(":core")\n',
    "app/build.gradle.kts": `plugins { id("com.android.application") }\ndependencies { testImplementation("junit:junit:4.13.2") }\n`,
    "core/build.gradle.kts": `plugins { id("org.jetbrains.kotlin.jvm") }\ndependencies { testImplementation("junit:junit:4.13.2") }\n`,
    "app/src/test/java/com/demo/AppTest.kt": "class AppTest\n",
    "core/src/test/java/com/demo/CoreTest.kt": "class CoreTest\n",
  });
  try {
    // Model Gradle task availability: Android modules only have
    // testDebugUnitTest; JVM modules only have test.
    const runner = async (_cmd, args) => {
      const task = args.find((arg) => /^:[^:]+:test/.test(arg));
      if (!task) return { code: 0, stdout: "", stderr: "" };
      const [, module, name] = task.split(":");
      const build = readFileSync(join(root, module, "build.gradle.kts"), "utf8");
      const available = name === "testDebugUnitTest" ? /com\.android/.test(build) : /kotlin|java/.test(build);
      return {
        code: available ? 0 : 1,
        stdout: "",
        stderr: available ? "" : `Task '${name}' not found in project ':${module}'`,
      };
    };
    const report = await runSuite({ projectPath: root }, runner);
    assert.equal(report.status, "ok", "no missing-task error on a mixed Android/JVM project");
    assert.deepEqual(
      report.suites.filter((s) => s.status === "ran").map((s) => s.exitCode),
      [0, 0],
    );
    assert.ok(report.commands.some((c) => c.includes(":app:testDebugUnitTest")));
    assert.ok(report.commands.some((c) => c.includes(":core:test")));
    assert.ok(!report.commands.some((c) => c.includes(":core:testDebugUnitTest")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("unsupported module types are skipped with a reason", async () => {
  const root = fixture({
    "settings.gradle.kts": 'include(":scripts")\n',
    "scripts/build.gradle.kts": `plugins { base }\ndependencies { testImplementation("junit:junit:4.13.2") }\n`,
    "scripts/src/test/java/com/demo/ScriptTest.kt": "class ScriptTest\n",
  });
  try {
    const { runner, calls } = fakeRunner(() => ({ code: 0, stdout: "", stderr: "" }));
    const report = await runSuite({ projectPath: root, suite: "unit" }, runner);
    assert.equal(report.status, "skipped");
    assert.equal(calls.length, 0, "no test command is attempted for an unsupported plugin");
    assert.match(report.suites[0].reason, /unsupported/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("continueOnFailure=false promotes failures to status=failed; default keeps partial", async () => {
  const root = fixture(UNIT_FIXTURE);
  try {
    const partial = await runSuite({ projectPath: root }, fakeRunner(() => ({ code: 1 })).runner);
    assert.equal(partial.status, "partial");
    const strict = await runSuite({ projectPath: root, continueOnFailure: false }, fakeRunner(() => ({ code: 1 })).runner);
    assert.equal(strict.status, "failed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("missing suites are reported as skipped with a reason; nothing is invented", async () => {
  const root = fixture(UNIT_FIXTURE);
  try {
    const { runner } = fakeRunner(() => ({ code: 0 }));
    const report = await runSuite({ projectPath: root, suite: "maestro" }, runner);
    assert.equal(report.suites.length, 1);
    assert.equal(report.suites[0].name, "maestro");
    assert.equal(report.suites[0].status, "skipped");
    assert.ok(report.suites[0].reason, "reason present");
    assert.equal(report.status, "skipped");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("maestro suite is discovered from flows and invoked via `maestro test <flows>`", async () => {
  const root = fixture({
    ...UNIT_FIXTURE,
    "maestro/smoke.yaml": 'appId: com.example.starter\n- launchApp\n',
  });
  try {
    const { runner, calls } = fakeRunner(() => ({ code: 0 }));
    const report = await runSuite({ projectPath: root, suite: "maestro" }, runner);
    assert.equal(report.status, "ok");
    assert.equal(report.suites[0].name, "maestro");
    assert.match(calls[0].cmd, /maestro/i);
    assert.ok(calls[0].args.slice(0, 2).join(" ").includes("test"));
    assert.ok(calls[0].args.some((a) => a.includes("smoke.yaml")), "flow path passed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("'ui' is an alias of 'instrumented' when a module has src/androidTest", async () => {
  const root = fixture({
    ...UNIT_FIXTURE,
    "app/build.gradle.kts": `plugins { id("com.android.application") }\ndependencies { androidTestImplementation("androidx.test.ext:junit:1.1.1") }\n`,
    "app/src/androidTest/java/com/demo/UiTest.kt": "class UiTest\n",
  });
  try {
    const { runner } = fakeRunner(() => ({ code: 0 }));
    const report = await runSuite({ projectPath: root, suite: "ui" }, runner);
    assert.ok(report.suites.some((s) => s.name === "instrumented"), `suites: ${report.suites.map((s) => s.name)}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("benchmark is reported as skipped with a reason (not implemented)", async () => {
  const root = fixture(UNIT_FIXTURE);
  try {
    const { runner } = fakeRunner(() => ({ code: 0 }));
    const report = await runSuite({ projectPath: root, suite: "benchmark" }, runner);
    assert.equal(report.status, "skipped");
    assert.equal(report.suites[0].status, "skipped");
    assert.match(report.suites[0].reason, /not implemented/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("offline flag and gradleArgs are appended to gradle commands", async () => {
  const root = fixture(UNIT_FIXTURE);
  try {
    const { runner, calls } = fakeRunner(() => ({ code: 0 }));
    await runSuite({ projectPath: root, offline: true, gradleArgs: ["--no-daemon"] }, runner);
    const cmdline = [calls[0].cmd, ...calls[0].args].join(" ");
    assert.match(cmdline, /gradle.*:app:testDebugUnitTest/);
    assert.match(cmdline, /--offline/, "offline appended");
    assert.match(cmdline, /--no-daemon/, "extra gradle args appended");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("module filter restricts execution to the selected module", async () => {
  const root = fixture({
    ...UNIT_FIXTURE,
    "settings.gradle.kts": 'rootProject.name = "app"\ninclude(":app", ":lib")\n',
    "lib/build.gradle.kts": 'plugins { id("com.android.library") }\n',
  });
  try {
    const { runner } = fakeRunner(() => ({ code: 0 }));
    const report = await runSuite({ projectPath: root, module: ":app" }, runner);
    assert.ok(report.suites.length > 0);
    for (const suite of report.suites) assert.equal(suite.name, "unit");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runner is read-only; render contains status line", async () => {
  const root = fixture(UNIT_FIXTURE);
  try {
    const before = tree(root);
    const { runner } = fakeRunner(() => ({ code: 0 }));
    const report = await runSuite({ projectPath: root }, runner);
    assert.deepEqual(tree(root), before);
    assert.match(renderTestSuiteRun(report), /^status=/m);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("continueOnFailure=false stops after the first failed suite (audit 5)", async () => {
  const root = fixture({
    ...UNIT_FIXTURE,
    "app/src/androidTest/java/com/demo/MathAndroidTest.kt": "class MathAndroidTest\n",
  });
  try {
    const { runner, calls } = fakeRunner(() => ({ code: 1, stdout: "", stderr: "fail" }));
    const report = await runSuite(
      { projectPath: root, suite: "all", continueOnFailure: false },
      runner,
    );
    assert.equal(report.status, "failed");
    assert.deepEqual(report.suites.map((suite) => suite.name), ["unit", "instrumented"]);
    const stopped = report.suites[1];
    assert.equal(stopped.status, "skipped");
    assert.match(String(stopped.reason), /stopped after earlier failure/);
    assert.equal(calls.length, 1, "later suites must not run after a failure");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("gradleArgs and offline apply to every Gradle-backed suite (audit 6)", async () => {
  const root = fixture({
    ...UNIT_FIXTURE,
    "app/src/androidTest/java/com/demo/MathAndroidTest.kt": "class MathAndroidTest\n",
  });
  try {
    const { runner, calls } = fakeRunner(() => ({ code: 0, stdout: "", stderr: "" }));
    const report = await runSuite(
      { projectPath: root, suite: "all", gradleArgs: ["--info"], offline: true },
      runner,
    );
    assert.equal(report.status, "ok");
    assert.equal(calls.length, 2);
    for (const call of calls) {
      const cmdline = [call.cmd, ...call.args].join(" ");
      assert.match(cmdline, /--info/, cmdline);
      assert.match(cmdline, /--offline/, cmdline);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("registry registers android_test_suite_run as an expert destructive runner tool", () => {
  const entry = TOOL_REGISTRY.find((t) => t.name === "android_test_suite_run");
  assert.ok(entry, "android_test_suite_run is registered");
  assert.equal(entry.risk, "destructive");
  assert.equal(entry.approval, "expert");
  assert.equal(entry.unattended, false);
  assert.ok(entry.tests.includes("test/test-suite-run.test.mjs"));
  assert.ok(entry.paths.some((p) => p.field === "projectPath"));
  const schema = ToolSchemas.testSuiteRun;
  assert.ok(schema.safeParse({ projectPath: "/tmp/x" }).success);
  assert.ok(!schema.safeParse({}).success, "projectPath required");
  assert.ok(schema.safeParse({ projectPath: "/tmp/x", suite: "ui" }).success);
  assert.ok(!schema.safeParse({ projectPath: "/tmp/x", suite: "benchmark", continueOnFailure: "yes" }).success);
  assert.ok(!schema.safeParse({ projectPath: "/tmp/x", timeoutMs: -1 }).success);
});
