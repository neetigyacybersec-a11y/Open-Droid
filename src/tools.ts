import { z } from "zod";
import { constants, readFileSync, statSync, unlinkSync } from "node:fs";
import { access, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve, basename, sep } from "node:path";
import { checkWorkspacePath, createWorkspacePolicy } from "./workspace.js";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  tmpDir,
  readBase64,
  cleanup,
  validateGradleTask,
  validatePackageName,
  notOptionLike,
  serveStatePath,
  errorMessage,
} from "./util.js";
import { run, toolchainStatus, which } from "./services/process-runner.js";
import { resolveGradleExecutable, runGradle, type GradleResolution } from "./gradleExecutable.js";
import { spawnManaged } from "./services/managed-process.js";
import {
  adbArgs,
  shquote,
  validateRemotePath,
  validateIntentAction,
  validateComponent,
  resolveActivityComponent,
} from "./services/adb-client.js";
import {
  ensureCapturesDir,
  listBaselines,
  nextCapturePath,
  pruneCaptures,
  saveBaseline,
} from "./captures.js";

import { ensureServer, resolveFridaCli } from "./frida.js";
import {
  SERVER_STARTED_AT,
  STARTUP_BUILD,
  checkRestartRequired,
  readBuildIdentity,
} from "./buildInfo.js";
import { renderPrivacyReport, scanPrivacyProject } from "./privacy.js";
import { auditProjectManifest } from "./manifestAudit.js";
import { scanProjectSecrets } from "./secretScan.js";
import { renderPolicyPreflight, runPolicyPreflight } from "./policyPreflight.js";
import { generateReleaseNotes, renderReleaseNotes } from "./releaseNotes.js";
import { analyzeTestFailure, buildFailureBundle, flakyTestHistory } from "./testDiagnostics.js";
import { inspectProject } from "./projectInspect.js";
import { generateTestPlan, renderTestPlan } from "./testPlan.js";
import { renderTestSuiteRun, runSuite } from "./testSuiteRunner.js";
import {
  createCheckpoint,
  diffCheckpoint,
  listCheckpoints,
  restoreCheckpoint,
} from "./projectCheckpoint.js";
import { auditEnergyNetwork, renderEnergyReport } from "./energyNetworkAudit.js";

export { handleNetCapture, recoverCaptureSession } from "./netCapture.js";

export const ToolSchemas = {
  envCheck: z.object({}),
  gradle: z.object({
    projectPath: z.string().describe("Absolute path to the Gradle project root"),
    task: z.string().describe("Gradle task, e.g. :app:assembleDebug"),
    args: z.array(z.string()).optional().describe("Extra gradle args"),
    offline: z
      .boolean()
      .optional()
      .default(false)
      .describe("Run with --offline (vendored toolchain)"),
  }),
  adbDevices: z.object({}),
  adbScreenshot: z.object({
    deviceId: z.string().optional(),
    packageName: z
      .string()
      .optional()
      .describe("Foreground app package used in the archived capture file name"),
    outputPath: z
      .string()
      .optional()
      .describe("Where to save PNG; defaults to the persistent captures archive"),
    transient: z
      .boolean()
      .optional()
      .default(false)
      .describe("Return the PNG inline only, without retaining an archived file"),
    overwrite: z
      .boolean()
      .optional()
      .describe("Allow replacing an existing outputPath (workspace policy denies by default)"),
  }),
  adbInstall: z.object({
    apkPath: z.string().optional().describe("One APK (legacy single-file install)"),
    apkPaths: z
      .array(z.string())
      .optional()
      .describe("Complete split set: base APK first, then every required split"),
    deviceId: z.string().optional(),
  }),
  adbLaunch: z.object({
    packageName: z.string(),
    activity: z.string().optional(),
    deviceId: z.string().optional(),
  }),
  emulatorList: z.object({}),
  emulatorBoot: z.object({
    avdName: z.string(),
    headless: z.boolean().optional().default(true),
    gpu: z.string().optional().default("swiftshader_indirect"),
    scale: z
      .number()
      .min(0.1)
      .max(3)
      .optional()
      .describe("Emulator window scale (0.1-3.0) passed as -scale; use it on small/high-DPI hosts"),
    windowSize: z
      .string()
      .regex(/^\d{3,5}x\d{3,5}$/, "expected WIDTHxHEIGHT, e.g. 900x600")
      .refine((value) => {
        const [w, h] = value.split("x").map(Number);
        return w >= 200 && w <= 10000 && h >= 200 && h <= 10000;
      }, "windowSize must be between 200x200 and 10000x10000")
      .optional()
      .describe("Override the window/display geometry as WIDTHxHEIGHT (passed as -skin)"),
    timeoutSec: z
      .number()
      .int()
      .min(1)
      .max(1800)
      .optional()
      .default(180)
      .describe("Upper bound for the new instance to reach sys.boot_completed=1"),
  }),
  maestroRun: z.object({
    flowPath: z.string(),
    deviceId: z.string().optional(),
  }),
  composePreviewRender: z.object({
    projectPath: z.string(),
    previewFqn: z.string().optional().describe("Fully qualified @Preview composable id"),
    module: z
      .string()
      .optional()
      .describe("Gradle module to scan, e.g. app or :feature:home (default: all modules)"),
    inlineImages: z
      .boolean()
      .optional()
      .default(true)
      .describe("Embed rendered PNGs in the response (capped at 6 images)"),
    timeoutSec: z
      .number()
      .int()
      .min(1)
      .max(3600)
      .optional()
      .default(600)
      .describe("Upper bound for the headless Gradle render"),
  }),
  skillsList: z.object({}),
  skillsSearch: z.object({ query: z.string() }),
  sdkmanagerInstall: z.object({
    packages: z.array(z.string()).describe("sdkmanager package ids"),
  }),
  adbWindowGeometry: z
    .object({
      deviceId: z.string().optional(),
      action: z.enum(["get", "set", "reset"]).optional().default("get"),
      size: z
        .string()
        .regex(/^\d{3,5}x\d{3,5}$/, "expected WIDTHxHEIGHT, e.g. 1080x2400")
        .refine((value) => {
          const [w, h] = value.split("x").map(Number);
          return w >= 200 && w <= 10000 && h >= 200 && h <= 10000;
        }, "size must be between 200x200 and 10000x10000")
        .optional(),
      density: z.number().int().min(72).max(1000).optional(),
    })
    .superRefine((value, ctx) => {
      if (value.action === "set" && value.size === undefined && value.density === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "set requires size and/or density",
          path: ["action"],
        });
      }
      if (value.action !== "set" && (value.size !== undefined || value.density !== undefined)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "size and density are only valid with action=set",
          path: ["action"],
        });
      }
    }),
  adbShell: z.object({
    deviceId: z.string().optional(),
    command: z.string().min(1).describe("Raw shell command, e.g. dumpsys activity top"),
    timeoutSec: z.number().max(600).optional().default(60),
  }),
  adbLogcat: z.object({
    deviceId: z.string().optional(),
    tag: z
      .string()
      .optional()
      .describe("Filter: adb logcat tag selector, e.g. MyActivity:E or *:W"),
    pattern: z.string().optional().describe("Regex applied to captured log text"),
    durationSec: z
      .number()
      .max(86400)
      .optional()
      .default(10)
      .describe("Seconds to wait before dumping (logcat -c then -d)"),
    clear: z
      .boolean()
      .optional()
      .default(true)
      .describe("Clear the device log buffer before waiting"),
  }),
  runtimeDump: z.object({
    deviceId: z.string().optional(),
    kind: z.enum(["activity", "service", "package", "meminfo"]),
    packageName: z.string().optional(),
  }),
  fridaPs: z.object({ deviceId: z.string().optional() }),
  fridaHook: z.object({
    packageName: z.string(),
    deviceId: z.string().optional(),
    script: z.string().optional().describe("Inline Frida JS; takes precedence over scriptPath"),
    scriptPath: z.string().optional(),
    spawn: z
      .boolean()
      .optional()
      .default(true)
      .describe("true: spawn+resume via -f; false: attach to running process by name"),
    durationSec: z.number().max(86400).optional().default(30),
  }),
  fridaTraceMethods: z.object({
    packageName: z.string(),
    className: z
      .string()
      .describe("Exact class or regex-resolvable FQN, e.g. com.example.app.Crypto"),
    methodRegex: z.string().optional().default(".*"),
    deviceId: z.string().optional(),
    durationSec: z.number().max(86400).optional().default(30),
  }),
  netCapture: z.object({
    action: z.enum(["start", "stop"]),
    deviceId: z.string().optional(),
    port: z.number().optional().default(8080),
    durationSec: z
      .number()
      .max(86400)
      .optional()
      .default(30)
      .describe("Seconds of traffic to collect before auto-stop (start)"),
  }),

  // ---- Build & test ----
  gradleTest: z.object({
    projectPath: z.string(),
    args: z.array(z.string()).optional(),
    offline: z.boolean().optional().default(false),
  }),
  gradleLint: z.object({
    projectPath: z.string(),
    args: z.array(z.string()).optional(),
    offline: z.boolean().optional().default(false),
  }),
  gradleDependencies: z.object({
    projectPath: z.string(),
    configuration: z.string().optional().default("debugRuntimeClasspath"),
  }),
  buildVariant: z.object({
    projectPath: z.string(),
    variant: z
      .string()
      .describe("Variant label such as debug, release, or stagingDebug (not a Gradle task name)"),
    module: z.string().optional().default(":app").describe("Gradle module path, e.g. :app or :lib"),
    args: z.array(z.string()).optional(),
    offline: z.boolean().optional().default(false),
  }),
  baselineProfileGenerate: z.object({
    projectPath: z.string(),
    module: z.string().optional().default(":app"),
    args: z.array(z.string()).optional(),
  }),
  adbPush: z.object({
    deviceId: z.string().optional(),
    localPath: z.string(),
    remotePath: z.string(),
  }),
  adbPull: z.object({
    deviceId: z.string().optional(),
    remotePath: z.string(),
    localPath: z.string().optional(),
    overwrite: z
      .boolean()
      .optional()
      .describe("Allow replacing an existing local file at localPath"),
  }),
  adbRm: z.object({ deviceId: z.string().optional(), remotePath: z.string() }),
  adbUninstall: z.object({ deviceId: z.string().optional(), packageName: z.string() }),
  adbClearData: z.object({ deviceId: z.string().optional(), packageName: z.string() }),
  adbForceStop: z.object({ deviceId: z.string().optional(), packageName: z.string() }),
  adbReboot: z.object({ deviceId: z.string().optional() }),
  adbScreenrecord: z.object({
    deviceId: z.string().optional(),
    packageName: z
      .string()
      .optional()
      .describe("Foreground app package used in the archived recording file name"),
    durationSec: z.number().optional().default(10),
    outputPath: z.string().optional(),
    overwrite: z.boolean().optional().describe("Allow replacing an existing recording file"),
  }),
  screenshotBaselineSave: z.object({
    name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/, "invalid baseline name"),
    sourcePath: z
      .string()
      .optional()
      .describe("Existing capture to adopt; a fresh screenshot is taken when omitted"),
    deviceId: z.string().optional(),
    packageName: z.string().optional(),
    overwrite: z.boolean().optional(),
  }),
  screenshotBaselineList: z.object({}),
  testFailureAnalyze: z.object({
    reportPath: z.string().min(1).describe("Path to a JUnit XML or Gradle test report"),
    testId: z.string().optional().describe("Focus on one failing test ID"),
    logcatPath: z.string().optional(),
    gradlePath: z.string().optional(),
    emulatorPath: z.string().optional(),
    screenshotPath: z.string().optional(),
    metadata: z.record(z.string(), z.string()).optional(),
  }),
  flakyTestHistory: z.object({
    testId: z.string().optional(),
    minRuns: z.number().int().min(2).max(100).optional(),
    excludeTestIds: z.array(z.string()).optional(),
  }),
  testFailureBundle: z.object({
    reportPath: z.string().min(1),
    testId: z.string().optional(),
    logcatPath: z.string().optional(),
    gradlePath: z.string().optional(),
    emulatorPath: z.string().optional(),
    screenshotPath: z.string().optional(),
    metadata: z.record(z.string(), z.string()).optional(),
  }),
  projectInspect: z.object({
    projectPath: z.string().describe("Absolute path to the Android/Gradle project root"),
    maxDepth: z.number().int().min(1).max(64).optional(),
    includeSourceSets: z.boolean().optional(),
    includeBuildVariants: z.boolean().optional(),
    includeDependencies: z.boolean().optional(),
  }),
  testPlan: z.object({
    projectPath: z.string().describe("Absolute path to the Android project root"),
    featureSpecPath: z
      .string()
      .min(1)
      .optional()
      .describe("Path to the feature spec / requirements markdown file"),
    changedFiles: z
      .array(z.string().min(1))
      .optional()
      .describe("Changed project files (relative or absolute paths)"),
    riskLevel: z.enum(["low", "medium", "high"]).optional(),
    saveArtifact: z.boolean().optional(),
    artifactName: z.string().min(1).optional().describe("Artifact filename, default TEST_PLAN.md"),
    overwrite: z.boolean().optional().describe("Replace an existing artifact when saving"),
  }),
  testSuiteRun: z.object({
    projectPath: z.string().describe("Absolute path to the Android project root"),
    suite: z
      .enum(["unit", "instrumented", "ui", "maestro", "coverage", "benchmark", "all"])
      .optional()
      .describe(
        "Test suite to run; 'ui' is an alias of 'instrumented'; 'benchmark' is not implemented",
      ),
    module: z
      .string()
      .min(1)
      .optional()
      .describe("Restrict to one module (gradle path like :app or app)"),
    flowPaths: z.array(z.string().min(1)).optional().describe("Explicit Maestro flows to run"),
    gradleArgs: z
      .array(z.string())
      .optional()
      .describe("Extra args appended to gradle unit/instrumented commands"),
    offline: z.boolean().optional(),
    timeoutMs: z.number().int().positive().optional().describe("Per-suite timeout, default 300000"),
    continueOnFailure: z
      .boolean()
      .optional()
      .describe("Run remaining suites even when one fails (default true)"),
  }),
  energyNetworkAudit: z.object({
    packageName: z
      .string()
      .min(1)
      .regex(/^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/),
    deviceId: z.string().optional(),
    includeJobs: z.boolean().optional().describe("Default true"),
    includeAlarms: z.boolean().optional().describe("Default true"),
    includeWakeLocks: z.boolean().optional().describe("Default true"),
    includeNetwork: z.boolean().optional().describe("Default true"),
  }),
  projectCheckpoint: z.object({
    action: z.enum(["create", "list", "diff", "restore"]),
    name: z.string().min(1).optional().describe("Checkpoint name (default generated for create)"),
    projectPath: z
      .string()
      .optional()
      .describe("Project root; required for diff and restore, defaults to cwd for create"),
    excludeDirs: z
      .array(z.string().min(1))
      .optional()
      .describe("Extra directories to exclude (merged with defaults)"),
    dryRun: z.boolean().optional().describe("Restore: show changes without writing"),
    confirm: z
      .boolean()
      .optional()
      .describe("Restore: actually overwrite files (required unless dryRun)"),
  }),
  releaseNotesGenerate: z.object({
    projectPath: z.string().describe("Absolute path to the Git repository"),
    baseRef: z.string().min(1).describe("Base git ref: tag, branch or commit"),
    headRef: z.string().min(1).optional().describe("Head git ref; defaults to HEAD"),
    issueRefs: z.array(z.string().min(1)).optional().describe("Linked issue/PR references"),
    audience: z.enum(["play", "qa", "engineering"]).optional(),
    locales: z
      .array(z.string().min(2))
      .optional()
      .describe("Target locales; drafts are English only"),
    maxLength: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        "Maximum rendered user-facing draft length; the engineering section and review checklist are excluded",
      ),
  }),
  adbInput: z.object({
    deviceId: z.string().optional(),
    action: z.enum(["tap", "swipe", "text", "keyevent"]),
    x: z.number().optional(),
    y: z.number().optional(),
    x2: z.number().optional(),
    y2: z.number().optional(),
    text: z.string().optional(),
    keycode: z.string().optional(),
  }),
  adbDeepLink: z.object({
    deviceId: z.string().optional(),
    uri: z.string(),
    packageName: z.string().optional(),
  }),
  adbBroadcast: z.object({
    deviceId: z.string().optional(),
    action: z.string(),
    extras: z.array(z.string()).optional(),
  }),
  adbServiceStart: z.object({ deviceId: z.string().optional(), component: z.string() }),
  adbWifi: z.object({
    deviceId: z.string().optional(),
    action: z.enum(["tcpip", "connect", "disconnect"]),
    port: z.number().optional().default(5555),
    host: z.string().optional(),
  }),
  adbBattery: z.object({ deviceId: z.string().optional() }),
  logcatFiltered: z.object({
    deviceId: z.string().optional(),
    tag: z.string().optional(),
    packageName: z.string().optional(),
    pattern: z.string().optional(),
    durationSec: z.number().optional().default(10),
    clear: z.boolean().optional().default(true),
  }),
  anrCheck: z.object({ deviceId: z.string().optional() }),
  crashSummary: z.object({
    deviceId: z.string().optional(),
    durationSec: z.number().optional().default(10),
  }),
  uiDump: z.object({
    deviceId: z.string().optional(),
    outputPath: z.string().optional(),
    overwrite: z.boolean().optional().describe("Allow replacing an existing XML dump"),
  }),
  composeRecomposition: z.object({
    deviceId: z.string().optional(),
    packageName: z.string().optional(),
  }),
  layoutBounds: z.object({ deviceId: z.string().optional(), enabled: z.boolean().default(true) }),
  avdCreate: z.object({
    avdName: z.string(),
    systemImage: z.string(),
    device: z.string().optional().default("pixel_6"),
  }),
  avdDelete: z.object({ avdName: z.string() }),
  avdWipe: z.object({
    avdName: z.string(),
    timeoutSec: z
      .number()
      .int()
      .min(1)
      .max(1800)
      .optional()
      .default(300)
      .describe("Upper bound for reaching boot completion and stopping the wipe instance"),
  }),
  emulatorSnapshot: z.object({
    deviceId: z.string().optional(),
    action: z.enum(["save", "load", "list"]),
    name: z.string().optional(),
  }),
  apkInfo: z.object({ apkPath: z.string() }),
  apkDecompile: z.object({
    apkPath: z.string(),
    outputDir: z.string().optional(),
    overwrite: z.boolean().optional().default(false),
    tool: z.enum(["jadx", "apktool"]).optional().default("jadx"),
  }),
  manifestInspect: z.object({ apkPath: z.string() }),
  privacyScan: z.object({
    projectPath: z.string().describe("Absolute path to the Android project root"),
    declarationsPath: z
      .string()
      .optional()
      .describe("Path to privacy/data-safety.json; defaults to <project>/privacy/data-safety.json"),
    reportPath: z.string().optional().describe("Write the Markdown inventory to this file"),
    overwrite: z
      .boolean()
      .optional()
      .describe("Allow replacing an existing reportPath (denied by default)"),
    strict: z
      .boolean()
      .optional()
      .default(false)
      .describe("Return an error when blockers are present"),
  }),
  secretScan: z.object({
    projectPath: z.string().describe("Absolute path to the Android project root"),
    severityThreshold: z
      .enum(["critical", "high", "medium", "low"])
      .optional()
      .default("low")
      .describe("Only report findings at or above this severity"),
    reportPath: z.string().optional().describe("Write the Markdown report to this file"),
    overwrite: z
      .boolean()
      .optional()
      .describe("Allow replacing an existing reportPath (denied by default)"),
  }),
  securityAudit: z.object({
    projectPath: z.string().describe("Absolute path to the Android project root"),
    reportPath: z.string().optional().describe("Write the Markdown report to this file"),
    overwrite: z
      .boolean()
      .optional()
      .describe("Allow replacing an existing reportPath (denied by default)"),
  }),
  policyPreflight: z.object({
    projectPath: z.string().describe("Absolute path to the Android project root"),
    strict: z
      .boolean()
      .optional()
      .default(false)
      .describe("Return an error when any engineering check fails"),
    reportPath: z.string().optional().describe("Write the Markdown report to this file"),
    overwrite: z
      .boolean()
      .optional()
      .describe("Allow replacing an existing reportPath (denied by default)"),
  }),
  nativeLibs: z.object({ apkPath: z.string() }),
  dexStrings: z.object({ apkPath: z.string(), pattern: z.string().optional() }),
  instrumentedTest: z.object({
    projectPath: z.string(),
    module: z.string().optional().default(":app"),
    testFilter: z.string().optional(),
    device: z.string().optional(),
    offline: z.boolean().optional().default(false),
    args: z.array(z.string()).optional(),
  }),
  testCoverage: z.object({
    projectPath: z.string(),
    module: z.string().optional().default(":app"),
  }),
  macrobenchmark: z.object({
    projectPath: z.string(),
    module: z.string().optional().default(":macrobenchmark"),
    args: z.array(z.string()).optional(),
  }),
  perfettoTrace: z.object({
    deviceId: z.string().optional(),
    durationSec: z.number().optional().default(10),
    outputPath: z.string().optional(),
    overwrite: z.boolean().optional().describe("Allow replacing an existing trace file"),
  }),
  memoryProfile: z.object({ deviceId: z.string().optional(), packageName: z.string() }),
  startupTime: z.object({
    deviceId: z.string().optional(),
    packageName: z.string(),
    activity: z
      .string()
      .optional()
      .describe("Optional activity class (.SettingsActivity) or full package/activity component"),
    iterations: z.number().optional().default(5),
  }),
  adbParallel: z.object({ command: z.string(), deviceIds: z.array(z.string()).optional() }),
  apkServe: z.object({
    action: z.enum(["start", "stop"]),
    port: z.number().int().min(1).max(65535).optional().default(8000),
    dir: z.string().optional(),
    expose: z.boolean().optional().default(false),
    readyTimeoutSec: z
      .number()
      .int()
      .min(1)
      .max(120)
      .optional()
      .default(10)
      .describe("Upper bound for the server to answer a loopback HTTP request"),
  }),
  toolCatalog: z.object({
    category: z.string().optional().describe("Only return tools in this category"),
    risk: z.string().optional().describe("Only return tools in this risk class"),
    safeOnly: z
      .boolean()
      .optional()
      .default(false)
      .describe("Only return tools that need no approval and can run unattended"),
  }),
};

export type ToolName = keyof typeof ToolSchemas;

// ISSUE-142: the REA MCP is an optional external provider. Report it as a
// capability, not as part of the always-installed server.
function reaProviderStatus(): string {
  const jar = process.env.REA_JADX_MCP_JAR;
  const setup =
    "setup: npx -y rea-agents@6.3.0 setup --client opencode --yes, then restart the client";
  // Advertise the tool ids even when unavailable so skills can discover the
  // capability contract instead of assuming an installed provider (issue 142).
  const tools = "tools: inspect_android_package, search_android_classes";
  if (!jar) return `rea provider: unavailable (optional external MCP; ${tools}; ${setup})`;
  try {
    if (statSync(jar).isFile()) {
      return `rea provider: configured (REA_JADX_MCP_JAR=${jar}; ${tools}; reconnect after setup)`;
    }
  } catch {
    // Fall through to the missing-file message.
  }
  return `rea provider: unavailable (REA_JADX_MCP_JAR=${jar} is missing; ${tools}; fix the path or unset it)`;
}

// ISSUE-141: one table of every non-device capability a registered handler
// invokes. Keeping the formatting here keeps handleEnvCheck simple as the
// capability list grows.
function capabilityLines(checks: Array<string | null>, gradle: GradleResolution): string[] {
  const labels = [
    "java",
    "javac",
    "gradle",
    "adb",
    "emulator",
    "sdkmanager",
    "maestro",
    "compose-preview",
    "android CLI",
    // ISSUE-141: static analysis and dynamic analysis are handler inputs.
    "aapt2",
    "jadx",
    "apktool",
    "frida",
    "frida-ps",
    "mitmdump",
  ];
  const found: Array<string | null> = [
    checks[0] ?? null,
    checks[1] ?? null,
    gradle.ok
      ? `${gradle.executable.path} (source: ${gradle.executable.source})`
      : `MISSING (${gradle.attempts.join("; ")})`,
    ...checks.slice(2),
  ];
  return labels.map((label, index) => `${label}: ${found[index] ?? "MISSING"}`);
}

// ISSUE-168: Docker is the toolchain, not the MCP runtime. Report the image
// separately from host MCP health and never imply a host fallback.
function toolchainLine(status: Awaited<ReturnType<typeof toolchainStatus>>): string {
  if (status.mode === "host") {
    return "toolchain: host (set ANDROID_MCP_TOOLCHAIN_IMAGE to run Android tools in the pinned container)";
  }
  if (!status.available) {
    return `toolchain: docker image ${status.image} UNAVAILABLE (${status.reason})`;
  }
  return `toolchain: docker image ${status.image} (id ${status.id?.slice(0, 12)}, daemon ${status.daemon})`;
}

export async function handleEnvCheck() {
  const checks = await Promise.all([
    which("java"),
    which("javac"),
    which("adb"),
    which("emulator"),
    which("sdkmanager"),
    which("maestro"),
    which("compose-preview"),
    which("android"),
    // ISSUE-141: every non-device dependency a registered handler invokes must
    // be reported, not silently assumed from a successful server start.
    which("aapt2"),
    which("jadx"),
    which("apktool"),
    which("frida"),
    which("frida-ps"),
    which("mitmdump"),
  ]);
  const gradle = resolveGradleExecutable();
  const toolchain = await toolchainStatus();
  const lines = [
    ...capabilityLines(checks, gradle),
    toolchainLine(toolchain),
    // ISSUE-168: host MCP health and toolchain health are separate layers.
    `mcp runtime: host process (pid ${process.pid})`,
    `ANDROID_HOME: ${process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT ?? "unset"}`,
    `JAVA_HOME: ${process.env.JAVA_HOME ?? "unset"}`,
    reaProviderStatus(),
  ];
  // ISSUE-24: clients cache tools/list, so report the build this process loaded
  // and whether the on-disk build has moved since startup.
  const currentBuild = readBuildIdentity();
  const restart = checkRestartRequired(STARTUP_BUILD, currentBuild);
  lines.push(
    `server: ${STARTUP_BUILD.name} ${STARTUP_BUILD.version} (pid ${process.pid}, started ${SERVER_STARTED_AT})`,
    `server build: ${STARTUP_BUILD.fingerprint.slice(0, 12)} (newest module ${STARTUP_BUILD.builtAt})`,
    `on-disk build: ${currentBuild.fingerprint.slice(0, 12)} (version ${currentBuild.version})`,
    restart.required
      ? `restart required: YES — ${restart.reasons.join("; ")}. ${restart.instruction}`
      : "restart required: no (tools/list is current for this server build; clients still cache it until restart)",
  );
  return { content: [{ type: "text" as const, text: lines.join("\n") }] };
}

export async function handleGradle(args: z.infer<typeof ToolSchemas.gradle>) {
  if (!validateGradleTask(args.task)) {
    return {
      content: [{ type: "text" as const, text: "Invalid gradle task name." }],
      isError: true,
    };
  }
  const gradleArgs = [args.task, ...(args.offline ? ["--offline"] : []), ...(args.args ?? [])];
  const r = await runGradle(gradleArgs, { cwd: args.projectPath, timeout: 600_000 });
  const out = `exit=${r.code}\n--- stdout ---\n${r.stdout.slice(-8000)}\n--- stderr ---\n${r.stderr.slice(-4000)}`;
  return { content: [{ type: "text" as const, text: out }], isError: r.code !== 0 };
}

export async function handleAdbDevices() {
  const r = await run("adb", ["devices", "-l"]);
  return {
    content: [{ type: "text" as const, text: r.stdout || r.stderr }],
    isError: r.code !== 0,
  };
}

async function captureScreenshotTo(
  args: { deviceId?: string },
  local: string,
): Promise<{ data: string } | { error: string }> {
  const base = adbArgs(args.deviceId);
  // Unique per capture: overlapping captures must not overwrite each other's
  // device-side file before the pull completes (issue 84).
  const remote = `/sdcard/screen-${process.pid}-${Date.now()}-${Math.random()
    .toString(36)
    .slice(2, 8)}.png`;
  try {
    let r = await run("adb", [...base, "shell", "screencap", "-p", remote], {
      timeout: 60_000,
    });
    if (r.code !== 0) return { error: `screencap failed: ${r.stderr}` };
    r = await run("adb", [...base, "pull", remote, local], { timeout: 120_000 });
    if (r.code !== 0) return { error: `pull failed: ${r.stderr}` };
    return { data: await readBase64(local) };
  } finally {
    // Best-effort remote cleanup; never mask the primary diagnostic.
    await run("adb", [...base, "shell", "rm", "-f", remote], { timeout: 15_000 }).catch(
      () => undefined,
    );
  }
}

export async function handleAdbScreenshot(args: z.infer<typeof ToolSchemas.adbScreenshot>) {
  const transient = args.transient === true && !args.outputPath;
  let dir: string | null = null;
  let local: string;
  if (args.outputPath) {
    local = args.outputPath;
  } else if (transient) {
    dir = await tmpDir();
    local = join(dir, "screen.png");
  } else {
    await ensureCapturesDir();
    local = nextCapturePath({
      kind: "screenshot",
      deviceId: args.deviceId,
      packageName: args.packageName,
    });
  }
  try {
    const captured = await captureScreenshotTo(args, local);
    if ("error" in captured)
      return {
        content: [{ type: "text" as const, text: captured.error }],
        isError: true,
      };
    const image = { type: "image" as const, data: captured.data, mimeType: "image/png" };
    if (dir)
      return {
        content: [
          image,
          {
            type: "text" as const,
            text: "Screenshot captured inline (transient; no local file retained). Pass outputPath to keep a copy.",
          },
        ],
        isError: false,
      };
    if (!args.outputPath) await pruneCaptures().catch(() => 0);
    return {
      content: [
        image,
        { type: "text" as const, text: `Saved screenshot to ${local}\narchive=true` },
      ],
      isError: false,
    };
  } finally {
    if (dir) await cleanup(dir);
  }
}

async function validateApkPaths(
  paths: readonly string[],
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (paths.length === 0) return { ok: false, error: "No APK paths supplied." };
  const seen = new Set<string>();
  for (const path of paths) {
    if (seen.has(path)) return { ok: false, error: `Duplicate APK path: ${path}` };
    seen.add(path);
    if (!path.toLowerCase().endsWith(".apk")) {
      return { ok: false, error: `Not an .apk file: ${path}` };
    }
    try {
      if (!(await stat(path)).isFile()) return { ok: false, error: `Not a file: ${path}` };
    } catch {
      return { ok: false, error: `APK not readable: ${path}` };
    }
  }
  return { ok: true };
}

export async function handleAdbInstall(args: z.infer<typeof ToolSchemas.adbInstall>) {
  if (args.apkPath !== undefined && args.apkPaths !== undefined) {
    return {
      content: [{ type: "text" as const, text: "Pass either apkPath or apkPaths, not both." }],
      isError: true,
    };
  }
  const paths = args.apkPaths ?? (args.apkPath ? [args.apkPath] : []);
  const valid = await validateApkPaths(paths);
  if (!valid.ok) {
    return { content: [{ type: "text" as const, text: valid.error }], isError: true };
  }
  const split = args.apkPaths !== undefined;
  const command = split ? ["install-multiple", "-r", ...paths] : ["install", "-r", paths[0]];
  const r = await run("adb", [...adbArgs(args.deviceId), ...command], { timeout: 300_000 });
  let out = r.stdout + r.stderr;
  if (!split && /INSTALL_FAILED_MISSING_SPLIT|required split/i.test(out)) {
    out +=
      "\nThe base APK declares required splits. Pass the complete base + config set " +
      "via apkPaths (adb install-multiple -r), or install an .apks archive with bundletool.";
  }
  return { content: [{ type: "text" as const, text: out }], isError: r.code !== 0 };
}

export async function handleAdbLaunch(args: z.infer<typeof ToolSchemas.adbLaunch>) {
  if (!validatePackageName(args.packageName)) {
    return { content: [{ type: "text" as const, text: "Invalid package name." }], isError: true };
  }
  // ISSUE-82: an explicit component is validated and honored first. Monkey is
  // only for the default-launcher behavior; it silently ignored `activity`.
  const explicit =
    args.activity === undefined ? null : resolveActivityComponent(args.packageName, args.activity);
  if (args.activity !== undefined && !explicit) {
    return {
      content: [
        {
          type: "text" as const,
          text: `Invalid activity: ${args.activity} (expected .Class, Class, or ${args.packageName}.Class)`,
        },
      ],
      isError: true,
    };
  }
  const base = adbArgs(args.deviceId);
  if (explicit) {
    // One quoted remote-shell argument, like the other component paths (issue 67).
    const r = await run("adb", [...base, "shell", "am", "start", "-n", shquote(explicit)]);
    const out = [r.stdout, r.stderr].filter((s) => s !== "").join("\n");
    return {
      content: [{ type: "text" as const, text: `exit=${r.code}${out ? `\n${out}` : ""}` }],
      isError: r.code !== 0,
    };
  }
  const r = await run("adb", [
    ...base,
    "shell",
    "monkey",
    "-p",
    args.packageName,
    "-c",
    "android.intent.category.LAUNCHER",
    "1",
  ]);
  // fallback: am start
  let out = r.stdout + r.stderr;
  if (r.code !== 0) {
    const r2 = await run("adb", [...base, "shell", "am", "start", "-n", args.packageName]);
    out += "\n" + r2.stdout + r2.stderr;
    return { content: [{ type: "text" as const, text: out }], isError: r2.code !== 0 };
  }
  return { content: [{ type: "text" as const, text: out }], isError: false };
}

export async function handleEmulatorList() {
  const r = await run("emulator", ["-list-avds"]);
  return {
    content: [{ type: "text" as const, text: r.stdout || r.stderr }],
    isError: r.code !== 0,
  };
}

// Issue 81: a returned ChildProcess object is not proof that an emulator
// started or booted. Verify a new ADB serial belongs to the requested AVD, wait
// for sys.boot_completed=1, and report readiness only after both checks.
export async function handleEmulatorBoot(args: z.infer<typeof ToolSchemas.emulatorBoot>) {
  const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });
  if (!notOptionLike(args.avdName) || !AVD_NAME_RE.test(args.avdName))
    return fail(`Invalid avd name: ${args.avdName}`);

  const listed = await run("emulator", ["-list-avds"], { timeout: 30_000 });
  if (listed.code !== 0)
    return fail(
      `status=unavailable\navd=${args.avdName}\nreason=emulator -list-avds failed (exit ${listed.code}): ${listed.stderr.trim()}`,
    );
  const avds = listed.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (!avds.includes(args.avdName))
    return fail(`status=not-found\navd=${args.avdName}\navailable=${avds.join(",") || "(none)"}`);

  const before = await runningEmulatorSerials();
  if (before === null)
    return fail(
      `status=unavailable\navd=${args.avdName}\nreason=adb devices failed; cannot establish a baseline`,
    );
  for (const serial of before) {
    if ((await emulatorAvdName(serial)) === args.avdName)
      return fail(
        `status=already-running\navd=${args.avdName}\nserial=${serial}\n` +
          `The AVD is already running; use the existing instance instead of starting a duplicate.`,
      );
  }

  const timeoutSec = Math.max(1, args.timeoutSec ?? 180);
  const deadline = Date.now() + timeoutSec * 1000;
  const gpu = args.gpu ?? "swiftshader_indirect";
  const launchArgs = [
    "-avd",
    args.avdName,
    ...(args.headless ? ["-no-window", "-no-audio"] : []),
    "-gpu",
    gpu,
    ...(args.scale !== undefined ? ["-scale", String(args.scale)] : []),
    ...(args.windowSize ? ["-skin", args.windowSize] : []),
  ];
  const child = spawnManaged("emulator", launchArgs, { detached: true, stdio: "ignore" });
  let spawnError: Error | null = null;
  void child.waitForSpawn().catch((error) => {
    spawnError = error;
  });
  const exitedNow = () => !child.isRunning();

  let serial: string | null = null;
  while (!serial && Date.now() < deadline) {
    if (spawnError || exitedNow()) break;
    const now = await runningEmulatorSerials();
    for (const candidate of (now ?? []).filter((s) => !before.includes(s))) {
      if ((await emulatorAvdName(candidate)) === args.avdName) {
        serial = candidate;
        break;
      }
    }
    if (!serial) await sleep(WIPE_POLL_MS);
  }
  if (!serial) {
    const exitedEarly = exitedNow();
    const instance = await child.stop();
    const reason = spawnError
      ? `could not start emulator: ${(spawnError as Error).message}`
      : exitedEarly
        ? "emulator exited before it appeared on ADB"
        : "the new instance did not appear on ADB before the deadline";
    return fail(
      `status=${spawnError || exitedEarly ? "exited" : "timeout"}\navd=${args.avdName}\nphase=serial\n` +
        `instance=${instance}\nreason=${reason}`,
    );
  }

  let booted = false;
  while (!booted && Date.now() < deadline) {
    if (exitedNow()) break;
    const r = await run("adb", ["-s", serial, "shell", "getprop", "sys.boot_completed"], {
      timeout: 15_000,
    });
    if (r.code === 0 && r.stdout.trim() === "1") booted = true;
    else await sleep(WIPE_POLL_MS);
  }
  if (!booted) {
    const exitedEarly = exitedNow();
    await run("adb", ["-s", serial, "emu", "kill"], { timeout: 30_000 }).catch(() => undefined);
    const instance = await child.stop();
    return fail(
      `status=${exitedEarly ? "exited" : "timeout"}\navd=${args.avdName}\nserial=${serial}\nphase=boot\n` +
        `instance=${instance}\nreason=sys.boot_completed=1 was not observed before the deadline`,
    );
  }
  if (exitedNow())
    return fail(
      `status=exited\navd=${args.avdName}\nserial=${serial}\nreason=emulator exited immediately after boot readiness`,
    );

  return {
    content: [
      {
        type: "text" as const,
        text:
          `status=ready\navd=${args.avdName}\nserial=${serial}\nboot=sys.boot_completed=1\n` +
          `pid=${child.pid}\nThe instance is running; stop it with adb -s ${serial} emu kill.`,
      },
    ],
    isError: false,
  };
}

export async function handleMaestroRun(args: z.infer<typeof ToolSchemas.maestroRun>) {
  const base = args.deviceId ? ["--device", args.deviceId] : [];
  const r = await run("maestro", ["test", ...base, args.flowPath], { timeout: 600_000 });
  return {
    content: [{ type: "text" as const, text: (r.stdout + "\n" + r.stderr).slice(-12000) }],
    isError: r.code !== 0,
  };
}

const PREVIEW_INLINE_LIMIT = 6;
const PREVIEW_IMAGE_MAX_BYTES = 8 * 1024 * 1024;

function tailText(text: string, limit = 4000): string {
  const trimmed = text.trim();
  return trimmed.length > limit ? `…${trimmed.slice(-limit)}` : trimmed;
}

function parseComposePreviewManifest(stdout: string): Array<Record<string, unknown>> | null {
  let manifest: unknown;
  try {
    manifest = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!manifest || typeof manifest !== "object") return [];
  const previews = (manifest as Record<string, unknown>).previews;
  if (!Array.isArray(previews)) return [];
  return previews.filter(
    (preview): preview is Record<string, unknown> =>
      Boolean(preview) && typeof preview === "object",
  );
}

// CLI-provided PNG paths must stay inside approved roots (symlink leak guard).
function pngWithinWorkspace(pngPath: string): boolean {
  if (!pngPath) return false;
  const policy = createWorkspacePolicy({});
  if (policy.roots.length === 0) return true;
  return checkWorkspacePath(policy, pngPath, "read").ok;
}

export async function handleComposePreviewRender(
  args: z.infer<typeof ToolSchemas.composePreviewRender>,
) {
  const cli = await which("compose-preview");
  if (!cli) {
    return {
      content: [
        {
          type: "text" as const,
          text:
            "compose-preview CLI not found. Run `make setup` to install compose-ai-tools, " +
            "then retry. Manual install: https://github.com/yschimke/compose-ai-tools",
        },
      ],
      isError: true,
    };
  }

  const project = resolve(args.projectPath);
  const argv = ["show", "--project", project, "--json"];
  if (args.module) argv.push("--module", args.module);
  if (args.previewFqn) argv.push("--id", args.previewFqn);

  const started = Date.now();
  const r = await run(cli, argv, {
    cwd: project,
    timeout: (args.timeoutSec ?? 600) * 1000,
  });
  const elapsed = ((Date.now() - started) / 1000).toFixed(1);

  if (r.code !== 0) {
    return {
      content: [
        {
          type: "text" as const,
          text: `compose-preview show failed (exit ${r.code}):\n${tailText(r.stderr || r.stdout)}`,
        },
      ],
      isError: true,
    };
  }

  const previews = parseComposePreviewManifest(r.stdout);
  if (previews === null) {
    return {
      content: [
        {
          type: "text" as const,
          text: `compose-preview returned invalid JSON:\n${tailText(r.stdout)}`,
        },
      ],
      isError: true,
    };
  }
  if (previews.length === 0) {
    const selection = [
      args.module ? `--module ${args.module}` : "",
      args.previewFqn ? `previewFqn ${args.previewFqn}` : "",
    ]
      .filter(Boolean)
      .join(", ");
    return {
      content: [
        {
          type: "text" as const,
          text:
            `compose-preview reported no previews for ${project}` +
            (selection ? ` (${selection})` : "") +
            ". Add an @Preview composable, pass `module` to pick a Gradle module, " +
            "or check `previewFqn`." +
            (r.stderr.trim() ? `\n${tailText(r.stderr)}` : ""),
        },
      ],
      isError: true,
    };
  }

  const lines = [
    `rendered ${previews.length} preview(s) in ${elapsed}s via compose-preview show`,
    `project: ${project}`,
  ];
  const images: Array<{ type: "image"; data: string; mimeType: string }> = [];
  let rendered = 0;
  let capReached = false;
  const missing: string[] = [];

  for (const preview of previews) {
    const id = typeof preview?.id === "string" ? preview.id : "(unknown preview)";
    const module = typeof preview?.module === "string" ? preview.module : "?";
    const sha = typeof preview?.sha256 === "string" ? preview.sha256.slice(0, 12) : "unavailable";
    lines.push(`- ${id} (module: ${module}, sha256: ${sha})`);

    const pngPath = typeof preview?.pngPath === "string" ? resolve(project, preview.pngPath) : "";
    if (!pngWithinWorkspace(pngPath) || !pngPath.toLowerCase().endsWith(".png")) {
      lines.push(`  png: MISSING or outside approved workspace (${pngPath})`);
      missing.push(id);
      continue;
    }
    let size: number;
    try {
      size = (await stat(pngPath)).size;
    } catch {
      lines.push(`  png: MISSING ${pngPath}`);
      missing.push(id);
      continue;
    }
    lines.push(`  png: ${pngPath} (${size} bytes)`);
    rendered += 1;

    if (args.inlineImages === false) continue;
    if (images.length >= PREVIEW_INLINE_LIMIT) {
      capReached = true;
      continue;
    }
    if (size > PREVIEW_IMAGE_MAX_BYTES) {
      lines.push(`  inline: skipped (larger than ${PREVIEW_IMAGE_MAX_BYTES} bytes)`);
      continue;
    }
    images.push({
      type: "image" as const,
      data: await readBase64(pngPath),
      mimeType: "image/png",
    });
  }

  if (args.inlineImages === false) {
    lines.push("inline images disabled (inlineImages=false)");
  } else if (capReached) {
    lines.push(`inline images capped at ${PREVIEW_INLINE_LIMIT} of ${rendered} rendered previews`);
  }
  if (missing.length) lines.push(`missing PNGs: ${missing.join(", ")}`);
  if (rendered === 0) {
    lines.push(
      "no preview PNG was produced; compose-preview reported paths but the files are absent. " +
        "Check the module's build output and re-run.",
    );
  }

  return {
    content: [{ type: "text" as const, text: lines.join("\n") }, ...images],
    isError: rendered === 0,
  };
}

export async function handleSkillsList() {
  const cli = await which("android");
  if (cli) {
    const r = await run(cli, ["skills", "list"]);
    if (r.code === 0) return { content: [{ type: "text" as const, text: r.stdout }] };
    return {
      content: [
        {
          type: "text" as const,
          text: `Android CLI at ${cli} could not list skills: ${(r.stderr || r.stdout).trim() || `exit ${r.code}`}`,
        },
      ],
      isError: true,
    };
  }
  // fallback: try npx android-skills-mcp? just report
  return {
    content: [
      {
        type: "text" as const,
        text: "Android CLI not found. Install via https://developer.android.com/tools/agents/android-cli/download, or use android-skills-mcp MCP server directly.",
      },
    ],
  };
}

export async function handleSkillsSearch(args: z.infer<typeof ToolSchemas.skillsSearch>) {
  const cli = await which("android");
  if (cli) {
    // The Android CLI renamed `skills search` to `skills find`; keep the
    // old subcommand as a fallback for installed older versions.
    let r = await run(cli, ["skills", "find", args.query]);
    if (r.code !== 0) r = await run(cli, ["skills", "search", args.query]);
    if (r.code === 0) return { content: [{ type: "text" as const, text: r.stdout }] };
    return {
      content: [
        {
          type: "text" as const,
          text: `Android CLI at ${cli} could not search skills for "${args.query}": ${(r.stderr || r.stdout).trim() || `exit ${r.code}`}`,
        },
      ],
      isError: true,
    };
  }
  return {
    content: [
      {
        type: "text" as const,
        text: `Android CLI not found; cannot search skills for "${args.query}".`,
      },
    ],
  };
}

export async function handleSdkmanagerInstall(args: z.infer<typeof ToolSchemas.sdkmanagerInstall>) {
  const cli = await which("sdkmanager");
  if (!cli) {
    return {
      content: [
        {
          type: "text" as const,
          text: "sdkmanager not found. Set ANDROID_HOME and install command-line tools.",
        },
      ],
      isError: true,
    };
  }
  const r = await run(cli, args.packages, { timeout: 600_000 });
  return { content: [{ type: "text" as const, text: r.stdout + r.stderr }], isError: r.code !== 0 };
}

function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

const OUTPUT_MAX_CHARS = 40_000;

/**
 * Cap captured adb output at OUTPUT_MAX_CHARS, appending a marker that reports the
 * original size. Without the marker a huge `dumpsys`/`cat` looks complete while its
 * tail is silently gone.
 */
export function capOutput(text: string, max = OUTPUT_MAX_CHARS): string {
  return text.length > max
    ? `${text.slice(0, max)}\n[truncated: ${text.length} chars total]`
    : text;
}

export async function handleAdbShell(args: z.infer<typeof ToolSchemas.adbShell>) {
  const timeoutMs = Math.max(1_000, (args.timeoutSec ?? 60) * 1000);
  const base = adbArgs(args.deviceId);
  const r = await run("adb", [...base, "shell", args.command], { timeout: timeoutMs });
  const out = `exit=${r.code}\n--- stdout ---\n${capOutput(r.stdout)}\n--- stderr ---\n${capOutput(r.stderr)}`;
  return { content: [{ type: "text" as const, text: out }], isError: r.code !== 0 };
}

const LOGCAT_MAX_LINES = 4_000;

interface WmGeometry {
  physical: string | null;
  override: string | null;
}

function parseWmSize(text: string): WmGeometry {
  return {
    physical: /Physical size:\s*(\d+x\d+)/i.exec(text)?.[1] ?? null,
    override: /Override size:\s*(\d+x\d+)/i.exec(text)?.[1] ?? null,
  };
}

function parseWmDensity(text: string): WmGeometry {
  return {
    physical: /Physical density:\s*(\d+(?:\.\d+)?)/i.exec(text)?.[1] ?? null,
    override: /Override density:\s*(\d+(?:\.\d+)?)/i.exec(text)?.[1] ?? null,
  };
}

async function runWmCommand(
  base: string[],
  wmArgs: string[],
): Promise<import("./services/process-runner.js").RunResult> {
  return run("adb", [...base, "shell", "wm", ...wmArgs], { timeout: 30_000 });
}

type WmKey = "size" | "density";
interface GeometryAttempt {
  error: string | null;
  applied: WmKey[];
}

async function applyWindowGeometry(
  base: string[],
  args: z.infer<typeof ToolSchemas.adbWindowGeometry>,
): Promise<GeometryAttempt> {
  const applied: WmKey[] = [];
  if (args.size) {
    const result = await runWmCommand(base, ["size", args.size]);
    if (result.code !== 0)
      return {
        error: `status=error\naction=set\nreason=wm size failed (exit ${result.code}): ${result.stderr.trim() || result.stdout.trim()}`,
        applied,
      };
    applied.push("size");
  }
  if (args.density !== undefined) {
    const result = await runWmCommand(base, ["density", String(args.density)]);
    if (result.code !== 0)
      return {
        error: `status=error\naction=set\nreason=wm density failed (exit ${result.code}): ${result.stderr.trim() || result.stdout.trim()}`,
        applied,
      };
    applied.push("density");
  }
  return { error: null, applied };
}

async function resetWindowGeometry(base: string[]): Promise<GeometryAttempt> {
  const sizeReset = await runWmCommand(base, ["size", "reset"]);
  const densityReset = await runWmCommand(base, ["density", "reset"]);
  const applied: WmKey[] = [];
  if (sizeReset.code === 0) applied.push("size");
  if (densityReset.code === 0) applied.push("density");
  return {
    error:
      sizeReset.code !== 0 || densityReset.code !== 0
        ? `status=error\naction=reset\nreason=wm reset failed: ${sizeReset.stderr.trim() || densityReset.stderr.trim()}`
        : null,
    applied,
  };
}

async function readWmGeometry(
  base: string[],
): Promise<{ size: WmGeometry; density: WmGeometry } | null> {
  const size = await runWmCommand(base, ["size"]);
  const density = await runWmCommand(base, ["density"]);
  if (size.code !== 0 || density.code !== 0) return null;
  return { size: parseWmSize(size.stdout), density: parseWmDensity(density.stdout) };
}

async function restoreOverride(base: string[], key: WmKey, value: string | null): Promise<boolean> {
  const result = await runWmCommand(base, value === null ? [key, "reset"] : [key, value]);
  return result.code === 0;
}

/** A multi-step change captures the pre-state so a partial failure can be undone. */
async function changeWindowGeometry(
  base: string[],
  args: z.infer<typeof ToolSchemas.adbWindowGeometry>,
  action: string,
): Promise<{ error: string | null; rollback: boolean | null }> {
  const multiStep =
    action === "reset" || (action === "set" && Boolean(args.size) && args.density !== undefined);
  const before = multiStep ? await readWmGeometry(base) : null;
  const attempt =
    action === "set" ? await applyWindowGeometry(base, args) : await resetWindowGeometry(base);
  if (!attempt.error || !before) return { error: attempt.error, rollback: null };
  let rollback = true;
  for (const key of attempt.applied)
    if (!(await restoreOverride(base, key, before[key].override))) rollback = false;
  return { error: attempt.error, rollback };
}

function valueOrUnknown(value: string | null): string {
  return value === null ? "unknown" : value;
}

function noneOrValue(value: string | null): string {
  return value === null ? "none" : value;
}

function statusForAction(action: string): string {
  if (action === "get") return "current";
  if (action === "set") return "applied";
  return "reset";
}

function verifySetGeometry(
  args: z.infer<typeof ToolSchemas.adbWindowGeometry>,
  observedSize: WmGeometry,
  observedDensity: WmGeometry,
): string | null {
  if (args.size && observedSize.override !== args.size)
    return `status=unverified\naction=set\nreason=wm size read-back did not match: requested ${args.size}, observed ${observedSize.override ?? "none"}`;
  if (args.density !== undefined && observedDensity.override !== String(args.density))
    return `status=unverified\naction=set\nreason=wm density read-back did not match: requested ${args.density}, observed ${observedDensity.override ?? "none"}`;
  return null;
}

function verifyResetGeometry(observedSize: WmGeometry, observedDensity: WmGeometry): string | null {
  if (observedSize.override !== null || observedDensity.override !== null)
    return `status=unverified\naction=reset\nreason=override remains after reset: size=${observedSize.override ?? "none"}, density=${observedDensity.override ?? "none"}`;
  return null;
}

export async function handleAdbWindowGeometry(
  args: z.infer<typeof ToolSchemas.adbWindowGeometry>,
): Promise<{ content: { type: "text"; text: string }[]; isError: boolean }> {
  const base = adbArgs(args.deviceId);
  const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });
  const action = args.action ?? "get";

  const { error: mutationError, rollback } =
    action === "get"
      ? { error: null, rollback: null }
      : await changeWindowGeometry(base, args, action);

  const sizeResult = await runWmCommand(base, ["size"]);
  const densityResult = await runWmCommand(base, ["density"]);
  if (sizeResult.code !== 0 || densityResult.code !== 0)
    return fail(
      `status=error\naction=${action}\nreason=wm read-back failed: ${sizeResult.stderr.trim() || densityResult.stderr.trim()}`,
    );

  const observedSize = parseWmSize(sizeResult.stdout);
  const observedDensity = parseWmDensity(densityResult.stdout);
  const stateLines = [
    `physicalSize=${valueOrUnknown(observedSize.physical)}`,
    `overrideSize=${noneOrValue(observedSize.override)}`,
    `physicalDensity=${valueOrUnknown(observedDensity.physical)}`,
    `overrideDensity=${noneOrValue(observedDensity.override)}`,
    `rawSize=${JSON.stringify(sizeResult.stdout.trim())}`,
    `rawDensity=${JSON.stringify(densityResult.stdout.trim())}`,
  ];
  if (mutationError)
    return fail(
      [
        mutationError,
        `rollback=${rollback === null ? "not-needed" : rollback ? "ok" : "failed"}`,
        ...stateLines,
      ].join("\n"),
    );
  let verificationError: string | null = null;
  if (action === "set") verificationError = verifySetGeometry(args, observedSize, observedDensity);
  else if (action === "reset")
    verificationError = verifyResetGeometry(observedSize, observedDensity);
  if (verificationError) return fail([verificationError, ...stateLines].join("\n"));

  const lines = [`status=${statusForAction(action)}`, `action=${action}`, ...stateLines];
  return { content: [{ type: "text" as const, text: lines.join("\n") }], isError: false };
}

export async function handleAdbLogcat(args: z.infer<typeof ToolSchemas.adbLogcat>) {
  const base = adbArgs(args.deviceId);
  const notes: string[] = [];

  if (args.clear !== false) {
    const cleared = await run("adb", [...base, "logcat", "-c"], { timeout: 60_000 });
    if (cleared.code !== 0) notes.push(`logcat -c failed: ${cleared.stderr.trim()}`);
  }

  const waitMs = Math.max(0, (args.durationSec ?? 10) * 1000);
  if (waitMs > 0) await sleep(waitMs);

  const r = await run(
    "adb",
    [...base, "logcat", "-d", "-v", "time", ...(args.tag ? [args.tag] : [])],
    {
      timeout: 120_000,
    },
  );
  if (r.code !== 0) {
    const err = [`logcat -d failed (exit=${r.code})`, r.stderr.trim(), ...notes]
      .filter(Boolean)
      .join("\n");
    return { content: [{ type: "text" as const, text: err }], isError: true };
  }

  const allLines = r.stdout.split("\n").filter((l) => l.trim().length > 0);
  let lines = allLines;
  if (args.pattern) {
    let re: RegExp;
    try {
      re = new RegExp(args.pattern, "m");
    } catch (error) {
      return {
        content: [{ type: "text" as const, text: `Invalid pattern regex: ${errorMessage(error)}` }],
        isError: true,
      };
    }
    lines = allLines.filter((l) => re.test(l));
  }

  const truncated = lines.length > LOGCAT_MAX_LINES;
  const body = truncated ? lines.slice(-LOGCAT_MAX_LINES) : lines;
  const header = [
    `total=${allLines.length} matched=${lines.length} shown=${body.length}` +
      (truncated ? ` (last ${LOGCAT_MAX_LINES})` : ""),
    ...(args.pattern ? [`pattern=${args.pattern}`] : []),
    ...(args.tag ? [`tag=${args.tag}`] : []),
    ...notes,
  ];
  return {
    content: [{ type: "text" as const, text: [...header, "--- logcat ---", ...body].join("\n") }],
  };
}

export async function handleRuntimeDump(args: z.infer<typeof ToolSchemas.runtimeDump>) {
  const wantsPackage = args.kind === "package" || args.kind === "meminfo";
  if (args.packageName && !validatePackageName(args.packageName)) {
    return { content: [{ type: "text" as const, text: "Invalid package name." }], isError: true };
  }
  const base = adbArgs(args.deviceId);
  const dumpArgs = ["shell", "dumpsys", args.kind];
  const ignored = args.packageName && !wantsPackage;
  if (wantsPackage && args.packageName) dumpArgs.push(args.packageName);
  const r = await run("adb", [...base, ...dumpArgs], { timeout: 120_000 });
  const head = `cmd=adb ${base.join(" ")} ${dumpArgs.join(" ")}`.replace(/\s+/g, " ").trim();
  const note = ignored ? `\nnote=packageName ignored for kind=${args.kind}` : "";
  const out = `${head}${note}\nexit=${r.code}\n--- stdout ---\n${capOutput(r.stdout)}\n--- stderr ---\n${capOutput(r.stderr)}`;
  return { content: [{ type: "text" as const, text: out }], isError: r.code !== 0 };
}

/** Repo root as seen from src/ (tsx) or dist/ (compiled) — one level up in both cases. */
const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

const HOOK_METHOD_SCRIPT = join(REPO_ROOT, "frida-scripts", "hook-method.js");

async function requireFridaCli(): Promise<string> {
  const cli = await resolveFridaCli(REPO_ROOT);
  if (!cli) throw new Error("frida CLI not found — run 'make setup' (vendors python-venv)");
  return cli;
}

/** `frida-ps` next to the resolved frida CLI (offline venv), else the PATH one. */
async function fridaPsPath(cli: string): Promise<string> {
  const sibling = join(dirname(cli), "frida-ps");
  try {
    await access(sibling, constants.X_OK);
    return sibling;
  } catch {
    return "frida-ps";
  }
}

function fridaDeviceArgs(deviceId?: string): string[] {
  return deviceId ? ["-D", deviceId] : ["-U"];
}

export async function handleFridaPs(args: z.infer<typeof ToolSchemas.fridaPs>) {
  const cli = await requireFridaCli();
  const server = await ensureServer(args.deviceId, REPO_ROOT);
  const ps = await fridaPsPath(cli);
  const deviceArgs = fridaDeviceArgs(args.deviceId);
  const r = await run(ps, [...deviceArgs, "-a", "-i"], { timeout: 60_000 });
  const header = [
    `server=${server.server} (${server.abi})`,
    `cmd=frida-ps ${deviceArgs.join(" ")} -a -i`,
    `exit=${r.code}`,
  ];
  const out = [...header, "--- stdout ---", capOutput(r.stdout), "--- stderr ---", r.stderr].join(
    "\n",
  );
  return { content: [{ type: "text" as const, text: out }], isError: r.code !== 0 };
}

interface FridaScriptRun {
  packageName: string;
  deviceId?: string;
  source: string;
  spawn?: boolean;
  durationSec?: number;
}

/**
 * Write the script to a temp file and run frida for a duration-derived budget.
 * Frida has no "trace for N seconds" flag, so the timeout kill is how a live
 * session normally ends; that specific case is reported as success.
 */
async function runFridaScript(o: FridaScriptRun) {
  const cli = await requireFridaCli();
  // Hooking spawns/attaches on the device, so provision frida-server first.
  // ensureServer is idempotent and surfaces ABI/rootability failures early.
  const server = await ensureServer(o.deviceId, REPO_ROOT);
  const spawn = o.spawn !== false;
  const durationSec = o.durationSec ?? 30;
  const target = [
    ...fridaDeviceArgs(o.deviceId),
    ...(spawn ? ["-f", o.packageName] : [o.packageName]),
  ];
  const dir = await tmpDir("android-mcp-frida-");
  const scriptFile = join(dir, "hook.js");
  const timeoutMs = Math.max(1, durationSec) * 1000 + 15_000;
  const started = Date.now();
  try {
    await writeFile(scriptFile, o.source, "utf8");
    const r = await run(cli, [...target, "-l", scriptFile], { timeout: timeoutMs });
    const budgetKill = r.code !== 0 && Date.now() - started >= timeoutMs - 1_000;
    const header = [
      `cmd=frida ${[...target, "-l", "<tmp>/hook.js"].join(" ")}`,
      `server=${server.server} (${server.abi})`,
      `durationSec=${durationSec}` +
        (budgetKill ? " (session killed at the duration budget; expected for live traces)" : ""),
      `exit=${r.code}`,
    ];
    const out = [
      ...header,
      "--- stdout ---",
      capOutput(r.stdout),
      "--- stderr ---",
      r.stderr.trim(),
    ].join("\n");
    return {
      content: [{ type: "text" as const, text: out }],
      isError: r.code !== 0 && !budgetKill,
    };
  } finally {
    await cleanup(dir);
  }
}

async function readHookSource(args: { script?: string; scriptPath?: string }): Promise<string> {
  if (args.script && args.script.trim().length > 0) return args.script;
  if (!args.scriptPath) {
    throw new Error("frida_hook needs a hook script: pass 'script' (inline JS) or 'scriptPath'");
  }
  try {
    return await readFile(args.scriptPath, "utf8");
  } catch (error) {
    throw new Error(`failed to read scriptPath '${args.scriptPath}': ${errorMessage(error)}`);
  }
}

export async function handleFridaHook(args: z.infer<typeof ToolSchemas.fridaHook>) {
  const source = await readHookSource(args);
  return runFridaScript({
    packageName: args.packageName,
    deviceId: args.deviceId,
    source,
    spawn: args.spawn,
    durationSec: args.durationSec,
  });
}

export async function handleFridaTraceMethods(args: z.infer<typeof ToolSchemas.fridaTraceMethods>) {
  let lib: string;
  try {
    lib = await readFile(HOOK_METHOD_SCRIPT, "utf8");
  } catch (error) {
    throw new Error(
      `built-in trace script not found at frida-scripts/hook-method.js: ${errorMessage(error)}`,
    );
  }
  // JSON.stringify keeps an odd className/regex from breaking out of the JS literal.
  const config = `var CONFIG = ${JSON.stringify({
    className: args.className,
    methodRegex: args.methodRegex ?? ".*",
    maxLen: 256,
  })};\n`;
  return runFridaScript({
    packageName: args.packageName,
    deviceId: args.deviceId,
    source: config + lib,
    spawn: true,
    durationSec: args.durationSec,
  });
}

// net_capture lives in src/netCapture.ts; the handler is re-exported below.

// ---------------------------------------------------------------------------
// Extra tools (build/test/device/logs/ui/emulator/static/profiling/multi/serve)
// ---------------------------------------------------------------------------

export async function handleGradleTest(a: z.infer<typeof ToolSchemas.gradleTest>) {
  const args = [":app:test", ...(a.offline ? ["--offline"] : []), ...(a.args ?? [])];
  const r = await runGradle(args, { cwd: a.projectPath, timeout: 600_000 });
  return {
    content: [
      {
        type: "text" as const,
        text: `exit=${r.code}\n${(r.stdout + "\n" + r.stderr).slice(-12000)}`,
      },
    ],
    isError: r.code !== 0,
  };
}
export async function handleGradleLint(a: z.infer<typeof ToolSchemas.gradleLint>) {
  const args = [":app:lint", ...(a.offline ? ["--offline"] : []), ...(a.args ?? [])];
  const r = await runGradle(args, { cwd: a.projectPath, timeout: 600_000 });
  return {
    content: [
      {
        type: "text" as const,
        text: `exit=${r.code}\n${(r.stdout + "\n" + r.stderr).slice(-12000)}`,
      },
    ],
    isError: r.code !== 0,
  };
}
export async function handleGradleDependencies(a: z.infer<typeof ToolSchemas.gradleDependencies>) {
  const r2 = await runGradle(
    ["dependencies", "--configuration", a.configuration || "debugRuntimeClasspath"],
    { cwd: a.projectPath, timeout: 300_000 },
  );
  return {
    content: [
      {
        type: "text" as const,
        text: `exit=${r2.code}\n${(r2.stdout + "\n" + r2.stderr).slice(-12000)}`,
      },
    ],
    isError: r2.code !== 0,
  };
}
export async function handleBuildVariant(a: z.infer<typeof ToolSchemas.buildVariant>) {
  const module = a.module ?? ":app";
  if (!/^:[A-Za-z0-9_.-]+(?::[A-Za-z0-9_.-]+)*$/.test(module)) {
    return {
      content: [{ type: "text" as const, text: `Invalid Gradle module path: ${module}` }],
      isError: true,
    };
  }
  const label = a.variant.trim().replace(/^assemble/, "");
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(label)) {
    return {
      content: [
        {
          type: "text" as const,
          text: `Invalid variant label: ${a.variant}. Pass a variant name such as debug or stagingDebug, not a Gradle task or option.`,
        },
      ],
      isError: true,
    };
  }
  const suffix = label.charAt(0).toUpperCase() + label.slice(1);

  // Discover assemble tasks so an unknown flavor fails before a build is
  // attempted. Discovery is best-effort: a project whose task listing fails
  // still gets the deterministic mapping and Gradle's own task error.
  const discovery = await runGradle([`${module}:tasks`, "--all", "-q"], {
    cwd: a.projectPath,
    timeout: 180_000,
  });
  const available = [
    ...new Set([...discovery.stdout.matchAll(/\bassemble([A-Z][A-Za-z0-9]*)\b/g)].map((m) => m[1])),
  ];
  let resolvedSuffix = suffix;
  if (discovery.code === 0 && available.length > 0) {
    const match = available.find((name) => name.toLowerCase() === suffix.toLowerCase());
    if (!match) {
      return {
        content: [
          {
            type: "text" as const,
            text:
              `Unknown variant "${a.variant}" for module ${module}. ` +
              `Available assemble tasks: ${available.map((n) => `assemble${n}`).join(", ")}`,
          },
        ],
        isError: true,
      };
    }
    resolvedSuffix = match;
  }
  const task = `${module}:assemble${resolvedSuffix}`;
  if (!validateGradleTask(task)) {
    return {
      content: [{ type: "text" as const, text: `Invalid resolved Gradle task: ${task}` }],
      isError: true,
    };
  }
  const args = [task, ...(a.offline ? ["--offline"] : []), ...(a.args ?? [])];
  const r = await runGradle(args, { cwd: a.projectPath, timeout: 600_000 });
  return {
    content: [
      {
        type: "text" as const,
        text: `task=${task}\nexit=${r.code}\n${(r.stdout + "\n" + r.stderr).slice(-12000)}`,
      },
    ],
    isError: r.code !== 0,
  };
}
export async function handleBaselineProfileGenerate(
  a: z.infer<typeof ToolSchemas.baselineProfileGenerate>,
) {
  const args = [`${a.module}:connectedAndroidTest`, ...(a.args ?? [])];
  const r = await runGradle(args, { cwd: a.projectPath, timeout: 900_000 });
  return {
    content: [
      {
        type: "text" as const,
        text: `exit=${r.code}\n${(r.stdout + "\n" + r.stderr).slice(-12000)}`,
      },
    ],
    isError: r.code !== 0,
  };
}
// Device interaction
export async function handleAdbPush(a: z.infer<typeof ToolSchemas.adbPush>) {
  const r = await run("adb", [...adbArgs(a.deviceId), "push", a.localPath, a.remotePath], {
    timeout: 300_000,
  });
  return { content: [{ type: "text" as const, text: r.stdout + r.stderr }], isError: r.code !== 0 };
}
export async function handleAdbPull(a: z.infer<typeof ToolSchemas.adbPull>) {
  // ISSUE-102: an omitted destination must not land in the server's current
  // working directory. Keep tool-owned artifacts under the managed temp root.
  const local =
    a.localPath ?? join(await tmpDir("android-mcp-pull-"), basename(a.remotePath) || "pulled");
  const r = await run("adb", [...adbArgs(a.deviceId), "pull", a.remotePath, local], {
    timeout: 300_000,
  });
  return {
    content: [{ type: "text" as const, text: `saved to ${local}\n${r.stdout + r.stderr}` }],
    isError: r.code !== 0,
  };
}
export async function handleAdbRm(a: z.infer<typeof ToolSchemas.adbRm>) {
  // Issue 67: the device shell re-parses everything after "shell", so the
  // path must be metachar-free, in a test-relevant scope, and remote-quoted.
  if (!validateRemotePath(a.remotePath)) {
    return {
      content: [
        {
          type: "text" as const,
          text: "Invalid remote path: must be absolute, under /sdcard, /storage/emulated, /data/local/tmp, /cache or /data/data, free of shell metacharacters and '..'.",
        },
      ],
      isError: true,
    };
  }
  const r = await run(
    "adb",
    [...adbArgs(a.deviceId), "shell", "rm", "-rf", shquote(a.remotePath)],
    {
      timeout: 60_000,
    },
  );
  return { content: [{ type: "text" as const, text: r.stdout + r.stderr }], isError: r.code !== 0 };
}
export async function handleAdbUninstall(a: z.infer<typeof ToolSchemas.adbUninstall>) {
  if (!validatePackageName(a.packageName))
    return { content: [{ type: "text" as const, text: "Invalid package name." }], isError: true };
  const r = await run("adb", [...adbArgs(a.deviceId), "uninstall", a.packageName], {
    timeout: 120_000,
  });
  return { content: [{ type: "text" as const, text: r.stdout + r.stderr }], isError: r.code !== 0 };
}
export async function handleAdbClearData(a: z.infer<typeof ToolSchemas.adbClearData>) {
  if (!validatePackageName(a.packageName))
    return { content: [{ type: "text" as const, text: "Invalid package name." }], isError: true };
  const r = await run("adb", [...adbArgs(a.deviceId), "shell", "pm", "clear", a.packageName], {
    timeout: 60_000,
  });
  return { content: [{ type: "text" as const, text: r.stdout + r.stderr }], isError: r.code !== 0 };
}
export async function handleAdbForceStop(a: z.infer<typeof ToolSchemas.adbForceStop>) {
  if (!validatePackageName(a.packageName))
    return { content: [{ type: "text" as const, text: "Invalid package name." }], isError: true };
  const r = await run("adb", [...adbArgs(a.deviceId), "shell", "am", "force-stop", a.packageName], {
    timeout: 60_000,
  });
  return { content: [{ type: "text" as const, text: r.stdout + r.stderr }], isError: r.code !== 0 };
}
export async function handleAdbReboot(a: z.infer<typeof ToolSchemas.adbReboot>) {
  const r = await run("adb", [...adbArgs(a.deviceId), "reboot"], { timeout: 60_000 });
  const output = (r.stdout + r.stderr).trim();
  const prefix = a.deviceId ? `device ${a.deviceId}: ` : "";
  const message =
    r.code === 0
      ? `${prefix}${output || "rebooting"}`
      : `${prefix}reboot failed (exit ${r.code}): ${output || "no output"}`;
  return { content: [{ type: "text" as const, text: message }], isError: r.code !== 0 };
}
export async function handleAdbScreenrecord(a: z.infer<typeof ToolSchemas.adbScreenrecord>) {
  const dur = Math.max(1, a.durationSec ?? 10);
  const base = adbArgs(a.deviceId);
  // Unique per call: a fixed device path lets overlapping recordings clobber
  // each other and leaves sensitive video on the device (issue 84 pattern).
  const remote = `/sdcard/screenrecord-${process.pid}-${Date.now()}-${Math.random()
    .toString(36)
    .slice(2, 8)}.mp4`;
  let archived = false;
  let local = a.outputPath;
  if (!local) {
    await ensureCapturesDir();
    local = nextCapturePath({
      kind: "screenrecord",
      deviceId: a.deviceId,
      packageName: a.packageName,
    });
    archived = true;
  }
  try {
    const r = await run(
      "adb",
      [...base, "shell", "screenrecord", "--time-limit", String(dur), remote],
      { timeout: (dur + 5) * 1000 },
    );
    if (r.code !== 0)
      return {
        content: [{ type: "text" as const, text: `screenrecord failed: ${r.stderr}` }],
        isError: true,
      };
    const r2 = await run("adb", [...base, "pull", remote, local], { timeout: 120_000 });
    if (r2.code === 0 && archived) await pruneCaptures().catch(() => 0);
    const suffix = archived ? `\narchive=true` : "";
    return {
      content: [
        { type: "text" as const, text: `saved ${local}${suffix}\n${r2.stdout + r2.stderr}` },
      ],
      isError: r2.code !== 0,
    };
  } finally {
    await run("adb", [...base, "shell", "rm", "-f", remote], { timeout: 15_000 }).catch(
      () => undefined,
    );
  }
}

export async function handleScreenshotBaselineSave(
  args: z.infer<typeof ToolSchemas.screenshotBaselineSave>,
) {
  let sourcePath = args.sourcePath;
  let temp: string | null = null;
  try {
    if (!sourcePath) {
      temp = await tmpDir("android-mcp-baseline-");
      sourcePath = join(temp, "capture.png");
      const captured = await captureScreenshotTo({ deviceId: args.deviceId }, sourcePath);
      if ("error" in captured)
        return {
          content: [{ type: "text" as const, text: captured.error }],
          isError: true,
        };
    }
    const record = await saveBaseline({
      name: args.name,
      sourcePath,
      deviceId: args.deviceId,
      packageName: args.packageName,
      sourceCapture: sourcePath,
      overwrite: args.overwrite,
    });
    const lines = [
      "status=saved",
      `name=${record.name}`,
      `path=${record.path}`,
      `sha256=${record.sha256}`,
      `deviceId=${record.deviceId}`,
      `packageName=${record.packageName}`,
      `bytes=${record.bytes}`,
    ];
    return { content: [{ type: "text" as const, text: lines.join("\n") }], isError: false };
  } catch (error) {
    return {
      content: [{ type: "text" as const, text: `status=error\nreason=${errorMessage(error)}` }],
      isError: true,
    };
  } finally {
    if (temp) await cleanup(temp);
  }
}

export async function handleScreenshotBaselineList() {
  try {
    const records = await listBaselines();
    const lines = [`count=${records.length}`];
    for (const record of records) {
      lines.push(
        [
          `name=${record.name}`,
          `sha256=${record.sha256}`,
          `deviceId=${record.deviceId}`,
          `packageName=${record.packageName}`,
          `createdAt=${record.createdAt}`,
          `path=${record.path}`,
        ].join("\t"),
      );
    }
    return { content: [{ type: "text" as const, text: lines.join("\n") }], isError: false };
  } catch (error) {
    return {
      content: [{ type: "text" as const, text: `status=error\nreason=${errorMessage(error)}` }],
      isError: true,
    };
  }
}

export async function handleProjectInspect(a: z.infer<typeof ToolSchemas.projectInspect>) {
  if (!notOptionLike(a.projectPath))
    return {
      content: [
        {
          type: "text" as const,
          text: `Invalid project path: must not start with '-': ${a.projectPath}`,
        },
      ],
      isError: true,
    };
  try {
    const report = inspectProject(a);
    return {
      content: [{ type: "text" as const, text: renderDiagnostics(report) }],
      isError: false,
    };
  } catch (error) {
    return {
      content: [{ type: "text" as const, text: `status=error\nreason=${errorMessage(error)}` }],
      isError: true,
    };
  }
}

export async function handleTestPlan(a: z.infer<typeof ToolSchemas.testPlan>) {
  if (!notOptionLike(a.projectPath))
    return {
      content: [
        {
          type: "text" as const,
          text: `Invalid project path: must not start with '-': ${a.projectPath}`,
        },
      ],
      isError: true,
    };
  try {
    const report = generateTestPlan(a);
    return {
      content: [{ type: "text" as const, text: renderTestPlan(report) }],
      isError: false,
    };
  } catch (error) {
    return {
      content: [{ type: "text" as const, text: `status=error\nreason=${errorMessage(error)}` }],
      isError: true,
    };
  }
}

export async function handleTestSuiteRun(a: z.infer<typeof ToolSchemas.testSuiteRun>) {
  if (!notOptionLike(a.projectPath))
    return {
      content: [
        {
          type: "text" as const,
          text: `Invalid project path: must not start with '-': ${a.projectPath}`,
        },
      ],
      isError: true,
    };
  try {
    const report = await runSuite(a);
    return {
      content: [{ type: "text" as const, text: renderTestSuiteRun(report) }],
      isError: report.status === "failed",
    };
  } catch (error) {
    return {
      content: [{ type: "text" as const, text: `status=error\nreason=${errorMessage(error)}` }],
      isError: true,
    };
  }
}

function jsonOut(value: unknown): { content: [{ type: "text"; text: string }]; isError: boolean } {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2).slice(0, 24_000) }],
    isError: false,
  };
}

function errorOut(message: string): {
  content: [{ type: "text"; text: string }];
  isError: boolean;
} {
  return {
    content: [{ type: "text" as const, text: `status=error\nreason=${message}` }],
    isError: true,
  };
}

export async function handleEnergyNetworkAudit(a: z.infer<typeof ToolSchemas.energyNetworkAudit>) {
  try {
    const report = await auditEnergyNetwork(a);
    return {
      content: [{ type: "text" as const, text: renderEnergyReport(report) }],
      isError: false,
    };
  } catch (error) {
    return {
      content: [{ type: "text" as const, text: `status=error\nreason=${errorMessage(error)}` }],
      isError: true,
    };
  }
}

export async function handleProjectCheckpoint(a: z.infer<typeof ToolSchemas.projectCheckpoint>) {
  try {
    switch (a.action) {
      case "create":
        return jsonOut({
          status: "ok",
          action: "create",
          ...(await createCheckpoint({
            projectPath: a.projectPath,
            name: a.name,
            excludeDirs: a.excludeDirs,
          })),
        });
      case "list":
        return jsonOut({ status: "ok", action: "list", checkpoints: listCheckpoints() });
      case "diff": {
        const name = a.name ?? "";
        if (!name) return errorOut("project_checkpoint diff requires a checkpoint name");
        const d = diffCheckpoint({ name, projectPath: a.projectPath, excludeDirs: a.excludeDirs });
        return jsonOut({ status: d.error ? "error" : "ok", action: "diff", ...d });
      }
      case "restore": {
        const name = a.name ?? "";
        if (!name) return errorOut("project_checkpoint restore requires a checkpoint name");
        const r = restoreCheckpoint({
          name,
          projectPath: a.projectPath,
          excludeDirs: a.excludeDirs,
          dryRun: a.dryRun,
          confirm: a.confirm,
        });
        return jsonOut({ status: r.error ? "error" : "ok", action: "restore", ...r });
      }
    }
  } catch (error) {
    return {
      content: [{ type: "text" as const, text: `status=error\nreason=${errorMessage(error)}` }],
      isError: true,
    };
  }
}

export async function handleReleaseNotesGenerate(
  a: z.infer<typeof ToolSchemas.releaseNotesGenerate>,
) {
  try {
    const report = await generateReleaseNotes(a);
    return {
      content: [{ type: "text" as const, text: renderReleaseNotes(report) }],
      isError: report.status === "error",
    };
  } catch (error) {
    return {
      content: [{ type: "text" as const, text: `status=error\nreason=${errorMessage(error)}` }],
      isError: true,
    };
  }
}

function renderDiagnostics(value: unknown): string {
  return JSON.stringify(value, null, 2).slice(0, 24_000);
}

function invalidReportPath(path: string) {
  return {
    content: [
      { type: "text" as const, text: `Invalid report path: must not start with '-': ${path}` },
    ],
    isError: true,
  };
}

export async function handleTestFailureAnalyze(a: z.infer<typeof ToolSchemas.testFailureAnalyze>) {
  if (!notOptionLike(a.reportPath)) return invalidReportPath(a.reportPath);
  try {
    return {
      content: [{ type: "text" as const, text: renderDiagnostics(analyzeTestFailure(a)) }],
      isError: false,
    };
  } catch (error) {
    return {
      content: [{ type: "text" as const, text: `status=error\nreason=${errorMessage(error)}` }],
      isError: true,
    };
  }
}

export async function handleFlakyTestHistory(a: z.infer<typeof ToolSchemas.flakyTestHistory>) {
  try {
    const history = flakyTestHistory(a);
    return {
      content: [
        {
          type: "text" as const,
          text: renderDiagnostics({ status: "ok", flakyCount: history.length, history }),
        },
      ],
      isError: false,
    };
  } catch (error) {
    return {
      content: [{ type: "text" as const, text: `status=error\nreason=${errorMessage(error)}` }],
      isError: true,
    };
  }
}

export async function handleTestFailureBundle(a: z.infer<typeof ToolSchemas.testFailureBundle>) {
  if (!notOptionLike(a.reportPath)) return invalidReportPath(a.reportPath);
  try {
    return {
      content: [{ type: "text" as const, text: renderDiagnostics(buildFailureBundle(a)) }],
      isError: false,
    };
  } catch (error) {
    return {
      content: [{ type: "text" as const, text: `status=error\nreason=${errorMessage(error)}` }],
      isError: true,
    };
  }
}

export async function handleAdbInput(a: z.infer<typeof ToolSchemas.adbInput>) {
  const base = adbArgs(a.deviceId);
  let args: string[] = [];
  switch (a.action) {
    case "tap":
      args = [...base, "shell", "input", "tap", String(a.x ?? 0), String(a.y ?? 0)];
      break;
    case "swipe":
      args = [
        ...base,
        "shell",
        "input",
        "swipe",
        String(a.x ?? 0),
        String(a.y ?? 0),
        String(a.x2 ?? 0),
        String(a.y2 ?? 0),
      ];
      break;
    // Issue 67: text is user-controlled; %s keeps `input text` spaces working
    // and shquote keeps it one remote argument.
    case "text":
      args = [...base, "shell", "input", "text", shquote((a.text ?? "").replace(/ /g, "%s"))];
      break;
    case "keyevent": {
      const kc = a.keycode ?? "KEYCODE_ENTER";
      if (!/^[A-Za-z0-9_]+$/.test(kc))
        return { content: [{ type: "text" as const, text: "Invalid keycode." }], isError: true };
      args = [...base, "shell", "input", "keyevent", kc];
      break;
    }
  }
  const r = await run("adb", args, { timeout: 30_000 });
  return { content: [{ type: "text" as const, text: r.stdout + r.stderr }], isError: r.code !== 0 };
}
export async function handleAdbDeepLink(a: z.infer<typeof ToolSchemas.adbDeepLink>) {
  // Issue 67: the URI is remote-shell-quoted so '&' and friends survive the
  // device shell as one argument; an optional package uses the dedicated -p
  // flag instead of a positional.
  if (a.packageName && !validatePackageName(a.packageName)) {
    return { content: [{ type: "text" as const, text: "Invalid package name." }], isError: true };
  }
  const args = [
    ...adbArgs(a.deviceId),
    "shell",
    "am",
    "start",
    "-a",
    "android.intent.action.VIEW",
    "-d",
    shquote(a.uri),
  ];
  if (a.packageName) args.push("-p", shquote(a.packageName));
  const r = await run("adb", args, { timeout: 30_000 });
  return { content: [{ type: "text" as const, text: r.stdout + r.stderr }], isError: r.code !== 0 };
}
export async function handleAdbBroadcast(a: z.infer<typeof ToolSchemas.adbBroadcast>) {
  if (!validateIntentAction(a.action)) {
    return {
      content: [
        {
          type: "text" as const,
          text: "Invalid action: must be a dotted intent action with no shell metacharacters.",
        },
      ],
      isError: true,
    };
  }
  // Extras are remote-shell-quoted too; each must stay one remote argument.
  const args = [
    ...adbArgs(a.deviceId),
    "shell",
    "am",
    "broadcast",
    "-a",
    a.action,
    ...(a.extras ?? []).map(shquote),
  ];
  const r = await run("adb", args, { timeout: 30_000 });
  return { content: [{ type: "text" as const, text: r.stdout + r.stderr }], isError: r.code !== 0 };
}
export async function handleAdbServiceStart(a: z.infer<typeof ToolSchemas.adbServiceStart>) {
  if (!validateComponent(a.component)) {
    return {
      content: [
        {
          type: "text" as const,
          text: "Invalid component: must be package/class with no shell metacharacters.",
        },
      ],
      isError: true,
    };
  }
  const r = await run(
    "adb",
    [...adbArgs(a.deviceId), "shell", "am", "startservice", "-n", shquote(a.component)],
    { timeout: 30_000 },
  );
  return { content: [{ type: "text" as const, text: r.stdout + r.stderr }], isError: r.code !== 0 };
}
export async function handleAdbWifi(a: z.infer<typeof ToolSchemas.adbWifi>) {
  const base = adbArgs(a.deviceId);
  let args: string[] = [];
  if (a.action === "tcpip") args = [...base, "tcpip", String(a.port ?? 5555)];
  else if (a.action === "connect")
    args = [...base, "connect", `${a.host ?? "127.0.0.1"}:${a.port ?? 5555}`];
  else args = [...base, "disconnect", `${a.host ?? "127.0.0.1"}:${a.port ?? 5555}`];
  const r = await run("adb", args, { timeout: 30_000 });
  return { content: [{ type: "text" as const, text: r.stdout + r.stderr }], isError: r.code !== 0 };
}
export async function handleAdbBattery(a: z.infer<typeof ToolSchemas.adbBattery>) {
  const r = await run("adb", [...adbArgs(a.deviceId), "shell", "dumpsys", "battery"], {
    timeout: 30_000,
  });
  return { content: [{ type: "text" as const, text: r.stdout + r.stderr }], isError: r.code !== 0 };
}
// Logs & diagnostics
export async function handleLogcatFiltered(a: z.infer<typeof ToolSchemas.logcatFiltered>) {
  const base = adbArgs(a.deviceId);
  if (a.clear !== false) await run("adb", [...base, "logcat", "-c"], { timeout: 30_000 });
  await new Promise((res) => setTimeout(res, Math.max(0, (a.durationSec ?? 10) * 1000)));
  const args = [...base, "logcat", "-d", "-v", "time"];
  if (a.tag) args.push(a.tag);
  const r = await run("adb", args, { timeout: 120_000 });
  let lines = (r.stdout || "").split("\n");
  if (a.pattern) {
    try {
      const re = new RegExp(a.pattern, "m");
      lines = lines.filter((l) => re.test(l));
    } catch {
      return { content: [{ type: "text" as const, text: `Invalid pattern regex` }], isError: true };
    }
  }
  if (a.packageName) lines = lines.filter((l) => l.includes(a.packageName!));
  const total = (r.stdout || "").split("\n").filter((l) => l.trim()).length;
  const text = [
    `total=${total} matched=${lines.length} shown=${Math.min(lines.length, 500)}`,
    ...lines.slice(0, 500),
  ].join("\n");
  return { content: [{ type: "text" as const, text }], isError: r.code !== 0 };
}
export async function handleAnrCheck(a: z.infer<typeof ToolSchemas.anrCheck>) {
  const r = await run("adb", [...adbArgs(a.deviceId), "shell", "cat", "/data/anr/traces.txt"], {
    timeout: 30_000,
  });
  const text = r.stdout || r.stderr;
  const anr = /ANR in|Application Not Responding/i.test(text);
  return {
    content: [{ type: "text" as const, text: `anr_detected=${anr}\n${text.slice(0, 8000)}` }],
    isError: r.code !== 0,
  };
}
async function resolveCrashSummarySerial(deviceId?: string): Promise<string> {
  if (deviceId) return deviceId;
  const r = await run("adb", ["get-serialno"], { timeout: 15_000 });
  const serial = r.stdout.trim();
  return r.code === 0 && serial && serial !== "unknown" ? serial : "(default)";
}
export async function handleCrashSummary(a: z.infer<typeof ToolSchemas.crashSummary>) {
  const base = adbArgs(a.deviceId);
  const serial = await resolveCrashSummarySerial(a.deviceId);
  const durationSec = Math.max(0, a.durationSec ?? 10);
  const startedAt = new Date().toISOString();
  const header = (status: string) =>
    [
      `status=${status}`,
      `device=${serial}`,
      `window=${startedAt}..${new Date().toISOString()}`,
      `duration=${durationSec}s`,
    ].join("\n");

  const clear = await run("adb", [...base, "logcat", "-c"], { timeout: 30_000 });
  if (clear.code !== 0) {
    return {
      content: [
        {
          type: "text" as const,
          text: `${header("not-assessed")}\ncrashes=unavailable\nlogcat -c failed (exit ${clear.code}): ${clear.stderr.trim()}`,
        },
      ],
      isError: true,
    };
  }

  await new Promise((res) => setTimeout(res, durationSec * 1000));
  const r = await run("adb", [...base, "logcat", "-d"], { timeout: 120_000 });
  if (r.code !== 0) {
    return {
      content: [
        {
          type: "text" as const,
          text: `${header("unavailable")}\ncrashes=unavailable\nlogcat -d failed (exit ${r.code}): ${r.stderr.trim()}`,
        },
      ],
      isError: true,
    };
  }

  const crashes = (r.stdout || "")
    .split("\n")
    .filter((l) => /FATAL EXCEPTION|AndroidRuntime/i.test(l));
  const status = crashes.length > 0 ? "crashes-found" : "no-crashes-observed";
  return {
    content: [
      {
        type: "text" as const,
        text: `${header(status)}\ncrashes=${crashes.length}\n${crashes.slice(0, 50).join("\n")}`,
      },
    ],
    isError: false,
  };
}
// UI inspection
export async function handleUiDump(a: z.infer<typeof ToolSchemas.uiDump>) {
  const remote = "/sdcard/window_dump.xml";
  const local = a.outputPath ?? join(await tmpDir("android-mcp-ui-dump-"), "window.xml");
  const base = adbArgs(a.deviceId);
  let r = await run("adb", [...base, "shell", "uiautomator", "dump", remote], { timeout: 60_000 });
  if (r.code !== 0)
    return {
      content: [{ type: "text" as const, text: `uiautomator dump failed: ${r.stderr}` }],
      isError: true,
    };
  r = await run("adb", [...base, "pull", remote, local], { timeout: 60_000 });
  return {
    content: [{ type: "text" as const, text: `saved ${local}\n${r.stdout + r.stderr}` }],
    isError: r.code !== 0,
  };
}
export async function handleComposeRecomposition(
  a: z.infer<typeof ToolSchemas.composeRecomposition>,
) {
  const base = adbArgs(a.deviceId);
  // Issue 67: the optional package filter gets the same validation as every
  // other package-typed input.
  if (a.packageName && !validatePackageName(a.packageName)) {
    return { content: [{ type: "text" as const, text: "Invalid package name." }], isError: true };
  }
  const r = await run(
    "adb",
    [...base, "shell", "dumpsys", "activity", a.packageName ? shquote(a.packageName) : ""].filter(
      Boolean,
    ),
    { timeout: 60_000 },
  );
  return {
    content: [
      {
        type: "text" as const,
        text: `exit=${r.code}\n${(r.stdout + "\n" + r.stderr).slice(0, 8000)}`,
      },
    ],
    isError: r.code !== 0,
  };
}
export async function handleLayoutBounds(a: z.infer<typeof ToolSchemas.layoutBounds>) {
  const base = adbArgs(a.deviceId);
  const val = a.enabled ? "true" : "false";
  const r = await run("adb", [...base, "shell", "setprop", "debug.layout", val], {
    timeout: 30_000,
  });
  return {
    content: [{ type: "text" as const, text: `debug.layout=${val}\n${r.stdout + r.stderr}` }],
    isError: r.code !== 0,
  };
}
// Emulator management
// Issue 68: avd names are caller-controlled values passed next to option
// flags; a leading '-' could be parsed as a flag instead of the name.
export async function handleAvdCreate(a: z.infer<typeof ToolSchemas.avdCreate>) {
  if (!notOptionLike(a.avdName))
    return {
      content: [{ type: "text" as const, text: "Invalid avd name: must not start with '-'." }],
      isError: true,
    };
  const r = await run(
    "avdmanager",
    ["create", "avd", "-n", a.avdName, "-k", a.systemImage, "-d", a.device],
    { timeout: 120_000 },
  );
  return { content: [{ type: "text" as const, text: r.stdout + r.stderr }], isError: r.code !== 0 };
}
export async function handleAvdDelete(a: z.infer<typeof ToolSchemas.avdDelete>) {
  if (!notOptionLike(a.avdName))
    return {
      content: [{ type: "text" as const, text: "Invalid avd name: must not start with '-'." }],
      isError: true,
    };
  const r = await run("avdmanager", ["delete", "avd", "-n", a.avdName], { timeout: 60_000 });
  return { content: [{ type: "text" as const, text: r.stdout + r.stderr }], isError: r.code !== 0 };
}
const AVD_NAME_RE = /^[A-Za-z0-9._-]+$/;
const WIPE_POLL_MS = 250;

async function runningEmulatorSerials(): Promise<string[] | null> {
  const r = await run("adb", ["devices"], { timeout: 15_000 });
  if (r.code !== 0) return null;
  return r.stdout
    .split("\n")
    .slice(1)
    .map((line) => line.trim().split(/\s+/)[0] ?? "")
    .filter((serial) => /^emulator-\d+$/.test(serial));
}

async function emulatorAvdName(serial: string): Promise<string | null> {
  const r = await run("adb", ["-s", serial, "emu", "avd", "name"], { timeout: 15_000 });
  if (r.code !== 0) return null;
  const name = r.stdout
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line && line !== "OK");
  return name ?? null;
}

// Issue 86: wipe is a bounded lifecycle, not a long-running `emulator` call
// under a generic timeout. The tool resolves the exact AVD, refuses to touch a
// running target, starts one controlled instance, waits for the reset to reach
// boot completion, then shuts down that exact ADB serial and waits for the
// child to exit. It never reads PID files, so a stale record cannot terminate
// an unrelated process, and it never kills emulator processes by name.
export async function handleAvdWipe(a: z.infer<typeof ToolSchemas.avdWipe>) {
  const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });
  if (!notOptionLike(a.avdName) || !AVD_NAME_RE.test(a.avdName))
    return fail(`Invalid avd name: ${a.avdName}`);

  const listed = await run("emulator", ["-list-avds"], { timeout: 30_000 });
  if (listed.code !== 0)
    return fail(
      `status=unavailable\navd=${a.avdName}\nreason=emulator -list-avds failed (exit ${listed.code}): ${listed.stderr.trim()}`,
    );
  const avds = listed.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (!avds.includes(a.avdName))
    return fail(
      `status=not-found\navd=${a.avdName}\nwipe=not-started\navailable=${avds.join(",") || "(none)"}`,
    );

  const before = await runningEmulatorSerials();
  if (before === null)
    return fail(
      `status=unavailable\navd=${a.avdName}\nreason=adb devices failed; cannot prove the target is stopped`,
    );
  for (const serial of before) {
    if ((await emulatorAvdName(serial)) === a.avdName)
      return fail(
        `status=refused\navd=${a.avdName}\nreason=already-running\nserial=${serial}\nwipe=not-started\n` +
          `Refusing to wipe a running AVD. Stop it explicitly first.`,
      );
  }

  const deadline = Date.now() + Math.max(1, a.timeoutSec ?? 300) * 1000;
  const child = spawnManaged(
    "emulator",
    [
      "-avd",
      a.avdName,
      "-wipe-data",
      "-no-window",
      "-no-audio",
      "-no-snapshot-save",
      "-gpu",
      "swiftshader_indirect",
    ],
    { stdio: "ignore" },
  );
  let spawnError: Error | null = null;
  void child.waitForSpawn().catch((error) => {
    spawnError = error;
  });

  let serial: string | null = null;
  while (!serial && Date.now() < deadline) {
    if (spawnError || child.exitCode !== null) break;
    const now = await runningEmulatorSerials();
    for (const candidate of (now ?? []).filter((s) => !before.includes(s))) {
      if ((await emulatorAvdName(candidate)) === a.avdName) {
        serial = candidate;
        break;
      }
    }
    if (!serial) await sleep(WIPE_POLL_MS);
  }
  if (!serial) {
    const instance = await child.stop();
    const reason = spawnError
      ? `emulator failed to spawn: ${(spawnError as Error).message}`
      : "no matching emulator serial became ready before the deadline";
    return fail(
      `status=timeout\navd=${a.avdName}\nphase=serial\nwipe=indeterminate\ninstance=${instance}\nreason=${reason}`,
    );
  }

  let booted = false;
  while (!booted && Date.now() < deadline) {
    const r = await run("adb", ["-s", serial, "shell", "getprop", "sys.boot_completed"], {
      timeout: 15_000,
    });
    if (r.code === 0 && r.stdout.trim() === "1") booted = true;
    else await sleep(WIPE_POLL_MS);
  }
  if (!booted) {
    // Best effort: ask this exact serial to stop, then terminate only the
    // child this operation spawned.
    await run("adb", ["-s", serial, "emu", "kill"], { timeout: 30_000 }).catch(() => undefined);
    const instance = await child.stop();
    return fail(
      `status=timeout\navd=${a.avdName}\nserial=${serial}\nphase=boot\nwipe=indeterminate\ninstance=${instance}\n` +
        `reason=sys.boot_completed was not observed before the deadline; reset state is unknown`,
    );
  }

  const kill = await run("adb", ["-s", serial, "emu", "kill"], { timeout: 30_000 });
  const exited = await child.waitForExit(30_000);
  if (kill.code !== 0 || !exited) {
    const instance = await child.stop();
    return fail(
      `status=shutdown-failed\navd=${a.avdName}\nserial=${serial}\nwipe=complete\nshutdown=failed\ninstance=${instance}\n` +
        `reason=${kill.code !== 0 ? `emu kill exited ${kill.code}: ${kill.stderr.trim()}` : "emulator process did not exit"} ` +
        `The AVD was not confirmed stopped.`,
    );
  }

  return {
    content: [
      {
        type: "text" as const,
        text:
          `status=ok\navd=${a.avdName}\nserial=${serial}\nwipe=complete\nboot=sys.boot_completed=1\n` +
          `instance=stopped\nUser data was reset; AVD configuration and snapshots were preserved.`,
      },
    ],
    isError: false,
  };
}
export async function handleEmulatorSnapshot(a: z.infer<typeof ToolSchemas.emulatorSnapshot>) {
  const base = adbArgs(a.deviceId);
  if (a.action === "list") {
    const r = await run("adb", [...base, "emu", "avd", "snapshot", "list"], { timeout: 30_000 });
    return {
      content: [{ type: "text" as const, text: r.stdout + r.stderr }],
      isError: r.code !== 0,
    };
  }
  const name = a.name ?? "default";
  const cmd =
    a.action === "save"
      ? ["emu", "avd", "snapshot", "save", name]
      : ["emu", "avd", "snapshot", "load", name];
  const r = await run("adb", [...base, ...cmd], { timeout: 60_000 });
  return { content: [{ type: "text" as const, text: r.stdout + r.stderr }], isError: r.code !== 0 };
}
// Static analysis
async function unzipList(apkPath: string): Promise<string> {
  const r = await run("unzip", ["-l", apkPath], { timeout: 120_000 });
  return r.stdout + r.stderr;
}
export async function handleApkInfo(a: z.infer<typeof ToolSchemas.apkInfo>) {
  if (!notOptionLike(a.apkPath))
    return {
      content: [{ type: "text" as const, text: "Invalid apk path: must not start with '-'." }],
      isError: true,
    };
  const r = await run("aapt2", ["dump", "badging", a.apkPath], { timeout: 120_000 });
  if (r.code !== 0) {
    // fallback to unzip listing
    const u = await unzipList(a.apkPath);
    return {
      content: [
        {
          type: "text" as const,
          text: `aapt2 unavailable/failed; zip listing:\n${u.slice(0, 12000)}`,
        },
      ],
      isError: true,
    };
  }
  return { content: [{ type: "text" as const, text: r.stdout.slice(0, 12000) }], isError: false };
}
export async function handleApkDecompile(a: z.infer<typeof ToolSchemas.apkDecompile>) {
  // Issue 69: refuse to point the decompiler at an existing directory unless
  // the caller explicitly opts into replacement; default destinations are
  // unique (mkdtemp), not bare-timestamp names.
  if (!notOptionLike(a.apkPath))
    return {
      content: [{ type: "text" as const, text: "Invalid apk path: must not start with '-'." }],
      isError: true,
    };
  try {
    const info = await stat(a.apkPath);
    if (!info.isFile()) throw new Error("not a file");
  } catch {
    return {
      content: [{ type: "text" as const, text: `Input APK not found or unreadable: ${a.apkPath}` }],
      isError: true,
    };
  }
  const { existsSync } = await import("node:fs");
  let out = a.outputDir;
  if (out) {
    if (!notOptionLike(out))
      return {
        content: [{ type: "text" as const, text: "Invalid output dir: must not start with '-'." }],
        isError: true,
      };
    if (existsSync(out) && !a.overwrite) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Refusing to overwrite existing directory ${out}. Pass overwrite:true to replace it.`,
          },
        ],
        isError: true,
      };
    }
  } else {
    out = await tmpDir("android-mcp-decompiled-");
  }
  const tool = a.tool === "apktool" ? "apktool" : "jadx";
  // apktool -f (force overwrite) only with the explicit opt-in.
  const args =
    tool === "apktool"
      ? ["d", a.apkPath, "-o", out, ...(a.overwrite ? ["-f"] : [])]
      : ["-d", out, a.apkPath];
  const r = await run(tool, args, { timeout: 600_000 });
  return {
    content: [
      {
        type: "text" as const,
        text: `tool=${tool} out=${out}\nexit=${r.code}\n${(r.stdout + "\n" + r.stderr).slice(-8000)}`,
      },
    ],
    isError: r.code !== 0,
  };
}
export async function handleManifestInspect(a: z.infer<typeof ToolSchemas.manifestInspect>) {
  const r = await run("aapt2", ["dump", "xmltree", a.apkPath, "AndroidManifest.xml"], {
    timeout: 120_000,
  });
  if (r.code !== 0)
    return {
      content: [{ type: "text" as const, text: `aapt2 failed: ${r.stderr}` }],
      isError: true,
    };
  return { content: [{ type: "text" as const, text: r.stdout.slice(0, 20000) }], isError: false };
}
export async function handlePrivacyScan(a: z.infer<typeof ToolSchemas.privacyScan>) {
  try {
    const result = await scanPrivacyProject(a.projectPath, {
      declarationsPath: a.declarationsPath,
    });
    let text = renderPrivacyReport(result);
    if (a.reportPath) {
      await mkdir(dirname(a.reportPath), { recursive: true });
      await writeFile(a.reportPath, text.endsWith("\n") ? text : `${text}\n`, "utf8");
      text += `\nReport written to ${a.reportPath}`;
    }
    const blockers = result.findings.filter((finding) => finding.severity === "blocker").length;
    return {
      content: [{ type: "text" as const, text }],
      isError: Boolean(a.strict && blockers > 0),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      content: [{ type: "text" as const, text: `privacy_scan failed: ${message}` }],
      isError: true,
    };
  }
}
export async function handleSecretScan(a: z.infer<typeof ToolSchemas.secretScan>) {
  try {
    const result = await scanProjectSecrets({
      projectPath: a.projectPath,
      severityThreshold: a.severityThreshold,
    });
    const lines: string[] = [
      "# Secret scan",
      "",
      `Scanned ${result.scannedFiles} file(s) under ${result.projectPath}.`,
      `Findings: ${result.findings.length} (values redacted).`,
      "",
    ];
    for (const f of result.findings) {
      lines.push(
        `## [${f.severity}/${f.confidence}] ${f.rule} — ${f.file}:${f.line}:${f.column}`,
        "",
        `Evidence: ${f.snippet}`,
        `Remediation: ${f.remediation}`,
        "",
      );
    }
    if (result.excludedPaths.length > 0) {
      lines.push(
        `Excluded ${result.excludedPaths.length} path(s) (binaries/keystores/build dirs):`,
        ...result.excludedPaths.slice(0, 50).map((p) => `- ${p}`),
        "",
      );
    }
    if (result.allowlist.length > 0) {
      lines.push(
        "Allowlisted:",
        ...result.allowlist.map((e) => `- ${e.rule} in ${e.file}: ${e.rationale}`),
        "",
      );
    }
    lines.push(`Scanned at ${result.scannedAt}.`);
    let text = lines.join("\n");
    if (a.reportPath) {
      await mkdir(dirname(a.reportPath), { recursive: true });
      await writeFile(a.reportPath, text.endsWith("\n") ? text : `${text}\n`, "utf8");
      text += `\nReport written to ${a.reportPath}`;
    }
    return { content: [{ type: "text" as const, text }], isError: false };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      content: [{ type: "text" as const, text: `secret_scan failed: ${message}` }],
      isError: true,
    };
  }
}
export async function handleSecurityAudit(a: z.infer<typeof ToolSchemas.securityAudit>) {
  try {
    const result = await auditProjectManifest({ projectPath: a.projectPath });
    const lines: string[] = [
      "# AndroidManifest security audit",
      "",
      `Scanned ${result.manifestPath}.`,
      `Findings: ${result.findings.length}; passed checks: ${result.passed.length}; ` +
        `accepted (baseline): ${result.accepted.length}; not assessed: ${result.notAssessed.length}.`,
      "",
    ];
    for (const f of result.findings) {
      lines.push(
        `## [${f.severity}/${f.classification}] ${f.check}`,
        "",
        `Evidence: ${f.evidence}`,
        `Why: ${f.rationale}`,
        `Remediation: ${f.remediation}`,
        "",
      );
    }
    if (result.passed.length > 0) lines.push(`Passed: ${result.passed.join(", ")}`, "");
    if (result.notAssessed.length > 0) {
      lines.push(`Not assessed (needs source/APK analysis): ${result.notAssessed.join(", ")}`, "");
    }
    if (result.accepted.length > 0) {
      lines.push(
        "Accepted by baseline:",
        ...result.accepted.map((e) => `- ${e.check} in ${e.file}: ${e.acceptedRationale}`),
        "",
      );
    }
    lines.push(`Scanned at ${result.scannedAt}.`);
    let text = lines.join("\n");
    if (a.reportPath) {
      await mkdir(dirname(a.reportPath), { recursive: true });
      await writeFile(a.reportPath, text.endsWith("\n") ? text : `${text}\n`, "utf8");
      text += `\nReport written to ${a.reportPath}`;
    }
    return { content: [{ type: "text" as const, text }], isError: false };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      content: [{ type: "text" as const, text: `security_audit failed: ${message}` }],
      isError: true,
    };
  }
}
export async function handlePolicyPreflight(a: z.infer<typeof ToolSchemas.policyPreflight>) {
  try {
    const result = await runPolicyPreflight({ projectPath: a.projectPath });
    let text = renderPolicyPreflight(result);
    if (a.reportPath) {
      await mkdir(dirname(a.reportPath), { recursive: true });
      await writeFile(a.reportPath, text.endsWith("\n") ? text : `${text}\n`, "utf8");
      text += `\nReport written to ${a.reportPath}`;
    }
    return {
      content: [{ type: "text" as const, text }],
      isError: Boolean(a.strict && result.summary.failed > 0),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      content: [{ type: "text" as const, text: `policy_preflight failed: ${message}` }],
      isError: true,
    };
  }
}
export async function handleNativeLibs(a: z.infer<typeof ToolSchemas.nativeLibs>) {
  const listing = await unzipList(a.apkPath);
  const libs = listing.split("\n").filter((l) => /\.so\b/.test(l));
  return {
    content: [
      {
        type: "text" as const,
        text: `native libs (${libs.length}):\n${libs.join("\n").slice(0, 12000)}`,
      },
    ],
  };
}
export async function handleDexStrings(a: z.infer<typeof ToolSchemas.dexStrings>) {
  const r = await run("strings", [a.apkPath], { timeout: 120_000 });
  let lines = (r.stdout || "").split("\n");
  if (a.pattern) {
    try {
      const re = new RegExp(a.pattern);
      lines = lines.filter((l) => re.test(l));
    } catch {
      return { content: [{ type: "text" as const, text: "Invalid pattern" }], isError: true };
    }
  }
  return {
    content: [{ type: "text" as const, text: lines.slice(0, 500).join("\n") }],
    isError: r.code !== 0,
  };
}
// Testing
export async function handleInstrumentedTest(a: z.infer<typeof ToolSchemas.instrumentedTest>) {
  const args = [
    `${a.module}:connectedAndroidTest`,
    ...(a.testFilter ? [`-Pandroid.testInstrumentationRunnerArguments.class=${a.testFilter}`] : []),
    ...(a.offline ? ["--offline"] : []),
    ...(a.args ?? []),
  ];
  const r = await runGradle(args, { cwd: a.projectPath, timeout: 900_000 });
  return {
    content: [
      {
        type: "text" as const,
        text: `exit=${r.code}\n${(r.stdout + "\n" + r.stderr).slice(-12000)}`,
      },
    ],
    isError: r.code !== 0,
  };
}
export async function handleTestCoverage(a: z.infer<typeof ToolSchemas.testCoverage>) {
  const r = await runGradle([`${a.module}:testDebugUnitTestCoverage`], {
    cwd: a.projectPath,
    timeout: 600_000,
  });
  return {
    content: [
      {
        type: "text" as const,
        text: `exit=${r.code}\n${(r.stdout + "\n" + r.stderr).slice(-12000)}`,
      },
    ],
    isError: r.code !== 0,
  };
}
export async function handleMacrobenchmark(a: z.infer<typeof ToolSchemas.macrobenchmark>) {
  const args = [`${a.module}:connectedAndroidTest`, ...(a.args ?? [])];
  const r = await runGradle(args, { cwd: a.projectPath, timeout: 900_000 });
  return {
    content: [
      {
        type: "text" as const,
        text: `exit=${r.code}\n${(r.stdout + "\n" + r.stderr).slice(-12000)}`,
      },
    ],
    isError: r.code !== 0,
  };
}
// Profiling
export async function handlePerfettoTrace(a: z.infer<typeof ToolSchemas.perfettoTrace>) {
  const dur = Math.max(1, a.durationSec ?? 10);
  const out = a.outputPath ?? join(await tmpDir("android-mcp-perfetto-"), "trace.perfetto-trace");
  const base = adbArgs(a.deviceId);
  const r = await run(
    "adb",
    [
      ...base,
      "shell",
      "perfetto",
      "-o",
      "/data/misc/perfetto-traces/trace.perfetto-trace",
      "-t",
      `${dur}s`,
      "sched freq idle am wm gfx view binder_driver hal dalvik camera input res memory",
    ],
    { timeout: (dur + 10) * 1000 },
  );
  if (r.code !== 0)
    return {
      content: [{ type: "text" as const, text: `perfetto failed: ${r.stderr}` }],
      isError: true,
    };
  const r2 = await run(
    "adb",
    [...base, "pull", "/data/misc/perfetto-traces/trace.perfetto-trace", out],
    { timeout: 120_000 },
  );
  return {
    content: [{ type: "text" as const, text: `saved ${out}\n${r2.stdout + r2.stderr}` }],
    isError: r2.code !== 0,
  };
}
export async function handleMemoryProfile(a: z.infer<typeof ToolSchemas.memoryProfile>) {
  if (!validatePackageName(a.packageName))
    return { content: [{ type: "text" as const, text: "Invalid package name." }], isError: true };
  const r = await run(
    "adb",
    [...adbArgs(a.deviceId), "shell", "dumpsys", "meminfo", a.packageName],
    {
      timeout: 60_000,
    },
  );
  return {
    content: [{ type: "text" as const, text: (r.stdout + "\n" + r.stderr).slice(0, 12000) }],
    isError: r.code !== 0,
  };
}
function startupComponent(packageName: string, activity?: string): string | null {
  const value = activity?.trim();
  if (!value || value.startsWith("-") || /[^A-Za-z0-9_.$/]/.test(value)) return null;
  if (value.includes("/")) {
    const [pkg, cls] = value.split("/");
    return pkg === packageName && cls ? value : null;
  }
  return `${packageName}/${value}`;
}
export async function resolveLauncherComponent(
  base: string[],
  packageName: string,
): Promise<{ component: string | null; error: string | null }> {
  const r = await run(
    "adb",
    [
      ...base,
      "shell",
      "cmd",
      "package",
      "resolve-activity",
      "--brief",
      "-c",
      "android.intent.category.LAUNCHER",
      packageName,
    ],
    { timeout: 30_000 },
  );
  if (r.code !== 0) {
    return {
      component: null,
      error: `resolve-activity failed (exit ${r.code}): ${r.stderr.trim()}`,
    };
  }
  const component =
    r.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => /^[A-Za-z0-9_.]+\/[A-Za-z0-9_.$]+$/.test(line))
      .pop() ?? null;
  if (!component) {
    return {
      component: null,
      error: `could not resolve launcher activity for ${packageName}: ${r.stdout.trim().slice(0, 300) || "no output"}`,
    };
  }
  return { component, error: null };
}
export async function handleStartupTime(a: z.infer<typeof ToolSchemas.startupTime>) {
  if (!validatePackageName(a.packageName))
    return { content: [{ type: "text" as const, text: "Invalid package name." }], isError: true };

  let component: string;
  if (a.activity !== undefined) {
    const built = startupComponent(a.packageName, a.activity);
    if (!built)
      return {
        content: [{ type: "text" as const, text: `Invalid activity component: ${a.activity}` }],
        isError: true,
      };
    component = built;
  } else {
    const resolved = await resolveLauncherComponent(adbArgs(a.deviceId), a.packageName);
    if (!resolved.component)
      return {
        content: [{ type: "text" as const, text: resolved.error ?? "launcher resolution failed" }],
        isError: true,
      };
    component = resolved.component;
  }

  const iters = Math.max(1, Math.min(a.iterations ?? 5, 50));
  const lines: string[] = [
    `package=${a.packageName}`,
    `activity=${component}`,
    `iterations=${iters}`,
  ];
  let failures = 0;
  let measured = 0;
  for (let i = 0; i < iters; i++) {
    const start = await run(
      "adb",
      [...adbArgs(a.deviceId), "shell", "am", "start-activity", "-W", "-n", component],
      { timeout: 60_000 },
    );
    const timeMs = /TotalTime:\s*(\d+)/.exec(start.stdout)?.[1];
    const stop = await run(
      "adb",
      [...adbArgs(a.deviceId), "shell", "am", "force-stop", a.packageName],
      {
        timeout: 30_000,
      },
    );
    let result: string;
    if (start.code !== 0) {
      result = "failed";
      failures++;
    } else if (!timeMs) {
      result = "metric-unavailable";
      failures++;
    } else if (stop.code !== 0) {
      result = "measured-with-cleanup-failure";
      failures++;
      measured++;
    } else {
      result = "measured";
      measured++;
    }
    lines.push(
      `iteration=${i + 1} component=${component} launch_exit=${start.code} ` +
        `time_ms=${timeMs ?? "unavailable"} cleanup=${stop.code === 0 ? "ok" : "force-stop-failed"} ` +
        `result=${result}`,
    );
    if (start.code !== 0 || !timeMs) {
      const diagnostic = (start.stderr || start.stdout).trim().split("\n").slice(0, 5).join(" | ");
      if (diagnostic) lines.push(`  diagnostic: ${diagnostic}`);
    }
    if (stop.code !== 0) {
      lines.push(`  cleanup diagnostic: ${stop.stderr.trim().slice(0, 300) || "no output"}`);
    }
  }
  const summary = failures === 0 ? "ok" : measured > 0 ? "partial" : "failed";
  lines.push(`summary=${summary}`);
  return {
    content: [{ type: "text" as const, text: lines.join("\n") }],
    isError: failures > 0,
    _meta: { outcome: failures === 0 ? "success" : measured > 0 ? "partial" : "failed" },
  };
}
// Multi-device
export async function handleAdbParallel(a: z.infer<typeof ToolSchemas.adbParallel>) {
  const devices =
    a.deviceIds && a.deviceIds.length
      ? a.deviceIds
      : await (async () => {
          const r = await run("adb", ["devices"]);
          return r.stdout
            .split("\n")
            .slice(1)
            .map((l) => l.split(/\s+/)[0])
            .filter(Boolean);
        })();
  const results = await Promise.all(
    devices.map(async (d) => {
      const r = await run("adb", ["-s", d, "shell", a.command], { timeout: 60_000 });
      return {
        code: r.code,
        text: `=== ${d} (exit ${r.code}) ===\n${(r.stdout + r.stderr).slice(0, 4000)}`,
      };
    }),
  );
  const failures = results.filter((result) => result.code !== 0).length;
  const successes = results.length - failures;
  if (results.length === 0) {
    return {
      content: [{ type: "text" as const, text: "No devices found." }],
      isError: true,
      _meta: { outcome: "unavailable" },
    };
  }
  return {
    content: [{ type: "text" as const, text: results.map((result) => result.text).join("\n\n") }],
    isError: failures > 0,
    _meta: { outcome: failures === 0 ? "success" : successes > 0 ? "partial" : "failed" },
  };
}
// APK serving: by default python http.server binds to loopback only.
// Issues 65/66: discovery is pure Node fs traversal (no shell), the server
// binds to loopback unless the caller explicitly opts into LAN exposure, the
// default served dir is a fresh private mkdtemp, and repeated starts kill the
// previous listener instead of orphaning it. Issue 91: the server root is not
// the caller's directory but a private staging dir holding copies of regular
// .apk files only. State path (serveStatePath() from util.js) is
// env-overridable for tests via ANDROID_MCP_SERVE_STATE.
async function findApks(root: string, maxFiles = 500, maxDepth = 4): Promise<string[]> {
  const fs = await import("node:fs");
  const rootReal = fs.realpathSync(root);
  const found: string[] = [];
  const stack: Array<[string, number]> = [[rootReal, 0]];
  let scanned = 0;
  while (stack.length && scanned < maxFiles) {
    const [dir, depth] = stack.pop()!;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (scanned >= maxFiles) break;
      scanned++;
      const full = join(dir, e.name);
      // Dirent.isFile() is false for symlinks, so a link cannot pull an APK in
      // from outside the requested tree; realpath is a second containment check.
      if (e.isFile() && e.name.toLowerCase().endsWith(".apk")) {
        try {
          const real = fs.realpathSync(full);
          if (real === rootReal || real.startsWith(`${rootReal}${sep}`)) found.push(real);
        } catch {
          /* unreadable file: skip */
        }
      } else if (e.isDirectory() && depth < maxDepth) {
        stack.push([full, depth + 1]);
      }
    }
  }
  return found;
}

function apkStagingName(source: string, index: number, used: Set<string>): string {
  let name = basename(source).replace(/[^A-Za-z0-9._-]/g, "_");
  if (!name.toLowerCase().endsWith(".apk") || name.length <= 4 || name.startsWith(".")) {
    name = `artifact-${index + 1}.apk`;
  }
  let candidate = name;
  let n = 2;
  while (used.has(candidate.toLowerCase())) {
    candidate = name.replace(/\.apk$/i, `-${n++}.apk`);
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

async function stageApkArtifacts(
  sourceDir: string,
): Promise<{ staging: string; staged: Array<{ name: string; source: string }> }> {
  const fs = await import("node:fs");
  const apks = await findApks(sourceDir);
  if (apks.length === 0) return { staging: "", staged: [] };
  const staging = await tmpDir("android-mcp-apk-serve-");
  const used = new Set<string>();
  const staged: Array<{ name: string; source: string }> = [];
  try {
    for (const [i, source] of apks.entries()) {
      const name = apkStagingName(source, i, used);
      fs.copyFileSync(source, join(staging, name), fs.constants.COPYFILE_EXCL);
      staged.push({ name, source });
    }
  } catch (error) {
    await cleanup(staging);
    throw error;
  }
  return { staging, staged };
}

// Only remove a directory this module created: direct child of the temp root,
// with the managed prefix. A stale or tampered state file cannot aim cleanup
// at an arbitrary path.
function isManagedStaging(dir?: string): boolean {
  if (!dir) return false;
  const resolved = resolve(dir);
  return (
    dirname(resolved) === resolve(tmpdir()) &&
    basename(resolved).startsWith("android-mcp-apk-serve-")
  );
}

async function cleanupServeStaging(state: ServeState): Promise<void> {
  if (isManagedStaging(state.dir)) await cleanup(state.dir!);
}

interface ServeState {
  pid?: number;
  port?: number;
  dir?: string;
  sourceDir?: string;
  staged?: string[];
  bind?: string;
  startedAt?: string;
}

function readServeState(): ServeState | null {
  try {
    const parsed = JSON.parse(readFileSync(serveStatePath(), "utf8"));
    return parsed && typeof parsed === "object" ? (parsed as ServeState) : null;
  } catch {
    return null;
  }
}

function removeServeState(): void {
  try {
    unlinkSync(serveStatePath());
  } catch {
    /* already gone */
  }
}

// Issue 81: a stale state file may point at a PID that now belongs to an
// unrelated process. Verify the command line still matches the recorded
// server (port, bind and directory) before signalling anything.
async function serveProcessCommand(pid: number): Promise<string | null> {
  if (process.platform === "win32") {
    const r = await run(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
      ],
      { timeout: 15_000 },
    );
    return r.code === 0 ? r.stdout.trim() || null : null;
  }
  const r = await run("ps", ["-ww", "-p", String(pid), "-o", "command="], { timeout: 15_000 });
  return r.code === 0 ? r.stdout.trim() || null : null;
}

function serveCommandMatches(state: ServeState, command: string): boolean {
  if (!/http\.server/.test(command)) return false;
  const normalized = command.replaceAll("\\", "/");
  const dir = String(state.dir ?? "").replaceAll("\\", "/");
  return (
    Boolean(dir) &&
    command.includes(String(state.port ?? "")) &&
    command.includes(String(state.bind ?? "")) &&
    normalized.includes(dir)
  );
}

async function servePidRunning(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidExit(pid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!(await servePidRunning(pid))) return true;
    await sleep(100);
  }
  return !(await servePidRunning(pid));
}

async function terminateServeState(
  state: ServeState,
): Promise<{ ok: boolean; detail: string; unowned?: boolean }> {
  const pid = state.pid;
  if (!pid || !Number.isInteger(pid) || pid <= 0) return { ok: true, detail: "no-valid-pid" };
  if (!(await servePidRunning(pid))) return { ok: true, detail: "already-exited" };
  const command = await serveProcessCommand(pid);
  if (!command || !serveCommandMatches(state, command)) {
    return { ok: false, detail: "identity-unverified", unowned: true };
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return { ok: true, detail: "already-exited" };
  }
  if (await waitForPidExit(pid, 5_000)) return { ok: true, detail: "stopped" };
  return { ok: false, detail: "stop-timeout" };
}

async function httpProbe(host: string, port: number, timeoutMs = 1_000): Promise<boolean> {
  const http = await import("node:http");
  return await new Promise<boolean>((resolve) => {
    const req = http.get({ host, port, path: "/", timeout: timeoutMs }, (res) => {
      res.resume();
      resolve(true);
    });
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
    req.on("error", () => resolve(false));
  });
}

export async function handleApkServe(a: z.infer<typeof ToolSchemas.apkServe>) {
  if (a.action === "stop") {
    const state = readServeState();
    if (!state) {
      return {
        content: [{ type: "text" as const, text: "status=stopped\nserver=not-running" }],
        isError: false,
      };
    }
    const result = await terminateServeState(state);
    if (result.ok) await cleanupServeStaging(state);
    removeServeState();
    if (!result.ok) {
      const reason = result.unowned
        ? `identity-unverified: state pid ${state.pid} does not match a running apk server; refused to signal it`
        : `stop-timeout: state pid ${state.pid} did not exit after SIGTERM`;
      return {
        content: [{ type: "text" as const, text: `status=not-stopped\nreason=${reason}` }],
        isError: true,
      };
    }
    return {
      content: [
        {
          type: "text" as const,
          text: `status=stopped\nserver=${result.detail}\nport=${state.port ?? "unknown"}\ndir=${state.sourceDir ?? state.dir ?? "unknown"}`,
        },
      ],
      isError: false,
    };
  }
  const port = a.port ?? 8000;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return {
      content: [{ type: "text" as const, text: `Invalid port: ${port} (expected 1-65535)` }],
      isError: true,
    };
  }
  // Issue 66: default to a fresh private temp dir, never /tmp wholesale.
  const createdDir = a.dir === undefined;
  const dir = a.dir ?? (await tmpDir("android-mcp-serve-"));
  const { existsSync } = await import("node:fs");
  if (!existsSync(dir)) {
    if (createdDir) await cleanup(dir);
    return {
      content: [{ type: "text" as const, text: `Directory does not exist: ${dir}` }],
      isError: true,
    };
  }
  // Issue 66: loopback-only unless the caller explicitly opts into LAN exposure.
  const bind = a.expose ? "0.0.0.0" : "127.0.0.1";
  const probeHost = bind === "0.0.0.0" ? "127.0.0.1" : bind;
  let stagingDir: string | undefined;
  const failStart = async (status: string, reason: string) => {
    if (stagingDir) {
      await cleanup(stagingDir);
      stagingDir = undefined;
    }
    if (createdDir) await cleanup(dir);
    return {
      content: [
        {
          type: "text" as const,
          text: `status=${status}\nsource=${dir}\nport=${port}\nreason=${reason}`,
        },
      ],
      isError: true,
    };
  };

  // Issue 66: stop any previous listener before starting a new one — a second
  // start must never orphan the first server. Issue 81: only signal it when
  // the recorded identity still matches; never trust a bare stale PID.
  const previous = readServeState();
  if (previous) {
    const result = await terminateServeState(previous);
    if (!result.ok && !result.unowned)
      return failStart(
        "previous-server-not-stopped",
        `${result.detail}: state pid ${previous.pid} did not exit; refusing to start another server`,
      );
    if (result.ok) await cleanupServeStaging(previous);
    removeServeState();
  }

  // Issue 91: never serve the caller's tree. Stage copies of regular APKs into
  // a private dir; siblings, nested reports and symlinks cannot be reached.
  let staged: Array<{ name: string; source: string }> = [];
  let servingDir: string;
  try {
    const result = await stageApkArtifacts(dir);
    if (!result.staging) return failStart("no-apk", `no regular .apk files under ${dir}`);
    stagingDir = result.staging;
    servingDir = result.staging;
    staged = result.staged;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return failStart("stage-failed", message);
  }

  const child = spawnManaged(
    "python3",
    ["-m", "http.server", String(port), "--directory", servingDir, "--bind", bind],
    { detached: true, stdio: "ignore" },
  );
  let spawnError: Error | null = null;
  void child.waitForSpawn().catch((error) => {
    spawnError = error;
  });

  const readyTimeoutMs = Math.max(1, a.readyTimeoutSec ?? 10) * 1000;
  const deadline = Date.now() + readyTimeoutMs;
  let ready = false;
  while (Date.now() < deadline) {
    if (spawnError) break;
    if (!child.isRunning()) break;
    if (await httpProbe(probeHost, port)) {
      ready = true;
      break;
    }
    await sleep(100);
  }
  if (!ready) {
    const exitedEarly = !child.isRunning();
    await child.stop();
    if (spawnError)
      return failStart(
        "exited",
        `could not start python3: ${(spawnError as NodeJS.ErrnoException).message}`,
      );
    if (exitedEarly)
      return failStart(
        "exited",
        `python3 exited before the server became ready (exit ${child.exitCode ?? "signal"})`,
      );
    return failStart(
      "timeout",
      `no HTTP response from http://${probeHost}:${port}/ within ${readyTimeoutMs}ms; child terminated`,
    );
  }
  // Readiness and liveness are separate facts: do not persist state for a
  // process that answered once and then died.
  if (!child.isRunning()) {
    await child.stop();
    return failStart("exited", "python3 exited immediately after readiness");
  }

  const fs = await import("node:fs");
  try {
    fs.mkdirSync(dirname(serveStatePath()), { recursive: true });
    fs.writeFileSync(
      serveStatePath(),
      JSON.stringify({
        pid: child.pid,
        port,
        dir: servingDir,
        sourceDir: dir,
        staged: staged.map((s) => s.name),
        bind,
        startedAt: new Date().toISOString(),
      }),
      { mode: 0o600 },
    );
    try {
      fs.chmodSync(serveStatePath(), 0o600);
    } catch {
      /* best effort */
    }
  } catch (error) {
    await child.stop();
    const message = error instanceof Error ? error.message : String(error);
    return failStart("state-write-failed", message);
  }

  // Issue 65: no execSync/find — pure fs traversal for a reportable apk path.
  // Issue 91: report only what was staged, not the caller's directory contents.
  return {
    content: [
      {
        type: "text" as const,
        text:
          `status=ready\npid=${child.pid}\nserving ${staged.length} apk(s) from ${dir} on http://${bind}:${port}/` +
          `${a.expose ? " (all interfaces — explicit expose opt-in)" : " (localhost only)"}\n` +
          `apk: ${staged.map((s) => s.name).join(", ")}\n` +
          `stop with apk_serve action=stop`,
      },
    ],
    isError: false,
  };
}
