#!/usr/bin/env bash
# OpenPolsia admin API from the terminal (e.g. a Claude Code session).
#
#   scripts/opadmin.sh login             # prints a link; approve it with your passkey
#   scripts/opadmin.sh get /admin/api/companies?q=prep
#   scripts/opadmin.sh get /admin/api/company/<id or slug>
#   scripts/opadmin.sh post /admin/api/company/<id>/task '{"title":"...","description":"...","mode":"read"}'
#   scripts/opadmin.sh delete /admin/api/eval/company/<id>
#   scripts/opadmin.sh post /admin/api/company/<id>/stripe/fee-returns '{"mode":"live"}'
#       OpenPolsia's fee on past refunds, 100 charges a call: a dry run that
#       lists what would go back; add "apply":true to return it, and
#       "after":"<next>" for the next page
#
# Run the company AI (every call is in the admin audit log, with the message):
#   scripts/opadmin.sh chat <company> "message" [--write] [--persist] [--json] [--full]
#       read mode (default): read-only tools, not stored in the founder's chat
#         (--persist: store it anyway, as "via OpenPolsia support")
#       --write: all tools, always stored in the chat as "via OpenPolsia support"
#   scripts/opadmin.sh task <company> "title" ["description"] [--write] [--wait] [--json] [--full]
#       a task "via OpenPolsia support" for one run, never charged (read-only
#       tools unless --write); --wait: up to 5 minutes for it to finish, then its log
#   scripts/opadmin.sh task-log <company> <task id> [--json] [--full]
#   scripts/opadmin.sh logs <company> <app> [production|preview] [--limit <n>] [--json]
#       an app's last log lines (console, exceptions, requests)
#   scripts/opadmin.sh eval [scenario ...] [--keep] [--report <file>] [--concurrency <n>]
#       the scenarios in scripts/evals/ against fresh eval companies (see scripts/eval.mjs)
#
# <company> is a company id or slug. The token lasts 12 hours and is kept in
# ~/.openpolsia/admin-token (mode 600). Requests: bearer token and JSON, no
# Origin (src/admin-guard.ts).
set -euo pipefail
BASE="${OPENPOLSIA_URL:-https://openpolsia.com}"
DIR="$HOME/.openpolsia"
TOKEN_FILE="$DIR/admin-token"
HERE="$(cd "$(dirname "$0")" && pwd)"
# The default JSON body (a variable: "${x:-{\}}" breaks on bash 3.2)
EMPTY='{}'

# A path segment, URL-encoded
enc() { jq -rn --arg v "$1" '$v | @uri'; }

token() {
  [ -f "$TOKEN_FILE" ] || { echo "Not logged in: run $0 login" >&2; exit 1; }
  local exp; exp=$(sed -n 2p "$TOKEN_FILE")
  if [ "$(date -u +%Y-%m-%dT%H:%M:%S)" \> "${exp:0:19}" ]; then echo "Token expired: run $0 login" >&2; exit 1; fi
  sed -n 1p "$TOKEN_FILE"
}

# api METHOD PATH [JSON]: bearer token, JSON body, no Origin
api() {
  local method="$1" path="$2" body="${3:-}"
  if [ "$method" = GET ]; then
    curl -sS -H "Authorization: Bearer $(token)" "$BASE$path"
  else
    curl -sS -X "$method" -H "Authorization: Bearer $(token)" -H 'Content-Type: application/json' -d "${body:-$EMPTY}" "$BASE$path"
  fi
}

# The answer and a compact trace of the tool calls (chat turns and tasks)
TRACE_JQ='
  def short($n): tostring | if length > $n then .[0:$n] + "…" else . end;
  if (.error? // null) != null then "Error: \(.error)"
  else
    ([.toolCalls[]? | "  → \(.tool) \(.input | tojson | short(160))\n    ← \(if .error then "ERROR " + (.error | short(200)) else (.result | tojson | short(200)) end)"] | join("\n")),
    "",
    (.text // ""),
    "",
    ( "[" + ([ (if .mode then .mode else empty end),
               (if .status then "task " + .status + (if .timedOut then " (still running)" else "" end) else empty end),
               (if .persist == true then "stored in the chat" elif .persist == false then "not stored" else empty end) ] | join(", ")) + "] "
      + "\(.model // "?")  \(.usage.inputTokens // 0) in / \(.usage.outputTokens // 0) out tokens  $\(((.costUsd // 0) * 10000 | round) / 10000)"
      + (if .durationMs then "  \(.durationMs / 1000)s" elif .waitedMs then "  \(.waitedMs / 1000)s" else "" end)
      + (if ((.errors // []) | length) > 0 then "\nErrors: " + (.errors | join("; ")) else "" end) )
  end'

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
    curl -s -X POST -H "Authorization: Bearer $(token)" -H 'Content-Type: application/json' -d "${3:-$EMPTY}" "$BASE$2" ;;
  delete)
    curl -s -X DELETE -H "Authorization: Bearer $(token)" -H 'Content-Type: application/json' -d "${3:-$EMPTY}" "$BASE$2" ;;
  chat)
    [ $# -ge 3 ] || { echo "Usage: $0 chat <company> \"message\" [--write] [--persist] [--json] [--full]" >&2; exit 1; }
    company="$2"; message="$3"; shift 3
    mode=read; persist=null; raw=0; q=""
    for a in "$@"; do
      case "$a" in
        --write) mode=write ;;
        --persist) persist=true ;;
        --json) raw=1 ;;
        --full) q="?full=1" ;;
        *) echo "Unknown option $a" >&2; exit 1 ;;
      esac
    done
    body=$(jq -n --arg m "$message" --arg mode "$mode" --argjson p "$persist" '{message: $m, mode: $mode} + (if $p == null then {} else {persist: $p} end)')
    out=$(api POST "/admin/api/company/$(enc "$company")/chat$q" "$body")
    if [ $raw = 1 ]; then echo "$out"; else echo "$out" | jq -r "$TRACE_JQ" 2>/dev/null || echo "$out"; fi ;;
  task)
    [ $# -ge 3 ] || { echo "Usage: $0 task <company> \"title\" [\"description\"] [--write] [--wait] [--json] [--full]" >&2; exit 1; }
    company="$2"; title="$3"; shift 3
    description=""
    if [ $# -gt 0 ] && [ "${1#--}" = "$1" ]; then description="$1"; shift; fi
    mode=read; wait=false; raw=0; q=""
    for a in "$@"; do
      case "$a" in
        --write) mode=write ;;
        --wait) wait=true ;;
        --json) raw=1 ;;
        --full) q="?full=1" ;;
        *) echo "Unknown option $a" >&2; exit 1 ;;
      esac
    done
    body=$(jq -n --arg t "$title" --arg d "$description" --arg mode "$mode" --argjson w "$wait" '{title: $t, description: $d, mode: $mode, wait: $w}')
    [ "$wait" = true ] && echo "Waiting for the task (up to 5 minutes) ..." >&2
    out=$(api POST "/admin/api/company/$(enc "$company")/task$q" "$body")
    if [ $raw = 1 ] || [ "$wait" != true ]; then echo "$out"; else echo "$out" | jq -r "$TRACE_JQ" 2>/dev/null || echo "$out"; fi ;;
  task-log)
    [ $# -ge 3 ] || { echo "Usage: $0 task-log <company> <task id> [--json] [--full]" >&2; exit 1; }
    company="$2"; id="$3"; shift 3
    raw=0; q=""
    for a in "$@"; do
      case "$a" in
        --json) raw=1 ;;
        --full) q="?full=1" ;;
        *) echo "Unknown option $a" >&2; exit 1 ;;
      esac
    done
    out=$(api GET "/admin/api/company/$(enc "$company")/task/$(enc "$id")$q")
    if [ $raw = 1 ]; then echo "$out"; else echo "$out" | jq -r "$TRACE_JQ" 2>/dev/null || echo "$out"; fi ;;
  logs)
    [ $# -ge 3 ] || { echo "Usage: $0 logs <company> <app> [production|preview] [--limit <n>] [--json]" >&2; exit 1; }
    company="$2"; app="$3"; shift 3
    env=production; limit=50; raw=0
    while [ $# -gt 0 ]; do
      case "$1" in
        production|preview) env="$1" ;;
        --limit) limit="${2:-50}"; shift ;;
        --json) raw=1 ;;
        *) echo "Unknown option $1" >&2; exit 1 ;;
      esac
      shift
    done
    out=$(api GET "/admin/api/company/$(enc "$company")/apps/$(enc "$app")/logs?env=$env&limit=$(enc "$limit")")
    if [ $raw = 1 ]; then echo "$out"; else
      echo "$out" | jq -r 'if .error then "Error: \(.error)" elif (.lines | length) == 0 then "No log lines" else .lines[] | [.at, .level, (.status // "" | tostring), .text] | map(tostring) | map(select(. != "")) | join("  ") end' 2>/dev/null || echo "$out"
    fi ;;
  eval)
    shift
    OPENPOLSIA_URL="$BASE" OPENPOLSIA_ADMIN_TOKEN="$(token)" exec node "$HERE/eval.mjs" "$@" ;;
  logout)
    rm -f "$TOKEN_FILE"; echo "Logged out" ;;
  *)
    sed -n 2,26p "$0"; exit 1 ;;
esac
