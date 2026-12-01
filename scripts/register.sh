#!/usr/bin/env bash
# Automatically register android-mcp with OpenCode:
#  1. Skills (global) so they are always discovered — runs regardless of the
#     OpenCode CLI state, so a broken/absent CLI never hides skill installs.
#  2. MCP server (global) so it works from any working directory.
#     Primary path: `opencode mcp add`. Fallback for CLI versions without the
#     `--global`/`--` registration flags (e.g. 1.19.x): rewrite the global
#     config file directly.
# Idempotent: safe to re-run; refreshes skill copies each time.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# Source/destination are overridable for isolated tests; defaults are the repo
# and the global OpenCode skills directory.
SKILLS_SRC="${ANDROID_MCP_SKILLS_SRC:-$ROOT/skills}"
SKILLS_DST="${ANDROID_MCP_SKILLS_DST:-$HOME/.config/opencode/skills}"
MCP_SCRIPT="$ROOT/scripts/run-mcp.sh"
ok(){ echo "[register] OK    $*"; }
warn(){ echo "[register] WARN  $*"; }

GLOBALLY_REGISTERED(){
  { [ -f "$HOME/.config/opencode/opencode.jsonc" ] && grep -Eq '"android-mcp"[[:space:]]*:' "$HOME/.config/opencode/opencode.jsonc"; } \
  || { [ -f "$HOME/.config/opencode/opencode.json" ] && grep -Eq '"android-mcp"[[:space:]]*:' "$HOME/.config/opencode/opencode.json"; }
}

# ---- 0. opencode presence (advisory only) ----
if ! command -v opencode >/dev/null 2>&1; then
  warn "opencode CLI not found. Install from https://opencode.ai then re-run: make register"
fi

# ---- 1. Skills (global copies, refreshed every run; independent of the CLI) ----
# Every skill is a directory: SKILL.md plus references, templates, examples and
# other local resources. Sync the whole tree so linked files exist globally.
skill_sync() {
  local src="$1" dst="$2"
  # The destination is always a fresh staging directory, so an in-place rsync
  # failure cannot damage an installed skill (issue 179).
  if [ "${ANDROID_MCP_SKILL_COPY:-auto}" != "copy" ] && command -v rsync >/dev/null 2>&1; then
    # --checksum: skill edits are usually small and can share an mtime second;
    # the default size+mtime quick check would then leave a stale global copy.
    rsync -a --checksum --delete "$src/" "$dst/" || return 1
    return 0
  fi
  cp -a "$src/." "$dst/" || return 1
}

if [ -d "$SKILLS_SRC" ]; then
  if ! mkdir -p "$SKILLS_DST"; then
    echo "[register] FAILED cannot create $SKILLS_DST" >&2
    exit 1
  fi

  MANIFEST="$SKILLS_DST/.android-mcp-manifest"
  if [ -e "$MANIFEST" ] && [ ! -f "$MANIFEST" ]; then
    echo "[register] FAILED $MANIFEST is not a regular file" >&2
    exit 1
  fi
  stage="$(mktemp -d "${SKILLS_DST}.stage.XXXXXX")" || exit 1
  backup="$stage/backup"
  mkdir -p "$backup"
  moved=()
  restore() {
    for entry in ${moved[@]+"${moved[@]}"}; do
      name="${entry%%:*}"
      saved="${entry#*:}"
      rm -rf "${SKILLS_DST:?}/$name"
      if [ -e "$backup/$saved" ]; then
        mv "$backup/$saved" "$SKILLS_DST/$name" || true
      fi
    done
  }
  trap 'restore; rm -rf "$stage"' EXIT

  count=0
  names=()
  for d in "$SKILLS_SRC"/*/; do
    [ -d "$d" ] || continue
    name="$(basename "$d")"
    [ -f "$d/SKILL.md" ] || continue
    if skill_sync "$d" "$stage/$name"; then
      count=$((count+1))
      names+=("$name")
    else
      echo "[register] FAILED could not install skill '$name' from $d" >&2
      exit 1
    fi
  done
  ok "Staged $count skills (manifest unchanged until activation)"

  # Prune only skills previously installed by THIS repo (tracked in the old
  # manifest), so unrelated user skills are never deleted.
  prune=()
  if [ -f "$MANIFEST" ]; then
    while IFS= read -r old; do
      [ -n "$old" ] || continue
      keep=false
      for name in ${names[@]+"${names[@]}"}; do
        [ "$name" = "$old" ] && keep=true
      done
      if [ "$keep" = false ] && [ -d "$SKILLS_DST/$old" ]; then
        prune+=("$old")
      fi
    done < "$MANIFEST"
  fi
  # One-time cleanup of skills removed/renamed by the 2026-10 consolidation.
  # (Safe: only the eight names this repo dropped; unrelated user skills untouched.)
  for legacy in android-design-tokens design-system-tokens compose-accessibility \
                android-accessibility-audit android-material3-design motion-design \
                uiux-design-foundations android-adaptive-layouts; do
    if [ -d "$SKILLS_DST/$legacy" ]; then
      prune+=("$legacy")
    fi
  done

  : > "$stage/manifest"
  for name in ${names[@]+"${names[@]}"}; do
    printf '%s\n' "$name" >> "$stage/manifest"
  done

  # Switch the whole set only after every staged copy succeeded.
  for name in ${names[@]+"${names[@]}"}; do
    if [ -e "$SKILLS_DST/$name" ]; then
      mv "$SKILLS_DST/$name" "$backup/$name" || exit 1
      moved+=("$name:$name")
    fi
    mv "$stage/$name" "$SKILLS_DST/$name" || exit 1
  done
  for name in ${prune[@]+"${prune[@]}"}; do
    mv "$SKILLS_DST/$name" "$backup/prune-$name" || exit 1
    moved+=("$name:prune-$name")
  done
  mv "$stage/manifest" "$MANIFEST" || exit 1
  trap - EXIT
  rm -rf "$stage"
  ok "Installed/refreshed $count skills into $SKILLS_DST"
  if [ "${#prune[@]}" -gt 0 ]; then
    ok "Pruned ${#prune[@]} skill(s) no longer present in skills/"
  fi
else
  warn "skills/ not found at $SKILLS_SRC"
fi

# Tests and non-MCP installs can stop after skills; the default still registers
# the server below.
if [ "${ANDROID_MCP_SKIP_MCP_REGISTRATION:-0}" = "1" ]; then
  ok "skipped MCP registration (ANDROID_MCP_SKIP_MCP_REGISTRATION=1)"
  echo "[register] done"
  exit 0
fi

# ---- 2. MCP server (global) ----
# Check the GLOBAL config files directly (NOT `opencode mcp list`, which also
# shows project-level registrations — a fresh clone has the project-level
# entry committed historically, which must not count as "registered globally").
if [ -f "$MCP_SCRIPT" ] && [ -f "$ROOT/dist/index.js" ]; then
  chmod +x "$MCP_SCRIPT"
  if ! GLOBALLY_REGISTERED; then
    # Primary: the CLI (works on opencode >= 2.x with `--global` + `-- command`).
    if command -v opencode >/dev/null 2>&1; then
      opencode mcp add android-mcp --global -- bash "$MCP_SCRIPT" >/dev/null 2>&1 || true
    fi
  fi
  # Fallback: CLI failed or absent (e.g. v1.19.x has no --global/-- command
  # syntax). Write the global config directly, mirroring the exact JSON shape
  # `opencode mcp add --global` produces on 2.x:
  #   {"mcp":{"servers":{"<name>":{"type":"local","command":[...]}}}}
  if ! GLOBALLY_REGISTERED; then
    if command -v node >/dev/null 2>&1; then
      ANDROID_MCP_FILE="$MCP_SCRIPT" \
      GLOBAL_JSON="$HOME/.config/opencode/opencode.json" \
      GLOBAL_JSONC="$HOME/.config/opencode/opencode.jsonc" \
      ROOTDIR="$ROOT" \
      node -e '
        const fs = require("fs");
        const cfgPath = fs.existsSync(process.env.GLOBAL_JSON) ? process.env.GLOBAL_JSON
                      : (fs.existsSync(process.env.GLOBAL_JSONC) ? process.env.GLOBAL_JSONC
                      : process.env.GLOBAL_JSON);
        let cfg = {};
        if (fs.existsSync(cfgPath)) {
          try { cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8")); }
          catch {
            // Comments (JSONC) or malformed content: do not risk a lossy rewrite.
            console.error("[register] WARN  cannot merge: global config is not plain JSON (" + cfgPath + ")");
            process.exit(0);
          }
        }
        cfg.mcp ??= {}; cfg.mcp.servers ??= {};
        cfg.mcp.servers["android-mcp"] = {
          type: "local",
          command: ["bash", process.env.ANDROID_MCP_FILE],
        };
        fs.mkdirSync(require("path").dirname(cfgPath), { recursive: true });
        // Atomic replace: a crash or a second registration cannot leave a
        // half-written global config (audit 8).
        const tmp = cfgPath + "." + process.pid + ".tmp";
        fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n");
        fs.renameSync(tmp, cfgPath);
        console.log("[register] wrote " + cfgPath);
      '
    fi
  fi
  if GLOBALLY_REGISTERED; then
    ok "MCP server android-mcp registered (global)"
  else
    warn "MCP server android-mcp NOT registered (global). Add manually to ~/.config/opencode/opencode.json:"
    warn '   "mcp": { "servers": { "android-mcp": { "type": "local", "command": ["bash", "<repo>/scripts/run-mcp.sh"] } } }'
  fi
else
  warn "MCP build not found; run 'npm run build' first"
fi

# ---- 3. Verify ----
if GLOBALLY_REGISTERED; then
  ok "verified: android-mcp present in global opencode config"
else
  warn "verification failed: android-mcp not in global opencode config"
fi
echo "[register] done"
