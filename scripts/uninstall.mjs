#!/usr/bin/env node
// ISSUE-154: remove only resources the install manifest says Open-Droid owns.
// Dry-run by default. Missing/corrupt ownership is conservative, not destructive.
import { lstatSync, realpathSync, rmSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ADAPTERS, SUPPORTED_CLIENTS, inspectClient, unregisterClient } from "./clients.mjs";
import { ownedPaths, readManifest } from "./installer/manifest.mjs";
import { writeToolchainEnv } from "./installer/toolchain-env.mjs";

const REPO = resolve(fileURLToPath(new URL("..", import.meta.url)));
// Repo-root build outputs the installer owns; nothing else outside .toolchain.
const REPO_RUNTIME = new Set(["dist", "node_modules"]);

/** Canonical managed root, or null when it cannot be safely inspected. */
function canonicalManagedRoot(root) {
  try {
    if (lstatSync(root).isSymbolicLink()) return null;
    return realpathSync(root);
  } catch {
    return null;
  }
}

/**
 * Reason why a lexically owned path must not be removed, or null when safe.
 * Every component from the root to the target is inspected: a symlinked
 * directory would let recursive removal escape into an external location.
 */
export function unsafeReason(path, root, canonicalRoot) {
  const rel = relative(root, resolve(path));
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return "outside managed root";
  let current = canonicalRoot;
  for (const part of rel.split(sep).filter(Boolean)) {
    current = join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) return "symlink in managed path; not followed";
    } catch {
      return "missing or unreadable path; not followed";
    }
  }
  try {
    const real = realpathSync(path);
    const realRel = relative(canonicalRoot, real);
    if (realRel.startsWith("..") || isAbsolute(realRel)) return "real path outside managed root";
  } catch {
    return "missing or symlink; not followed";
  }
  return null;
}

export function planUninstall({
  root = join(REPO, ".toolchain"),
  home = process.env.HOME ?? process.env.USERPROFILE ?? "/tmp",
  project = REPO,
  keep = [],
} = {}) {
  const installRoot = resolve(root);
  const repoRoot = resolve(installRoot, "..");
  const canonicalRoot = canonicalManagedRoot(installRoot);
  const canonicalRepo = canonicalManagedRoot(repoRoot);
  const manifest = readManifest(installRoot);
  const report = {
    conservative: !manifest,
    installRoot,
    deleted: [],
    retained: [],
    skipped: [],
    failed: [],
    registrations: [],
  };
  if (!manifest) {
    report.skipped.push({ path: installRoot, reason: "missing or corrupt ownership manifest" });
    return report;
  }
  for (const owned of ownedPaths(manifest, repoRoot)) {
    const scope = removalScope(owned.absolute, installRoot, repoRoot, canonicalRoot, canonicalRepo);
    if (!scope) {
      report.skipped.push({ path: owned.absolute, reason: "outside managed root" });
      continue;
    }
    const category = pathCategory(owned.absolute);
    if (keep.includes(category)) {
      report.retained.push({ path: owned.absolute, reason: `kept: ${category}` });
      continue;
    }
    const reason = scope.canonical
      ? unsafeReason(owned.absolute, scope.root, scope.canonical)
      : "managed root is missing or a symlink";
    if (reason) {
      report.skipped.push({ path: owned.absolute, reason });
      continue;
    }
    report.deleted.push({ path: owned.absolute, category });
  }
  for (const client of SUPPORTED_CLIENTS) {
    const status = inspectClient(client, { home, project });
    if (!status.supported || !status.registered) continue;
    report.registrations.push({ client, scope: status.scope, path: status.path });
  }
  return report;
}

function removalScope(path, installRoot, repoRoot, canonicalRoot, canonicalRepo) {
  const rel = relative(installRoot, path);
  if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
    return { root: installRoot, canonical: canonicalRoot };
  }
  const runtime = relative(repoRoot, path).split(sep).join("/");
  if (REPO_RUNTIME.has(runtime)) {
    return { root: repoRoot, canonical: canonicalRepo };
  }
  return null;
}

function pathCategory(path) {
  if (path.includes(`${sep}gradle-home`) || path.includes(`${sep}cache`)) return "cache";
  if (path.endsWith("install-manifest.json") || path.includes(`${sep}generations${sep}`)) return "config";
  return "toolchain";
}

export function executeUninstall(options = {}) {
  const report = planUninstall(options);
  if (options.dryRun !== false) return { ...report, dryRun: true };
  if (!options.yes) throw new Error("uninstall requires --yes (dry run is the default)");
  if (report.conservative) return report;
  // ISSUE-184: re-check immediately before each deletion: a path can be
  // replaced by a symlink after the plan was produced.
  const root = resolve(options.root ?? join(REPO, ".toolchain"));
  const repoRoot = resolve(root, "..");
  const canonicalRoot = canonicalManagedRoot(root);
  const canonicalRepo = canonicalManagedRoot(repoRoot);
  for (const entry of report.deleted) {
    const scope = removalScope(entry.path, root, repoRoot, canonicalRoot, canonicalRepo);
    const reason = scope?.canonical
      ? unsafeReason(entry.path, scope.root, scope.canonical)
      : "managed root is missing or a symlink";
    if (reason) {
      report.skipped.push({ path: entry.path, reason: `skip at deletion: ${reason}` });
      continue;
    }
    try {
      rmSync(entry.path, { recursive: true, force: true });
    } catch (error) {
      report.failed.push({ path: entry.path, reason: error.message });
    }
  }
  const manifest = readManifest(root);
  if (manifest) writeToolchainEnv({ repoRoot, installRoot: root, manifest });
  for (const registration of report.registrations) {
    try {
      const result = unregisterClient(registration.client, {
        home: options.home,
        project: options.project,
        scope: registration.scope,
      });
      registration.removed = result.changed;
    } catch (error) {
      report.failed.push({ path: registration.path, reason: error.message });
    }
  }
  return { ...report, dryRun: false };
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  const argv = process.argv.slice(2);
  const value = (flag) => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const report = executeUninstall({
    root: value("--root"),
    home: value("--home"),
    project: value("--project"),
    keep: (value("--keep") ?? "").split(",").filter(Boolean),
    dryRun: !argv.includes("--yes"),
    yes: argv.includes("--yes"),
  });
  console.log(JSON.stringify(report, null, 2));
}
