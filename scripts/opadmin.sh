#!/usr/bin/env bash
# OpenPolsia admin API from the terminal (e.g. a Claude Code session).
#
#   scripts/opadmin.sh login             # prints a link; approve it with your passkey
#   scripts/opadmin.sh get /admin/api/companies?q=prep
#   scripts/opadmin.sh get /admin/api/company/<id or slug>
#   scripts/opadmin.sh post /admin/api/company/<id>/task '{"title":"...","description":"..."}'
#
# The token lasts 12 hours and is kept in ~/.openpolsia/admin-token (mode 600).
set -euo pipefail
BASE="${OPENPOLSIA_URL:-https://openpolsia.com}"
DIR="$HOME/.openpolsia"
TOKEN_FILE="$DIR/admin-token"

token() {
  [ -f "$TOKEN_FILE" ] || { echo "Not logged in: run $0 login" >&2; exit 1; }
  local exp; exp=$(sed -n 2p "$TOKEN_FILE")
  if [ "$(date -u +%Y-%m-%dT%H:%M:%S)" \> "${exp:0:19}" ]; then echo "Token expired: run $0 login" >&2; exit 1; fi
  sed -n 1p "$TOKEN_FILE"
}

case "${1:-}" in
  login)
    start=$(curl -sf -X POST "$BASE/admin/api/device/start" -A "opadmin.sh (Claude Code)")
    code=$(echo "$start" | jq -r .device_code)
    echo "Approve this login with your passkey (code $(echo "$start" | jq -r .user_code)):"
    echo "  $(echo "$start" | jq -r .verification_url)"
    for _ in $(seq 1 200); do
      sleep 3
      res=$(curl -s -X POST "$BASE/admin/api/device/token" -H 'Content-Type: application/json' -d "{\"device_code\":\"$code\"}")
      if echo "$res" | jq -e .token >/dev/null 2>&1; then
        mkdir -p "$DIR" && chmod 700 "$DIR"
        umask 077
        printf '%s\n%s\n' "$(echo "$res" | jq -r .token)" "$(echo "$res" | jq -r .expires_at)" > "$TOKEN_FILE"
        echo "Logged in until $(echo "$res" | jq -r .expires_at)"
        exit 0
      fi
      echo "$res" | jq -e '.status == "pending"' >/dev/null 2>&1 || { echo "Login failed: $res" >&2; exit 1; }
    done
    echo "Timed out" >&2; exit 1 ;;
  get)
    curl -s -H "Authorization: Bearer $(token)" "$BASE$2" ;;
  post)
    curl -s -X POST -H "Authorization: Bearer $(token)" -H 'Content-Type: application/json' -d "${3:-{\}}" "$BASE$2" ;;
  logout)
    rm -f "$TOKEN_FILE"; echo "Logged out" ;;
  *)
    sed -n 2,9p "$0"; exit 1 ;;
esac
