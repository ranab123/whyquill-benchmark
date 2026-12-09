#!/bin/zsh
cd "$(dirname "$0")" || exit 1
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
export NODE_PATH="$HOME/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules:${NODE_PATH:-}"
echo 'Alder House · Expert Validation Experiment (distinguishing harness/reasoning, onboarding, and policy headroom)'
node server.mjs --validate --estimate
read "mode?Choose mode — [s]moke ($0.00 offline check), [c]ore 3 arms (15 runs, ~$0.75–$2.10), or [f]ull 5 arms (25 runs, ~$1.25–$3.50) [s]: "
case "${mode:-s}" in
  [sS]*)
    node server.mjs --validate --smoke
    ;;
  [cC]*)
    if [[ -z "$OPENROUTER_API_KEY" ]]; then
      read -rs "OPENROUTER_API_KEY?Paste your OpenRouter key (hidden) and press Return: "
      echo
      export OPENROUTER_API_KEY
    fi
    [[ -n "$OPENROUTER_API_KEY" ]] || exit 1
    node server.mjs --validate --arms baseline_legacy,upgraded_public_only,upgraded_onboarding --max-usd 2.50
    ;;
  [fF]*)
    if [[ -z "$OPENROUTER_API_KEY" ]]; then
      read -rs "OPENROUTER_API_KEY?Paste your OpenRouter key (hidden) and press Return: "
      echo
      export OPENROUTER_API_KEY
    fi
    [[ -n "$OPENROUTER_API_KEY" ]] || exit 1
    node server.mjs --validate --max-usd 4.00
    ;;
esac
read "?Press Return to close."
