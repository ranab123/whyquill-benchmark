#!/bin/zsh
cd "$(dirname "$0")" || exit 1
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
export NODE_PATH="$HOME/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules:${NODE_PATH:-}"
echo 'GPT-5.4 via OpenRouter · upgraded expert harness (medium reasoning + private scratchpad + senior buyer onboarding)'
read "scenario?Scenario 1–5 [1]: "
read "profile?Expert profile (onboarding / minimal / none) [onboarding]: "
if [[ -z "$OPENROUTER_API_KEY" ]]; then
  read -rs "OPENROUTER_API_KEY?Paste your OpenRouter key (hidden) and press Return: "
  echo
  export OPENROUTER_API_KEY
fi
[[ -n "$OPENROUTER_API_KEY" ]] || exit 1
node server.mjs --agent "${scenario:-1}" --profile "${profile:-onboarding}"
read "?Press Return to close."
