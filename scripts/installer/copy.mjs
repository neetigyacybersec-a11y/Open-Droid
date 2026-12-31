// Node 22 fs.cpSync aborts on Windows when recursive paths contain non-ASCII
// characters; copy with explicit UTF-8-safe filesystem calls instead.
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";

export function copyTree(source, target) {
  const stat = lstatSync(source);
  if (stat.isSymbolicLink()) {
    mkdirSync(dirname(target), { recursive: true });
    const type = statSync(source).isDirectory() ? "junction" : "file";
    symlinkSync(readlinkSync(source), target, type);
    return;
  }
  if (stat.isDirectory()) {
    mkdirSync(target, { recursive: true });
    for (const name of readdirSync(source)) {
      copyTree(join(source, name), join(target, name));
    }
    return;
  }
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(source, target);
}
