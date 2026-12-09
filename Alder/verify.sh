#!/bin/sh
set -eu
cd "$(dirname "$0")"
USER_HOME="${USER_HOME:-$(eval echo ~${USER:-$(id -un)} 2>/dev/null || echo "$HOME")}"
export PATH="$HOME/.local/bin:$USER_HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
export NODE_PATH="$HOME/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules:$USER_HOME/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules:${NODE_PATH:-}"
export ALDER_DATA="$(mktemp -d)"
node server.mjs --test
