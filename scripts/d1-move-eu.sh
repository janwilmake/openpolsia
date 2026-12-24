#!/usr/bin/env bash
# The platform's D1 to its database in Cloudflare's EU jurisdiction
# (research/eu-region.md step 3): openpolsia-db -> openpolsia-db-eu.
#
#   scripts/d1-move-eu.sh <work-dir>
#   scripts/d1-move-eu.sh <work-dir> --compare-only
#   scripts/d1-move-eu.sh <work-dir> --local <wrangler-config>   (a rehearsal on local D1s)
#
# <work-dir>: a new or empty folder; the export, the import files and the
# counts stay there (nothing is deleted, here or in either database).
#
# The order, in daytime:
#   1. DB_READ_ONLY on:  npx wrangler secret put DB_READ_ONLY --env prod   (value 1)
#      (a new version at once; every write to D1 is refused, reads go on)
#   2. this script: checks the switch (/status.json says "readOnly": true),
#      that openpolsia-db-eu is empty, exports, imports, compares every
#      table's rows; exits non-zero on any difference
#   3. deploy the binding to openpolsia-db-eu (the PR "D1: the platform's
#      database in the EU"), still read-only
#   4. DB_READ_ONLY off: npx wrangler secret delete DB_READ_ONLY --env prod
# If 2 fails: turn the switch off (4); nothing changed for the platform. D1
# runs an import file as one transaction (a failed one leaves the new
# database as it was); after a failed comparison the new database holds the
# copy: empty it by hand before the next try (this script never deletes).
#
# Not between 05:30 and 07:10 UTC: two daily crons (05:40, 07:00) would find
# D1 read-only. Every 15 minutes a cron runs; what it can't write it does on
# its next run.
#
# Prints no secret: wrangler's own links (the export's download link) are
# hidden. Needs: wrangler logged in to the account (or CLOUDFLARE_API_TOKEN),
# node, curl.
set -euo pipefail

usage() { sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
[ $# -ge 1 ] || usage
WORK="$1"
shift
MODE="remote"
CONFIG=""
COMPARE_ONLY=""
while [ $# -gt 0 ]; do
  case "$1" in
    --local) MODE="local"; CONFIG="${2:-}"; [ -n "$CONFIG" ] || usage; shift 2 ;;
    --compare-only) COMPARE_ONLY=1; shift ;;
    *) usage ;;
  esac
done

OLD_DB="openpolsia-db"
NEW_DB="openpolsia-db-eu"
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

mkdir -p "$WORK"
cd "$WORK"
WORK="$(pwd)"
echo "work folder: $WORK ($MODE)"

SCHEMA_SQL="SELECT type, name FROM sqlite_master WHERE type IN ('table', 'index', 'trigger', 'view') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY type, name"

# ---------- 1. The switch is on ----------
if [ "$MODE" = "remote" ] && [ -z "$COMPARE_ONLY" ]; then
  echo "1. DB_READ_ONLY: asking $STATUS_URL"
  on=""
  for i in 1 2 3 4 5 6 7 8 9 10 11 12; do
    if curl -fsS --max-time 10 "$STATUS_URL?ro=$(date +%s)$i" | grep -q '"readOnly":true'; then on=1; break; fi
    sleep 5
  done
  [ -n "$on" ] || { echo "   not read-only: put the secret first (npx wrangler secret put DB_READ_ONLY --env prod, value 1)" >&2; exit 1; }
  echo "   read-only. Waiting 30 s for requests that began before it, and for the Durable Objects' restart"
  sleep 30
  if ! curl -fsS --max-time 10 "$STATUS_URL?ro=$(date +%s)" | grep -q '"readOnly":true'; then echo "   read-only no longer: stopped" >&2; exit 1; fi
elif [ "$MODE" = "local" ]; then
  echo "1. local rehearsal: no switch to check"
fi

if [ -z "$COMPARE_ONLY" ]; then
  # ---------- The new database is empty ----------
  q "$NEW_DB" "$SCHEMA_SQL" new-schema-before.json
  if node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const rows=(Array.isArray(r)?r:[r]).flatMap(x=>x.results||[]);process.exit(rows.length?1:0)' new-schema-before.json; then
    echo "   $NEW_DB is empty"
  else
    echo "$NEW_DB is not empty (see new-schema-before.json): an earlier try? Empty it by hand first; nothing was changed" >&2
    exit 1
  fi
  [ ! -e export.sql ] || { echo "export.sql is already in $WORK: use a new work folder" >&2; exit 1; }

  # ---------- 2. Export ----------
  echo "2. export of $OLD_DB"
  wr d1 export "$OLD_DB" "${WHERE[@]}" --output "$WORK/export.sql"
  [ -s export.sql ] || { echo "the export is empty" >&2; exit 1; }
  echo "   $(wc -c <export.sql | tr -d ' ') bytes"

  # ---------- 3. Import ----------
  echo "3. import into $NEW_DB"
  node "$SQLJS" prepare export.sql "$WORK"
  # (wrangler's whole answer in import.log; here its summary)
  if ! wr d1 execute "$NEW_DB" "${WHERE[@]}" --yes --file "$WORK/import.sql" >import.log; then
    grep -iE "error|✘" import.log | head -20 >&2
    echo "the import failed (import.log): D1 runs it as one transaction, so $NEW_DB is as it was" >&2
    exit 1
  fi
  grep -E "Executed|executed successfully|rows written" import.log | head -5 || true
  if [ -s sequence.sql ]; then
    if wr d1 execute "$NEW_DB" "${WHERE[@]}" --yes --file "$WORK/sequence.sql" >sequence.log; then
      echo "   sqlite_sequence (AUTOINCREMENT counters) taken"
    else
      echo "   note: sqlite_sequence not taken (sequence.log); AUTOINCREMENT tables go on from their highest row (the data is in)"
    fi
  fi
fi

# ---------- 4. Compare ----------
echo "4. every table's rows, old and new"
for side in old new; do
  db="$OLD_DB"; [ "$side" = new ] && db="$NEW_DB"
  q "$db" "$SCHEMA_SQL" "$side-schema.json"
  if [ "$side" = old ]; then node "$SQLJS" counts-sql old-schema.json >count-queries.txt; fi
  n=0
  files=()
  while IFS= read -r sql; do
    n=$((n + 1))
    q "$db" "$sql" "$side-counts-$n.json"
    files+=("$side-counts-$n.json")
  done <count-queries.txt
  node "$SQLJS" summary "$side-schema.json" "${files[@]}" >"$side.json"
done
node "$SQLJS" compare old.json new.json
echo "done: deploy the binding to $NEW_DB now, then turn DB_READ_ONLY off"
