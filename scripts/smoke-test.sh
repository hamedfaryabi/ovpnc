#!/usr/bin/env bash
# ovpnc smoke test — non-destructive.
#
# Runs the syntax checks, the CLI profile scan and the GUI's read-only API
# against a throwaway config directory. It never runs sudo, openvpn or pkexec,
# and never touches ~/.config/ovpnc.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT="${OVPNC_PORT:-$((8000 + RANDOM % 900))}"
TMP="$(mktemp -d)"
SERVER_PID=""

cleanup() {
  if [ -n "$SERVER_PID" ]; then kill "$SERVER_PID" 2>/dev/null || true; fi
  rm -rf "$TMP"
}
trap cleanup EXIT

fail() {
  echo "✖ $1" >&2
  exit 1
}
expect() { # expect <haystack> <needle> <message>
  case "$1" in
    *"$2"*) ;;
    *) fail "$3" ;;
  esac
}

mkdir -p "$TMP/profiles"
cat > "$TMP/profiles/smoke.ovpn" <<'OVPN'
client
dev tun
proto tcp
remote 127.0.0.1 9
remote 127.0.0.1 10
OVPN
printf '{"profilesDir":"%s","username":"smoke","password":"smoke"}\n' "$TMP/profiles" > "$TMP/config.json"

echo "• syntax"
for f in "$ROOT"/src/*.js "$ROOT"/src/gui/sw.js; do node --check "$f"; done

echo "• cli scan"
OUT="$(OVPNC_CONFIG_DIR="$TMP" node "$ROOT/src/index.js" list)"
expect "$OUT" "127.0.0.1:9" "cli list did not find the test server"

echo "• cli help"
OVPNC_CONFIG_DIR="$TMP" node "$ROOT/src/index.js" > "$TMP/help.txt"
expect "$(cat "$TMP/help.txt")" "Usage:" "cli help is empty"

echo "• gui api on 127.0.0.1:$PORT"
OVPNC_CONFIG_DIR="$TMP" OVPNC_PORT="$PORT" OVPNC_NO_BROWSER=1 \
  node "$ROOT/src/gui.js" > "$TMP/gui.log" 2>&1 &
SERVER_PID=$!

READY=0
for _ in $(seq 1 100); do
  if curl -fsS "http://127.0.0.1:$PORT/api/state" > "$TMP/state.json" 2>/dev/null; then
    READY=1
    break
  fi
  sleep 0.1
done
[ "$READY" = "1" ] || fail "GUI did not start — $(cat "$TMP/gui.log" 2>/dev/null)"

expect "$(cat "$TMP/state.json")" '"configured":true' "state: not configured"
expect "$(cat "$TMP/state.json")" '"hasSavedRootPassword"' "state: auth block missing"
expect "$(curl -fsS "http://127.0.0.1:$PORT/api/profiles")" 'smoke.ovpn' "profiles: not scanned"
expect "$(curl -fsS "http://127.0.0.1:$PORT/api/filter")" '"mode":"off"' "filter: unexpected mode"
expect "$(curl -fsS "http://127.0.0.1:$PORT/api/root")" 'hasSavedRootPassword' "root: bad payload"
expect "$(curl -fsS "http://127.0.0.1:$PORT/api/logs?since=0")" '"conn"' "logs: bad payload"
expect "$(curl -fsS "http://127.0.0.1:$PORT/")" 'ovpnc' "ui: index.html not served"
expect "$(curl -fsS "http://127.0.0.1:$PORT/sw.js")" 'ovpnc' "ui: service worker not served"

echo "✔ smoke test passed"
