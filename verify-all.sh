#!/bin/sh
set -eu

echo "=== [1/4] Workflows offline verification (S1 & A1 fixtures) ==="
sh Workflows/verify.sh

echo "\n=== [2/4] Observer offline verification (Study 1 + Study 2 policies & leak isolation) ==="
sh Observer/verify.sh

echo "\n=== [3/4] Training & Benchmark audit (288-case disjoint splits, loader, simulator, stats) ==="
sh Training/verify.sh

echo "\n=== [4/4] Chrome Extension offline verification (redaction & export bundle) ==="
sh Extension/verify.sh

echo "\nALL 4 OFFLINE VERIFICATION SUITES PASSED (\$0.00, 0 network calls)."
