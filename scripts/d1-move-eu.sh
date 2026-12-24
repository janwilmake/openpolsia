#!/usr/bin/env bash
# The platform's D1 to its database in Cloudflare's EU jurisdiction
# (research/eu-region.md step 3): openpolsia-db -> openpolsia-db-eu.
#
#   scripts/d1-move-eu.sh <work-dir>                                  the move
#   scripts/d1-move-eu.sh <work-dir> --rehearsal --target openpolsia-db-eu-rehearsal
#   scripts/d1-move-eu.sh <work-dir> --compare-only [--target <name>]
#   scripts/d1-move-eu.sh <work-dir> --bookmark-selftest <db>
#   scripts/d1-move-eu.sh <work-dir> --local <wrangler-config> [--target <name>]
#
# <work-dir>: a new or empty folder; the exports, the import files, the
# counts and bookmarks stay there (nothing is deleted, here or in any
# database). The source is always openpolsia-db; the target (--target)
# must start with openpolsia-db-eu (default openpolsia-db-eu).
# --rehearsal: into a throwaway EU database (never openpolsia-db-eu), without
#   the switch: the old database keeps changing, so its checks only warn.
# --local: both databases local (wrangler --local, that config): a rehearsal
#   on a machine; no switch, no bookmark (the second export instead).
# --bookmark-selftest <db>: does the bookmark stay while nothing writes, also
#   over a read and an export? For a name starting with openpolsia-db-eu-
#   it also writes one row (a table _d1_move_selftest) and expects the
#   bookmark to move: use a throwaway database, not the rehearsal target.
#
# The move, in daytime:
#   0. the last usage reconcile ok=1; right after the :00/:15 crons; ship.sh
#      pause (#902's body has the whole runbook)
#   1. DB_READ_ONLY on:  npx wrangler secret put DB_READ_ONLY --env prod   (value 1)
#      (a new version at once; every write to D1 is refused, reads go on)
#   2. this script:
#      - /status.json says "readOnly": true; then 2 minutes for requests
#        and Durable Objects of the version before; then the old database's
#        bookmark (D1 Time Travel) polled every 10 s until it stayed the
#        same 60 s: B1
#      - the target is empty; export the old one, prepare, import, the
#        AUTOINCREMENT counters
#      - compare: the schema and every table's rows; the target exported
#        again and compared with the first export statement for statement
#      - the old database's bookmark again (B2): B1 must be B2. Without a
#        bookmark: a second export of the old database, the same as the first
#      any difference: exit non-zero, and #902 is not shipped
#   3. ship #902 (the binding to openpolsia-db-eu), still read-only
#   4. DB_READ_ONLY off: npx wrangler secret delete DB_READ_ONLY --env prod
# If 2 fails: turn the switch off (4); nothing changed for the platform. D1
# runs an import file as one transaction (a failed one leaves the target as
# it was); after a failed check the target holds the copy: empty it by hand
# before the next try (this script never deletes).
#
# Not between 05:30 and 07:10 UTC: two daily crons (05:40, 07:00) would find
# D1 read-only. Every 15 minutes a cron runs; what it can't write it does on
# its next run.
#
# Prints no secret and no data: wrangler's own links (the export's download
# link) are hidden; a difference is named by table and position only. Needs:
# wrangler logged in to the account (or CLOUDFLARE_API_TOKEN), node, curl.
set -euo pipefail

usage() { sed -n '2,22p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
[ $# -ge 1 ] || usage
WORK="$1"
shift
MODE="remote"
CONFIG=""
COMPARE_ONLY=""
REHEARSAL=""
SELFTEST=""
OLD_DB="openpolsia-db"
NEW_DB="openpolsia-db-eu"
while [ $# -gt 0 ]; do
  case "$1" in
    --local) MODE="local"; CONFIG="${2:-}"; [ -n "$CONFIG" ] || usage; shift 2 ;;
    --compare-only) COMPARE_ONLY=1; shift ;;
    --rehearsal) REHEARSAL=1; shift ;;
    --target) NEW_DB="${2:-}"; shift 2 ;;
    --bookmark-selftest) SELFTEST="${2:-}"; [ -n "$SELFTEST" ] || usage; shift 2 ;;
    *) usage ;;
  esac
done
case "$NEW_DB" in
  openpolsia-db-eu*) ;;
  *) echo "--target must start with openpolsia-db-eu (got: $NEW_DB)" >&2; exit 2 ;;
esac
if [ -n "$REHEARSAL" ] && [ "$NEW_DB" = "openpolsia-db-eu" ]; then
  echo "--rehearsal goes into a throwaway database: --target openpolsia-db-eu-rehearsal (never openpolsia-db-eu)" >&2
  exit 2
fi

STATUS_URL="${D1_MOVE_STATUS_URL:-https://openpolsia.com/status.json}"
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(dirname "$HERE")"
WRANGLER="$ROOT/node_modules/.bin/wrangler"
SQLJS="$HERE/d1-move-eu.mjs"
[ -x "$WRANGLER" ] || { echo "wrangler not found at $WRANGLER: npm install first" >&2; exit 1; }

if [ "$MODE" = "remote" ]; then
  WHERE=(--remote --env prod)
else
  WHERE=(--local --config "$CONFIG")
fi

# wrangler, its links hidden (the export's download link is valid for an hour)
wr() { CI=1 "$WRANGLER" "$@" 2>&1 | sed -E 's#https?://[^[:space:]]+#<link hidden>#g'; }
# a query as JSON (stdout only), into a file
q() {
  local db="$1" sql="$2" out="$3"
  if ! CI=1 "$WRANGLER" d1 execute "$db" "${WHERE[@]}" --json --command "$sql" >"$out" 2>"$out.err"; then
    sed -E 's#https?://[^[:space:]]+#<link hidden>#g' "$out.err" >&2
    echo "query failed on $db" >&2
    exit 1
  fi
}
# the current bookmark of a database (D1 Time Travel, remote only), or nothing
bookmark() {
  local db="$1" out="$2"
  [ "$MODE" = "remote" ] || return 0
  if CI=1 "$WRANGLER" d1 time-travel info "$db" --env prod --json >"$out" 2>"$out.err"; then
    node "$SQLJS" bookmark "$out" || true
  fi
}
# an export into a file (never over one that is there)
export_to() {
  local db="$1" file="$2"
  [ ! -e "$file" ] || { echo "$file is already there: use a new work folder" >&2; exit 1; }
  wr d1 export "$db" "${WHERE[@]}" --output "$file" >"$file.log" || { cat "$file.log" >&2; echo "the export of $db failed" >&2; exit 1; }
  [ -s "$file" ] || { echo "the export of $db is empty ($file.log)" >&2; exit 1; }
}
# timings, one line a step, printed at the end
TIMES=()
T0=0
begin() { T0=$(date +%s); echo "$1"; }
took() { local s=$(( $(date +%s) - T0 )); TIMES+=("$(printf '%-34s %4d s' "$1" "$s")"); echo "   ($1: ${s} s)"; }
timings() { echo "timings:"; for t in "${TIMES[@]}"; do echo "   $t"; done; }
# a failed check: in a rehearsal a warning (the old database isn't read-only)
fail() {
  if [ -n "$REHEARSAL" ]; then echo "   warning (rehearsal, the old database isn't read-only): $1"; else echo "$1" >&2; timings; exit 1; fi
}

mkdir -p "$WORK"
cd "$WORK"
WORK="$(pwd)"
echo "work folder: $WORK ($MODE${REHEARSAL:+, rehearsal}); $OLD_DB -> $NEW_DB"

SCHEMA_SQL="SELECT type, name FROM sqlite_master WHERE type IN ('table', 'index', 'trigger', 'view') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY type, name"

# ---------- The bookmark's self-test ----------
if [ -n "$SELFTEST" ]; then
  [ "$MODE" = "remote" ] || { echo "the bookmark is remote only" >&2; exit 2; }
  ok=1
  b0="$(bookmark "$SELFTEST" st-0.json)"
  [ -n "$b0" ] || { echo "no bookmark for $SELFTEST (st-0.json.err)" >&2; exit 1; }
  echo "bookmark now:              $b0"
  sleep 60
  b1="$(bookmark "$SELFTEST" st-1.json)"
  echo "after 60 s, nothing done:  $b1  $([ "$b1" = "$b0" ] && echo same || { ok=0; echo MOVED; })"
  q "$SELFTEST" "SELECT count(*) AS n FROM sqlite_master" st-read.json
  b2="$(bookmark "$SELFTEST" st-2.json)"
  echo "after a read:              $b2  $([ "$b2" = "$b1" ] && echo same || { ok=0; echo MOVED; })"
  export_to "$SELFTEST" "$WORK/selftest-export.sql"
  b3="$(bookmark "$SELFTEST" st-3.json)"
  echo "after an export:           $b3  $([ "$b3" = "$b2" ] && echo same || { ok=0; echo MOVED; })"
  case "$SELFTEST" in
    openpolsia-db-eu-*)
      q "$SELFTEST" "CREATE TABLE IF NOT EXISTS _d1_move_selftest (at TEXT); INSERT INTO _d1_move_selftest (at) VALUES ('$(date -u +%Y-%m-%dT%H:%M:%SZ)')" st-write.json
      b4="$(bookmark "$SELFTEST" st-4.json)"
      echo "after one INSERT:          $b4  $([ "$b4" != "$b3" ] && echo moved || { ok=0; echo "SAME (it should move)"; })"
      ;;
    *) echo "(no write: $SELFTEST isn't a throwaway openpolsia-db-eu-* database)" ;;
  esac
  [ "$ok" = 1 ] && { echo "the bookmark is a proof: it stays while nothing writes and moves on a write"; exit 0; }
  echo "the bookmark is no proof here: the move falls back to a second export" >&2
  exit 1
fi

B1=""
if [ -z "$COMPARE_ONLY" ]; then
  # ---------- 1. The switch is on, and the old database stopped changing ----------
  if [ "$MODE" = "remote" ] && [ -z "$REHEARSAL" ]; then
    begin "1. DB_READ_ONLY: asking $STATUS_URL"
    on=""
    for i in 1 2 3 4 5 6 7 8 9 10 11 12; do
      if curl -fsS --max-time 10 "$STATUS_URL?ro=$(date +%s)$i" | grep -q '"readOnly":true'; then on=1; break; fi
      sleep 5
    done
    [ -n "$on" ] || { echo "   not read-only: put the secret first (npx wrangler secret put DB_READ_ONLY --env prod, value 1)" >&2; exit 1; }
    echo "   read-only. 2 minutes for the requests and Durable Objects of the version before"
    sleep 120
    curl -fsS --max-time 10 "$STATUS_URL?ro=$(date +%s)" | grep -q '"readOnly":true' || { echo "   read-only no longer: stopped" >&2; exit 1; }
    echo "   the old database's bookmark, every 10 s, until it stays the same 60 s (at most 10 minutes)"
    last="$(bookmark "$OLD_DB" bookmark-poll.json)"
    if [ -z "$last" ]; then
      echo "   no bookmark (bookmark-poll.json.err): a second export of $OLD_DB after the checks instead"
    else
      since=$(date +%s)
      start=$(date +%s)
      n=0
      while [ $(( $(date +%s) - since )) -lt 60 ]; do
        [ $(( $(date +%s) - start )) -lt 600 ] || { echo "   $OLD_DB kept changing for 10 minutes: something still writes to it; stopped" >&2; exit 1; }
        sleep 10
        n=$((n + 1))
        now="$(bookmark "$OLD_DB" "bookmark-poll-$n.json")"
        [ -n "$now" ] || { echo "   the bookmark could not be read again: stopped" >&2; exit 1; }
        if [ "$now" != "$last" ]; then echo "   it moved; waiting again"; last="$now"; since=$(date +%s); fi
      done
      B1="$last"
      echo "$B1" >bookmark-b1.txt
      echo "   B1 = $B1 (the same for 60 s)"
    fi
    took "1. switch and the old database still"
  elif [ "$MODE" = "remote" ]; then
    B1="$(bookmark "$OLD_DB" bookmark-b1.json)"
    echo "1. rehearsal: no switch; B1 = ${B1:-none} (the old database keeps changing: its checks only warn)"
  else
    echo "1. local: no switch, no bookmark (a second export of $OLD_DB after the checks instead)"
  fi

  # ---------- The target is empty ----------
  q "$NEW_DB" "$SCHEMA_SQL" new-schema-before.json
  if node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const rows=(Array.isArray(r)?r:[r]).flatMap(x=>x.results||[]);process.exit(rows.length?1:0)' new-schema-before.json; then
    echo "   $NEW_DB is empty"
  else
    echo "$NEW_DB is not empty (see new-schema-before.json): an earlier try? Empty it by hand first; nothing was changed" >&2
    exit 1
  fi

  # ---------- 2. Export ----------
  begin "2. export of $OLD_DB"
  export_to "$OLD_DB" "$WORK/export.sql"
  echo "   $(wc -c <export.sql | tr -d ' ') bytes"
  took "2. export"

  # ---------- 3. Prepare and import ----------
  begin "3. prepare"
  node "$SQLJS" prepare export.sql "$WORK"
  took "3. prepare"
  begin "4. import into $NEW_DB"
  # (wrangler's whole answer in import.log; here its summary)
  if ! wr d1 execute "$NEW_DB" "${WHERE[@]}" --yes --file "$WORK/import.sql" >import.log; then
    grep -iE "error|✘" import.log | head -20 >&2
    echo "the import failed (import.log): D1 runs it as one transaction, so $NEW_DB is as it was" >&2
    exit 1
  fi
  grep -E "Executed|executed successfully|rows written" import.log | head -5 || true
  SEQUENCE="--with-sequence"
  if [ -s sequence.sql ]; then
    if wr d1 execute "$NEW_DB" "${WHERE[@]}" --yes --file "$WORK/sequence.sql" >sequence.log; then
      echo "   sqlite_sequence (AUTOINCREMENT counters) taken"
    else
      SEQUENCE="--no-sequence"
      echo "   note: sqlite_sequence not taken (sequence.log); AUTOINCREMENT tables go on from their highest row (the data is in); the comparison below leaves it out"
    fi
  fi
  took "4. import"
fi

# ---------- 5. Compare: the schema and every table's rows ----------
OUT="$WORK"
if [ -n "$COMPARE_ONLY" ]; then OUT="$WORK/compare-$(date +%s)"; mkdir "$OUT"; SEQUENCE="--with-sequence"; fi
begin "5. every table's rows, old and new"
for side in old new; do
  db="$OLD_DB"; [ "$side" = new ] && db="$NEW_DB"
  q "$db" "$SCHEMA_SQL" "$OUT/$side-schema.json"
  if [ "$side" = old ]; then node "$SQLJS" counts-sql "$OUT/old-schema.json" >"$OUT/count-queries.txt"; fi
  n=0
  files=()
  while IFS= read -r sql; do
    n=$((n + 1))
    q "$db" "$sql" "$OUT/$side-counts-$n.json"
    files+=("$OUT/$side-counts-$n.json")
  done <"$OUT/count-queries.txt"
  node "$SQLJS" summary "$OUT/$side-schema.json" "${files[@]}" >"$OUT/$side.json"
done
if ! node "$SQLJS" compare "$OUT/old.json" "$OUT/new.json"; then fail "the counts differ: don't ship #902"; fi
took "5. compare the rows"

# ---------- 6. The target exported again: the same as the first export ----------
if [ -e "$WORK/export.sql" ]; then
  begin "6. export of $NEW_DB, the same as the first export?"
  export_to "$NEW_DB" "$OUT/export-of-new.sql"
  same_args=()
  [ "$SEQUENCE" = "--no-sequence" ] && same_args=(--no-sequence)
  if ! node "$SQLJS" same-export "$WORK/export.sql" "$OUT/export-of-new.sql" ${same_args[@]+"${same_args[@]}"}; then
    echo "the import isn't the export: don't ship #902" >&2
    timings
    exit 1
  fi
  took "6. re-export and compare"
fi

# ---------- 7. The old database didn't change meanwhile ----------
if [ -z "$COMPARE_ONLY" ]; then
  begin "7. the old database since the export"
  B2=""
  [ -n "$B1" ] && B2="$(bookmark "$OLD_DB" bookmark-b2.json)"
  if [ -n "$B1" ] && [ -n "$B2" ]; then
    echo "$B2" >bookmark-b2.txt
    if [ "$B1" = "$B2" ]; then echo "   B2 = B1: nothing wrote to $OLD_DB"; else fail "B1 $B1 is not B2 $B2: something wrote to the old database: don't ship #902"; fi
  else
    [ -n "$B1" ] && echo "   the bookmark could not be read again: a second export instead"
    export_to "$OLD_DB" "$WORK/export-old-again.sql"
    if node "$SQLJS" same-export "$WORK/export.sql" "$WORK/export-old-again.sql"; then
      echo "   the second export of $OLD_DB is the first: nothing wrote to it"
    else
      fail "the second export of $OLD_DB differs: something wrote to the old database: don't ship #902"
    fi
  fi
  took "7. the old database unchanged"
fi

timings
if [ -n "$REHEARSAL" ] || [ "$MODE" = "local" ]; then
  echo "rehearsal done: $NEW_DB holds the copy (empty it, or keep it as a throwaway)"
elif [ -z "$COMPARE_ONLY" ]; then
  echo "done: ship #902 (the binding to $NEW_DB) now, then turn DB_READ_ONLY off"
else
  echo "the same"
fi
