#!/bin/sh
set -eu

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
DIST_DIR="$SCRIPT_DIR/dist"
OUT_ZIP="$DIST_DIR/quill-chrome-extension.zip"

mkdir -p "$DIST_DIR"
rm -f "$OUT_ZIP"

cd "$SCRIPT_DIR"
zip -r -q "$OUT_ZIP" \
  manifest.json \
  background.js \
  content.js \
  popup.html \
  popup.js \
  review.html \
  review.js \
  icons/icon16.png \
  icons/icon48.png \
  icons/icon128.png \
  shared/db.js \
  shared/exporter.js \
  shared/observer-engine.js \
  shared/privacy.js

echo "Packaged Chrome Web Store zip -> $OUT_ZIP"
unzip -l "$OUT_ZIP"
