// ISSUE-51: project checkpoints and guarded restore. Git-native local store
// under ~/.android-mcp/checkpoints (configurable via ANDROID_MCP_CHECKPOINTS_DIR).
// Snapshots capture tracked and untracked user changes (never silently
// discarding them), exclude build outputs/caches/toolchain/secrets by default,
// preserve file modes, and support dry-run restores with bounded retention.
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  chmodSync,
  lstatSync,
  statSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { run } from "./services/process-runner.js";

export type CheckpointAction = "create" | "list" | "diff" | "restore";

export interface CheckpointFile {
  path: string;
  sha256: string;
  bytes: number;
  mode: number;
}

export interface Checkpoint {
  name: string;
  createdAt: string;
  root: string;
  baseCommit: string | null;
  excludeDirs: string[];
  files: CheckpointFile[];
  /** Files skipped by size/count caps; they cannot be restored from this snapshot. */
  omittedFiles: string[];
}

export interface DiffChange {
  path: string;
  change: "changed" | "removed" | "restore";
  from?: string;
}

export interface DiffResult {
  name: string;
  error?: string;
  changes: DiffChange[];
}

export interface RestoreResult {
  name: string;
  error?: string | boolean;
  confirmRequired?: boolean;
  restored: number;
  changes: DiffChange[];
  failed?: string[];
}

const DEFAULT_EXCLUDES = new Set([
  "build",
  "node_modules",
  ".git",
  ".gradle",
  "generated",
  "out",
  "dist",
  "obj",
  "bin",
  "target",
  ".idea",
  ".vscode",
  ".opencode",
  ".toolchain",
  "coverage",
  ".svn",
  ".hg",
]);
const SENSITIVE_FILE_RE =
  /^(\.env.*|local\.properties|.*\.(key|pem|p12|pfx|jks|keystore)|signing\..*|credentials\..*)$/i;
const MAX_SNAPSHOT_FILES = 2000;
const MAX_EXCLUDE = 32;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_PREVIEW = 200;
const CHECKPOINT_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
function isValidCheckpointName(name: string): boolean {
  return CHECKPOINT_NAME_RE.test(name);
}

function walkFiles(
  dir: string,
  rel: string,
  depth: number,
  excludes: Set<string>,
  out: string[],
): void {
  if (depth > 16) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (excludes.has(entry.name)) continue;
    if (entry.isDirectory()) walkFiles(join(dir, entry.name), child, depth + 1, excludes, out);
    else if (entry.isFile()) out.push(child);
  }
}

function snapshotFiles(
  root: string,
  excludeDirs: readonly string[] = [],
): { included: string[]; omitted: string[] } {
  const files: string[] = [];
  walkFiles(root, "", 0, new Set([...DEFAULT_EXCLUDES, ...excludeDirs]), files);
  const included: string[] = [];
  const omitted: string[] = [];
  for (const f of files.sort()) {
    const base = f.split("/").pop() ?? f;
    if (SENSITIVE_FILE_RE.test(base)) continue;
    try {
      if (statSync(join(root, f)).size > MAX_FILE_BYTES) {
        omitted.push(f);
        continue;
      }
    } catch {
      omitted.push(f);
      continue;
    }
    included.push(f);
  }
  if (included.length > MAX_SNAPSHOT_FILES) {
    omitted.push(...included.splice(MAX_SNAPSHOT_FILES));
  }
  return { included, omitted };
}

function hashFile(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function fileMode(path: string): number {
  try {
    return statSync(path).mode & 0o7777;
  } catch {
    return 0o644;
  }
}

async function gitBaseCommit(root: string): Promise<string | null> {
  const res = await run("git", ["-C", root, "log", "-1", "--format=%H"]);
  return res.code === 0 ? res.stdout.trim() || null : null;
}

function readCheckpointAt(cpDir: string): Checkpoint | null {
  try {
    const raw = readFileSync(join(cpDir, "checkpoint.json"), "utf8");
    const parsed = JSON.parse(raw) as Checkpoint;
    if (parsed && Array.isArray(parsed.files)) return parsed;
  } catch {
    return null;
  }
  return null;
}

function cpDirFor(name: string): string {
  if (!isValidCheckpointName(name)) throw new Error(`invalid checkpoint name: ${name}`);
  return join(checkpointsDir(), name);
}

/** First symlinked component of a path inside root, or null when safe. */
function symlinkInPath(root: string, target: string): string | null {
  let current = root;
  for (const part of relative(root, target).split(sep).filter(Boolean)) {
    current = join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) return current;
    } catch (error) {
      // Missing components will be created; deeper symlinks cannot exist yet.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return current;
      break;
    }
  }
  return null;
}

/**
 * A checkpoint file path must name a file inside the restore target and must
 * not reach it through a symlink, which would redirect the copy elsewhere.
 */
function safeCheckpointPath(root: string, path: string): boolean {
  if (!path || isAbsolute(path)) return false;
  // Reject Windows drive and UNC shapes on every platform: a manifest written
  // on Windows must not create odd names elsewhere, and this keeps the check
  // identical across platforms.
  if (/^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\")) return false;
  const target = resolve(root, path);
  const rel = relative(root, target);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel) || rel.split(sep).includes(".."))
    return false;
  return symlinkInPath(root, target) === null;
}

function checkpointName(inputName?: string): string {
  const name = inputName?.trim() || `ckpt-${Date.now()}`;
  if (!isValidCheckpointName(name)) throw new Error(`invalid checkpoint name: ${name}`);
  return name;
}

/** Create a named checkpoint: manifest + file copies in the local store. */
export async function createCheckpoint(input: {
  projectPath?: string;
  name?: string;
  excludeDirs?: string[];
  retention?: number;
}): Promise<Checkpoint> {
  const root = input.projectPath?.trim() || ".";
  const name = checkpointName(input.name);
  const excludeDirs = [...(input.excludeDirs ?? [])].slice(0, MAX_EXCLUDE);
  const { included, omitted } = snapshotFiles(root, excludeDirs);
  const manifest: Checkpoint = {
    name,
    createdAt: new Date().toISOString(),
    root,
    baseCommit: await gitBaseCommit(root),
    excludeDirs: excludeDirs.map((d) => d.split("\\").join("/")),
    files: included.map((path) => ({
      path,
      sha256: hashFile(join(root, path)),
      bytes: statSync(join(root, path)).size,
      mode: fileMode(join(root, path)),
    })),
    omittedFiles: omitted,
  };
  const cpDir = cpDirFor(name);
  mkdirSync(cpDir, { recursive: true });
  // Copy every file before writing the manifest: a failed copy must not leave
  // a checkpoint that claims to be complete.
  for (const file of manifest.files) {
    const target = join(cpDir, "files", file.path);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(root, file.path), target);
    bestEffortChmod(target, file.mode);
  }
  writeFileSync(join(cpDir, "checkpoint.json"), JSON.stringify(manifest, null, 2));
  if (input.retention) pruneCheckpoints(input.retention);
  return manifest;
}

function bestEffortChmod(path: string, mode: number): void {
  try {
    chmodSync(path, mode);
  } catch {
    // Windows does not support every chmod mode; preserve the default instead.
  }
}

function pruneCheckpoints(retention: number): void {
  const keep = Math.max(1, retention);
  const all = listCheckpoints().sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  for (const entry of all.slice(keep)) {
    rmSync(cpDirFor(entry.name), { recursive: true, force: true });
  }
}

export interface ListEntry {
  name: string;
  createdAt: string;
  root: string;
  baseCommit: string | null;
  fileCount: number;
  files: string[];
  bytes: number;
}

export function checkpointsDir(): string {
  return (
    process.env.ANDROID_MCP_CHECKPOINTS_DIR?.trim() ||
    join(homedir(), ".android-mcp", "checkpoints")
  );
}

/** List all checkpoints in the local store, sorted by name. */
export function listCheckpoints(): ListEntry[] {
  const out: ListEntry[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(checkpointsDir());
  } catch {
    return out;
  }
  for (const name of names) {
    if (!isValidCheckpointName(name)) continue;
    const cp = readCheckpointAt(cpDirFor(name));
    if (!cp) continue;
    out.push({
      // The on-disk entry is authoritative: a manifest cannot steer prune or
      // restore into a path outside the checkpoint store.
      name,
      createdAt: cp.createdAt,
      root: cp.root,
      baseCommit: cp.baseCommit,
      fileCount: cp.files.length,
      files: cp.files.map((f) => f.path),
      bytes: cp.files.reduce((sum, f) => sum + f.bytes, 0),
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Read one checkpoint by name. */
export function readCheckpoint(name: string): Checkpoint | null {
  if (!isValidCheckpointName(name)) return null;
  return readCheckpointAt(cpDirFor(name));
}

/** Diff the current working tree against a checkpoint. */
export function diffCheckpoint(input: {
  name: string;
  projectPath?: string;
  excludeDirs?: string[];
}): DiffResult {
  const cp = readCheckpoint(input.name);
  if (!cp) return { name: input.name, changes: [], error: `checkpoint not found: ${input.name}` };
  // Same rule as restore: the caller names the project, not the manifest.
  const requestedRoot = input.projectPath?.trim();
  if (!requestedRoot)
    return { name: cp.name, changes: [], error: "projectPath is required for diff" };
  const root = resolve(requestedRoot);
  const excludeDirs = input.excludeDirs ?? cp.excludeDirs;
  const current = new Map<string, string>();
  for (const path of snapshotFiles(root, excludeDirs).included)
    current.set(path, hashFile(join(root, path)));
  const changes: DiffChange[] = [];
  for (const file of cp.files) {
    const cur = current.get(file.path);
    if (cur === undefined) {
      changes.push({ path: file.path, change: "removed" });
    } else if (cur !== file.sha256) {
      changes.push({ path: file.path, change: "changed" });
    }
  }
  return { name: cp.name, changes: changes.sort((a, b) => a.path.localeCompare(b.path)) };
}

function readFromCp(cpDir: string, file: CheckpointFile): string {
  try {
    return readFileSync(join(cpDir, "files", file.path), "utf8");
  } catch {
    return "";
  }
}

/** Bound dry-run output: a diff preview, not the whole file (issue 169). */
function preview(text: string): string {
  return text.length > MAX_PREVIEW ? `${text.slice(0, MAX_PREVIEW)}…` : text;
}

/**
 * Restore a checkpoint: dry-run by default and always shows exact changes;
 * real restore requires `confirm: true`. Only files that are in the manifest
 * are touched — new unrelated files and excluded secrets are never modified.
 */
export function restoreCheckpoint(input: {
  name: string;
  projectPath?: string;
  excludeDirs?: string[];
  dryRun?: boolean;
  confirm?: boolean;
}): RestoreResult {
  const cp = readCheckpoint(input.name);
  if (!cp)
    return {
      name: input.name,
      restored: 0,
      changes: [],
      error: `checkpoint not found: ${input.name}`,
    };
  // The caller chooses the restore target; checkpoint.json is local mutable
  // metadata and must not direct writes into another project (audit 3).
  const requestedRoot = input.projectPath?.trim();
  if (!requestedRoot) {
    return {
      name: cp.name,
      restored: 0,
      changes: [],
      error: "projectPath is required for restore",
    };
  }
  const root = resolve(requestedRoot);
  const unsafe = cp.files
    .filter((file) => !safeCheckpointPath(root, file.path))
    .map((file) => file.path);
  if (unsafe.length > 0) {
    return {
      name: cp.name,
      restored: 0,
      changes: [],
      error: `unsafe checkpoint paths (symlink or outside project): ${unsafe.join(", ")}`,
    };
  }
  const excludeDirs = input.excludeDirs ?? cp.excludeDirs;
  const current = new Map<string, string>();
  for (const path of snapshotFiles(root, excludeDirs).included)
    current.set(path, hashFile(join(root, path)));
  const changes: DiffChange[] = [];
  for (const file of cp.files) {
    if (current.get(file.path) !== file.sha256) {
      changes.push({
        path: file.path,
        change: "restore",
        from: preview(readFromCp(cpDirFor(cp.name), file)),
      });
    }
  }
  changes.sort((a, b) => a.path.localeCompare(b.path));
  if (input.dryRun) return { name: cp.name, restored: 0, changes };
  if (!input.confirm)
    return { name: cp.name, error: true, confirmRequired: true, restored: 0, changes };
  const applied = applyRestores(cp, root, changes);
  return {
    name: cp.name,
    restored: applied.restored,
    changes,
    ...(applied.failed.length > 0
      ? { failed: applied.failed, error: `failed to restore: ${applied.reasons.join(", ")}` }
      : {}),
  };
}

function applyRestores(
  cp: Checkpoint,
  root: string,
  changes: DiffChange[],
): { restored: number; failed: string[]; reasons: string[] } {
  let restored = 0;
  const failed: string[] = [];
  const reasons: string[] = [];
  for (const change of changes) {
    const file = cp.files.find((f) => f.path === change.path);
    const reason = file
      ? restoreOne(join(cpDirFor(cp.name), "files", change.path), join(root, change.path), file)
      : "missing manifest entry";
    if (reason) {
      failed.push(change.path);
      reasons.push(`${change.path} (${reason})`);
      continue;
    }
    restored++;
  }
  return { restored, failed, reasons };
}

/** Copy one snapshot file; returns a failure reason, or null on success. */
function restoreOne(src: string, dst: string, file: CheckpointFile): string | null {
  try {
    // The store is local mutable state: verify the copy before writing it over
    // the project, so a tampered snapshot is refused (issue 169).
    if (hashFile(src) !== file.sha256) return "hash mismatch";
  } catch {
    return "missing snapshot copy";
  }
  mkdirSync(dirname(dst), { recursive: true });
  try {
    copyFileSync(src, dst);
    // Never apply setuid/setgid/sticky bits from a manifest.
    if (file.mode) bestEffortChmod(dst, file.mode & 0o777);
    return null;
  } catch {
    return "copy failed";
  }
}
