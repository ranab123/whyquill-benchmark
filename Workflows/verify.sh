#!/bin/sh
set -eu
cd "$(dirname "$0")"
USER_HOME="${USER_HOME:-$(eval echo ~${USER:-$(id -un)} 2>/dev/null || echo "$HOME")}"
export PATH="$HOME/.local/bin:$USER_HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
node test.mjs
