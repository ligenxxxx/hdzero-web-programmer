#!/usr/bin/env bash
# Starts a tiny local web server for the modular app (enables WebUSB) and opens the browser.
# The single file build (HDZeroProgrammer.html) does not need this.
set -euo pipefail
cd "$(dirname "$0")"

PORT="${PORT:-8080}"
python3 -m http.server "$PORT" --bind 127.0.0.1 --directory web >/dev/null 2>&1 &
SERVER=$!
trap 'kill "$SERVER" 2>/dev/null || true' EXIT

sleep 1
URL="http://127.0.0.1:$PORT/"
if command -v open >/dev/null 2>&1; then
  open "$URL"
elif command -v xdg-open >/dev/null 2>&1; then
  xdg-open "$URL"
else
  echo "Open $URL in Chrome or Edge."
fi
echo "Serving $URL (Ctrl+C to stop)"
wait "$SERVER"
