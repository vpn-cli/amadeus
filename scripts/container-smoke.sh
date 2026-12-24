#!/usr/bin/env bash
# Smoke check of a running Amadeus server. The server can be in a container or local.
# Usage: bash scripts/container-smoke.sh [base-url]
#   base-url: default http://127.0.0.1:8787
#   SMOKE_READY_TIMEOUT_S: the maximum wait for GET /readyz in seconds (default 60)
# Exit code: 0 when each check passes, 1 when a check fails.
set -u

BASE_URL="${1:-http://127.0.0.1:8787}"
BASE_URL="${BASE_URL%/}"
READY_TIMEOUT_S="${SMOKE_READY_TIMEOUT_S:-60}"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

fail() {
  echo "FAIL: $1"
  exit 1
}

# Prints the HTTP status of GET <url>. Writes the body to <body-file> and the headers to <header-file>.
# Prints 000 when there is no HTTP response.
http_get() {
  curl --silent --max-time 10 --output "$2" --dump-header "$3" --write-out '%{http_code}' "$1" 2>/dev/null || true
}

# 1. GET /readyz gives 200 before the time limit.
code="000"
waited=0
while [ "$waited" -lt "$READY_TIMEOUT_S" ]; do
  code="$(http_get "$BASE_URL/readyz" "$TMP_DIR/readyz.body" "$TMP_DIR/readyz.headers")"
  if [ "$code" = "200" ]; then
    break
  fi
  waited=$((waited + 1))
  sleep 1
done
[ "$code" = "200" ] || fail "GET /readyz gave $code after $READY_TIMEOUT_S s"
echo "PASS: GET /readyz 200"

# 2. GET /healthz gives 200.
code="$(http_get "$BASE_URL/healthz" "$TMP_DIR/healthz.body" "$TMP_DIR/healthz.headers")"
[ "$code" = "200" ] || fail "GET /healthz gave $code"
echo "PASS: GET /healthz 200"

# 3. GET / gives the HTML of the built web client.
code="$(http_get "$BASE_URL/" "$TMP_DIR/index.body" "$TMP_DIR/index.headers")"
[ "$code" = "200" ] || fail "GET / gave $code"
grep -qi '^content-type: text/html' "$TMP_DIR/index.headers" || fail "GET / is not text/html"
grep -q '<div id="root">' "$TMP_DIR/index.body" || fail "GET / has no <div id=\"root\">"
asset="$(grep -o 'src="/assets/[^"]*\.js"' "$TMP_DIR/index.body" | head -n 1 | sed 's/^src="//; s/"$//')"
[ -n "$asset" ] || fail "GET / has no script from /assets/: it is not the built web client"
echo "PASS: GET / 200 text/html"

# 4. The script of the web client gives 200 as JavaScript.
code="$(http_get "$BASE_URL$asset" "$TMP_DIR/asset.body" "$TMP_DIR/asset.headers")"
[ "$code" = "200" ] || fail "GET $asset gave $code"
grep -qi '^content-type: text/javascript' "$TMP_DIR/asset.headers" || fail "GET $asset is not text/javascript"
echo "PASS: GET $asset 200 text/javascript"

echo "SMOKE PASS"
