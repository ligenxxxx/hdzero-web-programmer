#!/usr/bin/env bash
#
# Runs the browser unit/integration tests, the UI end to end tests (source build and
# single file build) and the local bridge integration test.
#
#   ./tests/run.sh
#
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT="${PORT:-8799}"
CHROME="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
if [ ! -x "$CHROME" ]; then
  CHROME="$(command -v google-chrome || command -v chromium || command -v chromium-browser || true)"
fi
if [ -z "${CHROME}" ] || [ ! -x "$CHROME" ]; then
  echo "Chrome not found. Set CHROME=/path/to/chrome and retry." >&2
  exit 2
fi

PROFILE_DIR="$(mktemp -d)"
LOG_DIR="$(mktemp -d)"
SERVER_PID=""
cleanup() {
  [ -n "${SERVER_PID}" ] && kill "${SERVER_PID}" 2>/dev/null
  rm -rf "${PROFILE_DIR}"
  [ -n "${KEEP_LOGS:-}" ] || rm -rf "${LOG_DIR}"
}
trap cleanup EXIT

python3 -m http.server "${PORT}" --bind 127.0.0.1 --directory "${ROOT}" >"${LOG_DIR}/http.log" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 40); do
  curl -sf "http://127.0.0.1:${PORT}/web/index.html" -o /dev/null && break
  sleep 0.1
done

# --no-sandbox: headless Chrome is used as a test runner (also works inside
# containers / restricted environments where the browser sandbox is unavailable).
dumps() {
  local url="$1" out="$2" budget="${3:-30000}"
  "$CHROME" --headless=new --no-sandbox --disable-gpu --disable-crash-reporter \
    --disable-breakpad --no-first-run --no-default-browser-check --disable-extensions \
    --mute-audio --hide-scrollbars \
    --user-data-dir="${PROFILE_DIR}" --virtual-time-budget="${budget}" \
    --dump-dom "${url}" >"${out}" 2>"${LOG_DIR}/chrome.log"
}

# Extracts the <pre id="results"> text from a dumped DOM.
results_text() {
  python3 - "$1" <<'PY'
import html, re, sys
from pathlib import Path

raw = Path(sys.argv[1]).read_text(errors="replace")
match = re.search(r'<pre id="results"[^>]*>(.*?)</pre>', raw, re.S)
if not match:
    print(raw[:3000])
    sys.exit(1)
text = html.unescape(re.sub(r"<[^>]+>", "", match.group(1)))
print(text)
PY
}

status=0

echo "== single file bundle is up to date =="
if python3 "${ROOT}/tools/build_single_file.py" --check; then
  echo "PASS  HDZeroProgrammer.html matches web/"
else
  status=1
fi

echo
echo "== browser unit / integration tests =="
dumps "http://127.0.0.1:${PORT}/tests/test.html" "${LOG_DIR}/tests.html" 60000
unit_out="$(results_text "${LOG_DIR}/tests.html")"
echo "${unit_out}" | tail -n 40
case "${unit_out}" in
  *"ALL TESTS PASSED"*) ;;
  *)
    echo "-- chrome log --"
    tail -n 30 "${LOG_DIR}/chrome.log"
    status=1
    ;;
esac

echo
echo "== UI end to end test (source build, simulated programmer) =="
dumps "http://127.0.0.1:${PORT}/tests/e2e.html" "${LOG_DIR}/e2e.html" 300000
e2e_out="$(results_text "${LOG_DIR}/e2e.html")"
echo "${e2e_out}" | tail -n 8
case "${e2e_out}" in
  *"ALL E2E TESTS PASSED"*) echo "PASS  source build" ;;
  *) echo "FAIL  source build"; tail -n 30 "${LOG_DIR}/chrome.log"; status=1 ;;
esac

echo
echo "== UI end to end test (single file build) =="
dumps "http://127.0.0.1:${PORT}/tests/e2e.html?app=../HDZeroProgrammer.html" "${LOG_DIR}/e2e-single.html" 300000
e2e_single_out="$(results_text "${LOG_DIR}/e2e-single.html")"
echo "${e2e_single_out}" | tail -n 8
case "${e2e_single_out}" in
  *"ALL E2E TESTS PASSED"*) echo "PASS  single file build" ;;
  *) echo "FAIL  single file build"; tail -n 30 "${LOG_DIR}/chrome.log"; status=1 ;;
esac

echo
echo "== single file opened directly from disk (file://) =="
dumps "file://${ROOT}/HDZeroProgrammer.html?transport=mock" "${LOG_DIR}/single.html" 20000
cards="$(grep -o 'class="vtx-card' "${LOG_DIR}/single.html" | wc -l | tr -d ' ')"
if [ "${cards}" -ge 5 ] && grep -qF "Simulated programmer" "${LOG_DIR}/single.html" && grep -qF "<style>" "${LOG_DIR}/single.html"; then
  echo "PASS  file:// smoke test (${cards} VTX cards, simulated device connected)"
else
  echo "FAIL  file:// smoke test (${cards} VTX cards)"
  tail -n 30 "${LOG_DIR}/chrome.log"
  status=1
fi

echo
echo "== monitor heartbeat rate (10 Hz, real timers) =="
if python3 "${ROOT}/tests/heartbeat_test.py" | tail -4; then
  echo "PASS  heartbeat cadence"
else
  echo "FAIL  heartbeat cadence"
  status=1
fi

echo
echo "== local bridge integration test =="
if ! python3 "${ROOT}/tests/bridge_test.py"; then
  status=1
fi

echo
if [ "${status}" -eq 0 ]; then
  echo "ALL CHECKS PASSED"
else
  echo "CHECKS FAILED"
fi
exit "${status}"
