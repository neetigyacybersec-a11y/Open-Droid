#!/usr/bin/env node
// ISSUE-148/149: first-party, cross-platform installer. One plan -> one locked
// transaction -> one ownership manifest. Node is the only runtime prerequisite;
// PowerShell and POSIX bootstraps download a pinned Node if needed.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, delimiter, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { extractArchive, extractXz } from "./installer/archive.mjs";
import { resolveJdk } from "./installer/jdk.mjs";
import { collectDoctor, formatDoctor } from "./installer/doctor.mjs";
import { digestFile, newManifest, readManifest, writeManifest } from "./installer/manifest.mjs";
import {
  formatPlan,
  readPins,
  resolvePlan,
} from "./installer/profiles.mjs";
import { toolchainEnvironment, writeToolchainEnv } from "./installer/toolchain-env.mjs";
import {
  activateComponent,
  checkDiskSpace,
  downloadArtifact,
  InstallLock,
  recoverInstallation,
  STAGING,
} from "./installer/transaction.mjs";

const REPO = resolve(fileURLToPath(new URL("..", import.meta.url)));

/** Quote one Windows batch command line the way cmd.exe /d /s /c expects. */
export function batchCommandLine(executable, args) {
  const quote = (value) => {
    if (/["\r\n\0]/.test(value)) {
      throw new Error("batch arguments may not contain quotes or control characters");
    }
    return `"${value.replace(/%/g, "%%")}"`;
  };
  return `"${executable.replace(/%/g, "%%")}"${args.length > 0 ? ` ${args.map(quote).join(" ")}` : ""}`;
}

export function defaultExec(command, args, options = {}) {
  const windowsBatch =
    process.platform === "win32" && /\.(?:bat|cmd)$/i.test(command);
  const executable = windowsBatch ? (process.env.ComSpec ?? "cmd.exe") : command;
  const argv = windowsBatch
    ? ["/d", "/s", "/c", `"${batchCommandLine(command, args)}"`]
    : args;
  const result = spawnSync(executable, argv, {
    cwd: options.cwd ?? REPO,
    encoding: "utf8",
    env: options.env ?? process.env,
    stdio: options.stdio ?? "inherit",
    input: options.input,
    // cmd.exe parses its own command line; Node's quoting would escape the
    // quotes this command line deliberately carries for /s /c.
    windowsVerbatimArguments: windowsBatch,
  });
  if (result.status !== 0) {
    const code = result.error?.code ? `: ${result.error.code}` : "";
    throw new Error(`${command} ${args.join(" ")} failed (exit ${result.status}${code})`);
  }
  return result.stdout || result.stderr || "";
}

function requiredAvailable(plan) {
  const missing = plan.components.filter(
    (component) => component.required && component.status !== "available",
  );
  if (missing.length > 0) {
    throw new Error(`required dependencies unavailable: ${missing.map((c) => c.id).join(", ")}`);
  }
}

function majorOf(text) {
  const match = /(?:^|\D)(\d{2,3})(?:\.|\D|$)/.exec(text ?? "");
  return match ? Number(match[1]) : 0;
}

/** Reuse a compatible host JDK, otherwise install a checksummed Temurin build. */
async function installJdk(component, context) {
  const { root, exec, platform } = context;
  let probe = "";
  try {
    probe = exec(component.probe.split(" ")[0], component.probe.split(" ").slice(1), {
      stdio: "pipe",
    });
  } catch {
    // A missing or broken host JDK is expected on clean hosts; download one.
  }
  if (majorOf(probe) >= Number(component.min)) {
    return { version: probe.trim().split("\n")[0], reused: true, paths: [] };
  }
  const jdk = await resolveJdk({
    major: Number(component.min),
    fetchImpl: context.fetchImpl,
    platform: context.platform,
    arch: context.arch,
  });
  const cache = join(root, ".install-cache", "jdk");
  const archive = join(cache, basename(new URL(jdk.url).pathname));
  if (!(existsSync(archive) && digestFile(archive) === jdk.sha256)) {
    await downloadArtifact({ url: jdk.url, sha256: jdk.sha256, dest: archive, fetchImpl: context.fetchImpl });
  }
  const staged = join(root, STAGING, "jdk");
  extractArchive({ archive, dest: staged, strip: platform === "darwin" ? 3 : 1 });
  activateComponent(root, "java", staged, installRelativePath(component.path));
  return { version: jdk.version, reused: false, sha256: jdk.sha256, url: jdk.url };
}

/** Install the SDK natively (no shell) via the versioned command-line tools. */
async function installSdk(component, context) {
  const { root, exec, fetchImpl, previous, platform } = context;
  const cache = join(root, ".install-cache", "android-sdk");
  const osName = { linux: "linux", darwin: "mac", win32: "win" }[platform];
  if (!osName) throw new Error(`unsupported platform for Android SDK: ${platform}`);
  const url = `https://dl.google.com/android/repository/commandlinetools-${osName}-${component.cmdlineToolsVersion}_latest.zip`;
  const archive = join(cache, basename(url));
  // Google publishes no digest. Pin the first verified download in the
  // manifest; later installs refuse a changed artifact.
  const expected = previous?.components?.["android-sdk"]?.sha256;
  if (existsSync(archive) && expected && digestFile(archive) !== expected) {
    throw new Error("Android command-line tools digest changed; refusing to install");
  }
  if (!existsSync(archive)) {
    const response = await fetchImpl(url);
    if (!response.ok) throw new Error(`SDK download failed (${response.status})`);
    const bytes = Buffer.from(await response.arrayBuffer());
    mkdirSync(cache, { recursive: true });
    writeFileSync(archive, bytes);
  }
  const sha256 = digestFile(archive);
  if (expected && sha256 !== expected) throw new Error("Android command-line tools checksum mismatch");
  const staged = join(root, STAGING, "android-sdk");
  extractArchive({ archive, dest: staged, strip: 0 });
  // Google's archive extracts cmdline-tools/{bin,lib,...}; the SDK expects
  // that layout under cmdline-tools/latest.
  const commandLineTools = join(staged, "cmdline-tools");
  const latestTools = join(commandLineTools, "latest");
  if (existsSync(commandLineTools) && !existsSync(latestTools)) {
    mkdirSync(latestTools, { recursive: true });
    for (const name of readdirSync(commandLineTools)) {
      if (name !== "latest") renameSync(join(commandLineTools, name), join(latestTools, name));
    }
  }
  const tools = join(latestTools, "bin");
  const sdkRoot = join(staged, "sdk");
  const manager = platform === "win32" ? "sdkmanager.bat" : "sdkmanager";
  const env = { ...process.env, ANDROID_HOME: sdkRoot, ANDROID_SDK_ROOT: sdkRoot };
  const jdkBin = join(root, "jdk", "bin");
  if (existsSync(jdkBin)) {
    const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
    env[pathKey] = `${jdkBin}${delimiter}${env[pathKey] ?? ""}`;
  }
  exec(join(tools, manager), ["--licenses", `--sdk_root=${sdkRoot}`], {
    env,
    input: `${"y\n".repeat(40)}`,
    stdio: ["pipe", "inherit", "inherit"],
  });
  exec(join(tools, manager), [
    `--sdk_root=${sdkRoot}`,
    "--install",
    "platform-tools",
    `platforms;${component.platform}`,
    `build-tools;${component.buildTools}`,
  ], { env });
  activateComponent(root, "android-sdk", staged, installRelativePath(component.path));
  return { version: component.cmdlineToolsVersion, reused: false, sha256 };
}

async function installComponent(component, context) {
  const { root, exec, fetchImpl } = context;
  const cache = join(root, ".install-cache", component.id);
  const staged = join(root, STAGING, component.id);
  rmSync(staged, { recursive: true, force: true });
  mkdirSync(staged, { recursive: true });
  if (component.kind === "existing") {
    const version = exec(component.probe.split(" ")[0], component.probe.split(" ").slice(1), {
      stdio: "pipe",
    });
    return { version: version.trim().split("\n")[0], reused: true };
  }
  if (component.kind === "jdk") return installJdk(component, context);
  if (component.kind === "sdk") return installSdk(component, context);
  if (component.kind === "builtin") {
    if (existsSync(join(REPO, "dist", "index.js")) && context.reuseBuilt) {
      return { version: "reused", reused: true };
    }
    exec(context.npm, ["ci"], { cwd: REPO });
    exec(context.npm, ["run", "build"], { cwd: REPO });
    return { version: "built", reused: false };
  }
  if (component.kind === "venv") {
    exec("python3", ["-m", "venv", staged]);
    exec(join(staged, "bin", "python"), ["-m", "pip", "install", "--quiet", ...component.packages]);
    activateComponent(root, component.id, staged, installRelativePath(component.path));
    return { version: component.version, reused: false };
  }
  if (component.kind === "download") {
    const url = component.url;
    const archive = join(cache, basename(new URL(url).pathname));
    let reused = false;
    if (existsSync(archive) && digestFile(archive) === component.sha256) reused = true;
    else await downloadArtifact({ url, sha256: component.sha256, dest: archive, fetchImpl });
    extractArchive({ archive, dest: staged, strip: component.strip ?? 0 });
    const source = component.archive === "copy" ? join(staged, basename(archive)) : staged;
    activateComponent(root, component.id, source, installRelativePath(component.path));
    return { version: component.version, reused, sha256: digestFile(archive) };
  }
  if (component.kind === "download-set") {
    for (const asset of component.assets) {
      const archive = join(cache, basename(new URL(asset.url).pathname));
      if (!(existsSync(archive) && digestFile(archive) === asset.sha256)) {
        await downloadArtifact({ url: asset.url, sha256: asset.sha256, dest: archive, fetchImpl });
      }
      const name = basename(new URL(asset.url).pathname).replace(/\.xz$/, "");
      extractXz({ archive, dest: join(staged, name) });
    }
    activateComponent(root, component.id, staged, installRelativePath(component.path));
    return { version: component.version, reused: false };
  }
  if (component.kind === "external") {
    return { version: component.version, reused: false, setup: component.setup };
  }
  if (component.kind === "managed") {
    if (context.platform === "win32") {
      return { version: null, reused: false, unavailable: "managed setup needs a POSIX shell" };
    }
    exec("bash", [join(REPO, "scripts", "setup.sh")], { cwd: REPO });
    return { version: "managed", reused: false };
  }
  return { version: null, reused: false, unavailable: `unsupported component kind: ${component.kind}` };
}


/** Catalog paths are repo-relative; transactions own state under .toolchain/. */
function installRelativePath(path) {
  return path.startsWith(".toolchain/") ? path.slice(".toolchain/".length) : path;
}

function verificationEnv(repoRoot, installRoot, manifest, platform) {
  const env = { ...process.env };
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const { pathEntries } = toolchainEnvironment({ repoRoot, installRoot, manifest });
  const separator = platform === "win32" ? ";" : ":";
  env[pathKey] = [...pathEntries, env[pathKey] ?? ""].filter(Boolean).join(separator);
  return env;
}

/** Resolve, apply and record one install transaction under <root>/.toolchain. */
export async function runInstall({
  root = REPO,
  profile = "core",
  capabilities = [],
  dryRun = false,
  reuseBuilt = true,
  npm = process.platform === "win32" ? "npm.cmd" : "npm",
  exec = defaultExec,
  fetchImpl = globalThis.fetch,
  pins = readPins(REPO),
  platform = process.platform,
  arch = process.arch,
} = {}) {
  const installRoot = join(root, ".toolchain");
  const plan = resolvePlan({ profile, capabilities, root, pins, platform });
  if (dryRun) return { plan, changed: false, components: {} };
  requiredAvailable(plan);
  const previous = readManifest(installRoot);
  const lock = new InstallLock(installRoot);
  lock.acquire();
  try {
    const recovery = recoverInstallation(installRoot);
    const estimate = plan.components
      .filter((component) => component.kind === "download" || component.kind === "download-set")
      .reduce((sum) => sum + 600 * 1024 * 1024, 512 * 1024 * 1024);
    checkDiskSpace(installRoot, estimate);
    const components = {};
    for (const component of plan.components) {
      if (component.status !== "available") continue;
      components[component.id] = await installComponent(component, {
        root: installRoot,
        exec,
        fetchImpl,
        reuseBuilt: reuseBuilt && previous !== null,
        npm,
        previous,
        platform,
        arch,
      });
    }
    const manifest = newManifest(plan, { previousProfile: previous?.profile ?? null });
    manifest.components = Object.fromEntries(
      Object.entries(manifest.components).map(([id, entry]) => [
        id,
        { ...entry, ...(components[id] ?? {}) },
      ]),
    );
    writeManifest(installRoot, manifest);
    writeToolchainEnv({ repoRoot: root, installRoot, manifest });
    const doctor = collectDoctor({
      root,
      installRoot,
      platform,
      env: verificationEnv(root, installRoot, manifest, platform),
    });
    return { plan, changed: true, components, recovery, manifest, doctor };
  } finally {
    lock.release();
    rmSync(join(installRoot, STAGING), { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const value = (flag) => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  return {
    profile: value("--profile") ?? "core",
    capabilities: (value("--capabilities") ?? "").split(",").filter(Boolean),
    root: value("--root"),
    dryRun: argv.includes("--dry-run") || argv.includes("--plan"),
    yes: argv.includes("--yes") || argv.includes("-y"),
  };
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  const root = args.root ? resolve(args.root) : REPO;
  const result = await runInstall({ ...args, root });
  console.log(formatPlan(result.plan));
  if (result.changed) {
    console.log(`install manifest: ${join(root, ".toolchain", "install-manifest.json")}`);
    console.log(formatDoctor(result.doctor));
    if (!result.doctor.summary.ok) {
      console.error(`install verification failed: missing ${result.doctor.summary.missing.join(", ") || "build"}`);
      process.exitCode = 1;
    }
  } else {
    console.log("dry run only; nothing was installed");
  }
}
