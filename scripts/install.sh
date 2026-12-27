#!/usr/bin/env bash
# ISSUE-148: POSIX native installer entry point. Downloads a pinned Node if the
# host has none, then runs the same Node installer used on Windows.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck disable=SC1091  # path resolved from $ROOT at runtime, not lint cwd
source "$ROOT/versions.env"
NODE_BIN="$(command -v node || true)"
if [ -n "$NODE_BIN" ]; then
  MAJOR="$(node --version | sed 's/^v//; s/\..*//')"
  [ "$MAJOR" -ge "$NODE_MAJOR" ] || NODE_BIN=""
fi
if [ -z "$NODE_BIN" ]; then
  case "$(uname -s)" in
    Linux) NODE_OS=linux; NODE_EXT=tar.xz ;;
    Darwin) NODE_OS=darwin; NODE_EXT=tar.gz ;;
    *) echo "unsupported operating system: $(uname -s) (supported: Linux, macOS)" >&2; exit 1 ;;
  esac
  case "$(uname -m)" in
    x86_64|amd64) ARCH=x64 ;;
    aarch64|arm64) ARCH=arm64 ;;
    *) echo "unsupported architecture: $(uname -m) (supported: x86_64, arm64)" >&2; exit 1 ;;
  esac
  DEST="$ROOT/.toolchain/node"
  NODE_DIR="node-v${NODE_VERSION}-${NODE_OS}-${ARCH}"
  TAR="${NODE_DIR}.${NODE_EXT}"
  mkdir -p "$DEST"
  if [ ! -x "$DEST/$NODE_DIR/bin/node" ]; then
    (
      cd "$DEST"
      if command -v curl >/dev/null 2>&1; then
        curl -fsSLO "https://nodejs.org/dist/v${NODE_VERSION}/${TAR}"
        curl -fsSLO "https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt"
      elif command -v wget >/dev/null 2>&1; then
        wget -q "https://nodejs.org/dist/v${NODE_VERSION}/${TAR}"
        wget -q "https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt"
      else
        echo "need curl or wget to download Node.js" >&2
        exit 1
      fi
      if command -v sha256sum >/dev/null 2>&1; then
        grep " $TAR\$" SHASUMS256.txt | sha256sum -c -
      elif command -v shasum >/dev/null 2>&1; then
        grep " $TAR\$" SHASUMS256.txt | shasum -a 256 -c -
      else
        echo "need sha256sum or shasum to verify Node.js" >&2
        exit 1
      fi
      tar -xf "$TAR"
      rm -f "$TAR" SHASUMS256.txt
    )
  fi
  NODE_BIN="$DEST/$NODE_DIR/bin/node"
fi
NODE_BIN_DIR="$(dirname "$NODE_BIN")"
export PATH="$NODE_BIN_DIR:$PATH"
exec "$NODE_BIN" "$ROOT/scripts/install.mjs" "$@"
