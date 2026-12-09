#!/bin/zsh
cd "$(dirname "$0")" || exit 1
python3 run.py --run
echo "Press Return to close."
read
