#!/usr/bin/env bash
# OpenPolsia admin API from the terminal (e.g. a Claude Code session).
#
#   scripts/opadmin.sh login             # prints a link; approve it with your passkey
#   scripts/opadmin.sh logout            # revokes the token and deletes it here
#   scripts/opadmin.sh get /admin/api/companies?q=prep
#   scripts/opadmin.sh get /admin/api/company/<id or slug>
#   scripts/opadmin.sh delete /admin/api/eval/company/<id>
#   scripts/opadmin.sh get /admin/api/context/companies?limit=50&after=<id>
#   scripts/opadmin.sh get /admin/api/context/company/<id or slug>
#   scripts/opadmin.sh post /admin/api/context/company/<id> '{"oneLiner":"...","stage":"...","kpis":[...],"profileMarkdown":"..."}'
#       the one-time context pass (context-pass.ts): the companies, one's
#       material, the write (a FIRM.md is never overwritten: 409)
#   scripts/opadmin.sh post /admin/api/company/<id>/stripe/fee-returns '{"mode":"live"}'
#       OpenPolsia's fee on past refunds, 100 charges a call: a dry run that
#       lists what would go back; add "apply":true to return it, and
#       "after":"<next>" for the next page
#
#   scripts/opadmin.sh post /admin/api/orders/close '{"id":"fkor_...","as":"refunded","reason":"..."}'
#       an order in an app that can't end by itself (the seller's Stripe is
#       gone): placed, refunded or free (never charged); moves no money.
#       With a top-up's "id":"pi_...": its unused credit, paid back another
#       way. Someone waiting to delete their account: a legal deadline of
#       one month (research/open-access.md, "When it blocks an account")
#
#   scripts/opadmin.sh logs <company> <app> [production|preview] [--limit <n>] [--json]
#       an app's last log lines (console, exceptions, requests)
#   scripts/opadmin.sh repos-eu [about <company id> | check [<company id>] | transfer [<company id>] | delete-old <file>]
#       EU companies' Git repos outside the EU (research/eu-region.md, "Git
#       repos"): what is left, reads only; about: that company's name and region, and
#       how many domains, payments and other people it has; check: reads each of them, or
#       one company's, and says what a transfer would do or why it can't,
#       changes nothing in a repo; transfer: move them all, or one company's
#       (can run again: one that waits says until when; it also stops old clone
#       links that still work); delete-old: the old
#       copies in the file ("<company id> <copy>" per line), for good, on Jan's yes to that list
#   scripts/opadmin.sh runtimes
#       app versions per runtime in all companies (moves those on insecure or
#       retired runtimes first); a kept runtime with 0 can be retired
#   scripts/opadmin.sh runtime-upgrade <company> <app> [--force] [--path /x ...]
#       an app to the current runtime after its check (GET "/" and each --path
#       answer the same on both runtimes); --force skips the check
#   scripts/opadmin.sh domains-unclaimed                 registrations without a row here
#   CF_SOURCE_TOKEN=... scripts/opadmin.sh copy-dns <domain> [--apply]
#       a zone's records from another account into the registrar account (dry run first)
#   scripts/opadmin.sh import-domain <domain> <company> [app] [--auto-renew on|off]
#       attach a moved-in registration to a company (research/domain-move-runbook.md);
#       --auto-renew: its setting in the source account before the move (needed
#       when Cloudflare says on: a move turns it on)
#   scripts/opadmin.sh close-transfer-in <domain>
#       a move in from another registrar that will never end
#   scripts/opadmin.sh renewal-prices [offset]
#       imported domains whose stored renewal price (or auto-renew) differs
#       from Cloudflare's now, 50 at a time; a report only, nothing changed
#   scripts/opadmin.sh edge-deploy <registrar|platform>
#       (re)deploy the catch-all's edge worker in that Cloudflare account,
#       with the platform's EDGE_FORWARD_SECRET (domain-catchall.ts)
#   scripts/opadmin.sh zone-grant <zone> <company> [--remove] [--force] [--registrar]
#       a zone of ours belongs to that company (catch-all allowed); --force
#       takes a founder's DNS move; an orphaned one keeps its DNS editing
#       (still pending at Cloudflare: a pending move of that company again)
#   scripts/opadmin.sh catchalls                         every catch-all and granted zone
#   scripts/opadmin.sh file-totals check                 each object's file totals against
#       D1's file_object while it exists (frozen since the deploy), else file_total;
#       file_total apart. Prints what to look at, exits 1 if anything is. A
#       difference is fixed by reconcile, never by running the check again
#   scripts/opadmin.sh file-totals backfill              every company's object writes its
#       file count and bytes to D1's file_total now (file-index.ts)
#   scripts/opadmin.sh file-totals reconcile <id> ...    those companies' file index checked
#       against R2 and fixed, any size (pages of 1000 keys), then counted again
#
# <company> is a company id or slug. The token lasts 30 days (or until its email
# leaves ADMIN_EMAILS, or logout) and is kept in
# ~/.openpolsia/admin-token (mode 600). Requests: bearer token and JSON, no
# Origin (src/admin-guard.ts). Every call is in the admin audit log; a look at
# or change to one company also in that company's own activity.
set -euo pipefail
BASE="${OPENPOLSIA_URL:-https://openpolsia.com}"
DIR="$HOME/.openpolsia"
TOKEN_FILE="$DIR/admin-token"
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

# The token's header, for curl's -H @file: as an argument any process on this
# machine could read it (ps)
auth() { printf 'Authorization: Bearer %s\n' "$1"; }

# api METHOD PATH [JSON]: bearer token, JSON body, no Origin
api() {
  local method="$1" path="$2" body="${3:-}" with=()
  # API_TIME: a last line with the seconds it took and the status
  [ -z "${API_TIME:-}" ] || with=(-w '\n%{time_total} %{http_code}')
  if [ "$method" = GET ]; then
    curl -sS ${with[@]+"${with[@]}"} -H @<(auth "$(token)") "$BASE$path"
  else
    curl -sS ${with[@]+"${with[@]}"} -X "$method" -H @<(auth "$(token)") -H 'Content-Type: application/json' -d "${body:-$EMPTY}" "$BASE$path"
  fi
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
  logout)
    [ -f "$TOKEN_FILE" ] || { echo "Not logged in"; exit 0; }
    if curl -sf -o /dev/null -X DELETE -H @<(auth "$(sed -n 1p "$TOKEN_FILE")") -H 'Content-Type: application/json' -d '{}' "$BASE/admin/api/token"; then
      rm -f "$TOKEN_FILE"; echo "Logged out (token revoked)"
    else
      echo "Revoke failed; the token is kept in $TOKEN_FILE so you can try again" >&2; exit 1
    fi ;;
  get)
    curl -s -H @<(auth "$(token)") "$BASE$2" ;;
  post)
    curl -s -X POST -H @<(auth "$(token)") -H 'Content-Type: application/json' -d "${3:-$EMPTY}" "$BASE$2" ;;
  delete)
    curl -s -X DELETE -H @<(auth "$(token)") -H 'Content-Type: application/json' -d "${3:-$EMPTY}" "$BASE$2" ;;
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
  repos-eu)
    # EU_CALLS: a file that gets a line per request (prove-eu-repos.sh): how
    # many calls of a company's object it made, one after the other, how long
    # all of it took, and if every one ended well. check and transfer are one
    # call each; the report is one per company
    eu() {
      local what="$1" out rc=0 from last calls=1 ok=false
      shift
      [ -n "${EU_CALLS:-}" ] || { api "$@"; return; }
      from=$(date +%s)
      out=$(API_TIME=1 api "$@") || rc=$?
      last="${out##*$'\n'}"
      out="${out%$'\n'*}"
      if [ "$what" = report ]; then
        calls=$(echo "$out" | jq -r '.asked? // 0' 2>/dev/null) || calls=0
        ! echo "$out" | jq -e '(.failed | length) == 0 and has("ready")' >/dev/null 2>&1 || ok=true
      else
        # (null: the repo of a check isn't there any more)
        ! echo "$out" | jq -se 'length == 1 and (.[0] == null or (.[0] | type == "object" and (has("error") | not)))' >/dev/null 2>&1 || ok=true
      fi
      [ "$rc" = 0 ] && [ "${last##* }" = 200 ] || ok=false
      jq -cn --arg what "$what" --argjson calls "${calls:-0}" --argjson from "$from" --arg took "${last%% *}" --argjson ok "$ok" '{what: $what, calls: $calls, from: $from, seconds: ($took | tonumber? // 0), ok: $ok}' >> "$EU_CALLS"
      echo "$out"
      return "$rc"
    }
    report() { eu report GET /admin/api/repos-eu; }
    show() {
      echo "$1" | jq -e 'has("ready")' >/dev/null 2>&1 || { echo "Error: $1" >&2; exit 1; }
      echo "$1" | jq -r '(.repos[] | "to move: \(.company) \(.repo)\(if .trash then " (in the trash)" else "" end)"), (.unknown[] | "UNKNOWN, look at it: \(.)"), (.noCompany[] | "company gone: \(.)"), (.failed[] | "NOT REACHED: \(.company) \(.error)"), (.strayInEu[] | "IN THE EU, NO COMPANY HAS IT: \(.)"), (.old[] | "old copy: \(.company) \(.copy)  moved \(.movedAt)" + (if .linksUntil then "; OLD CLONE LINKS MAY STILL READ IT until \(.linksUntil): transfer again" else "" end)), (if .ready then "Ready: no repo of an EU company is outside the EU; old copies: \(.old | length), no link reads them" else "Not ready" end)'
    }
    case "${2:-}" in
      "") show "$(report)" ;;
      about) api GET "/admin/api/repos-eu?company=$(enc "${3:?company id}")" ;;
      check)
        r=$(report)
        echo "$r" | jq -e 'has("ready")' >/dev/null 2>&1 || { echo "Error: $r" >&2; exit 1; }
        echo "$r" | jq -r --arg c "${3:-}" '.repos[] | select($c == "" or .company == $c) | "\(.company) \(.storage)"' | while read -r company storage; do
          # (a large one in several calls: each goes on where the last one stopped)
          for _ in $(seq 200); do
            out=$(eu check POST /admin/api/repos-eu "$(jq -cn --arg c "$company" --arg s "$storage" '{company: $c, do: "check", storage: $s}')" </dev/null)
            far=$(echo "$out" | jq -r '.goesOn? // empty | "x"' 2>/dev/null) || far=
            [ -n "$far" ] || break
            echo "  $storage: $(echo "$out" | jq -r .far)" >&2
          done
          [ -z "$far" ] || { echo "NOT CHECKED $storage: still going on after 200 calls ($(echo "$out" | jq -r .far)); run this again"; continue; }
          echo "$out" | jq -r --arg s "$storage" 'if .cant then "CAN\u0027T MOVE \($s): \(.cant)" elif .repo then "\($s): \(.branches) branches, \(.tags) tags, \(.objects) objects, \((.bytes / 1048576 * 10 | round) / 10) MB, pushes: \(.pushes)" + (if .branches + .tags == 0 then "; EMPTY: no branch or tag, only the old copy keeps what it once had" else "" end) + (if .waits then "; WAITS: \(.waits)" else "" end) else "\($s): \(.error // "not there any more")" end' 2>/dev/null || echo "$storage: NOT CHECKED: $out"
        done ;;
      transfer)
        r=$(report)
        echo "$r" | jq -e 'has("ready")' >/dev/null 2>&1 || { echo "Error: $r" >&2; exit 1; }
        for company in $(echo "$r" | jq -r --arg c "${3:-}" '[.repos[].company, (.old[] | select(.linksUntil) | .company)] | unique[] | select($c == "" or . == $c)'); do
          failed=" "
          for _ in $(seq 1000); do
            out=$(eu transfer POST /admin/api/repos-eu "$(jq -cn --arg c "$company" '{company: $c, do: "transfer"}')")
            # (cut off, e.g. "error code: 1101": the repo in hand is as it was)
            echo "$out" | jq -e .done >/dev/null 2>&1 || { echo "CALL FAILED $company: $out. Its repo stays where it is and works; run this again to go on"; break; }
            echo "$out" | jq -r --arg c "$company" '.done[] | "\($c) " + (if .moved then "moved \(.moved): \(.branches) branches, \(.tags) tags, \(.objects) objects, all the same; pushes: \(.pushes)" + (if .linksUntil then "; OLD CLONE LINKS MAY STILL WORK until \(.linksUntil)" else "" end) elif .goesOn then "goes on with \(.goesOn): \(.far)" elif .waits then "WAITS \(.waits): \(.why)" else "NOT MOVED \(.failed): \(.why)" end)'
            # The ones that failed come last. One fails again, nothing moved, and the one in
            # hand (if any) had its try in this run too: no more to win now
            twice=
            for repo in $(echo "$out" | jq -r '.done[] | .failed // empty'); do
              case "$failed" in *" $repo "*) twice="$repo" ;; *) failed="$failed$repo " ;; esac
            done
            if [ -n "$twice" ] && echo "$out" | jq -e --arg f "$failed" 'all(.done[]; (.moved | not) and (.goesOn == null or (.goesOn as $r | $f | contains(" \($r) "))))' >/dev/null; then
              echo "STOPPED $company: $twice failed twice"
              break
            fi
            # (one moves per call, a large one in several; none did: nothing more to do now)
            echo "$out" | jq -e '.left > 0 and any(.done[]; .moved or .goesOn)' >/dev/null || break
          done
        done
        show "$(report)" ;;
      delete-old)
        [ -f "${3:-}" ] || { echo "Usage: $0 repos-eu delete-old <file with \"<company id> <copy>\" per line>" >&2; exit 1; }
        while read -r company copy; do
          [ -n "$copy" ] || continue
          api POST /admin/api/repos-eu "$(jq -cn --arg c "$company" --arg n "$copy" '{company: $c, do: "delete-old", copies: [$n]}')" </dev/null
          echo
        done < "$3" ;;
      *) echo "Usage: $0 repos-eu [about <company id> | check [<company id>] | transfer [<company id>] | delete-old <file>]" >&2; exit 1 ;;
    esac ;;
  file-totals)
    what="${2:-}"
    case "$what" in
      backfill|check) ;;
      reconcile)
        shift 2
        [ $# -ge 1 ] || { echo "Usage: $0 file-totals reconcile <company id> ..." >&2; exit 1; }
        for company in "$@"; do
          after=""; fixed=0; checked=0
          while :; do
            page=$(api POST /admin/api/file-total/reconcile "$(jq -cn --arg c "$company" --arg a "$after" '{company: $c, after: $a, pages: 20}')")
            echo "$page" | jq -e .company >/dev/null 2>&1 || { echo "Error ($company): $page" >&2; exit 1; }
            fixed=$((fixed + $(echo "$page" | jq .fixed)))
            checked=$((checked + $(echo "$page" | jq .checked)))
            after=$(echo "$page" | jq -r '.next // empty')
            [ -n "$after" ] || break
            echo "  $company: $checked keys so far, $fixed fixed"
          done
          echo "$company: $checked keys, $fixed fixed; kept total off by $(echo "$page" | jq -c '.off // "nothing"')"
        done
        exit 0 ;;
      *) echo "Usage: $0 file-totals check|backfill|reconcile" >&2; exit 1 ;;
    esac
    after=""; companies=0; bad=0; failed=0; same=0; changed=0; tdiff=0; against=""
    while :; do
      page=$(api POST "/admin/api/file-total/$what" "$(jq -cn --arg a "$after" '{after: $a, limit: 90}')")
      echo "$page" | jq -e .companies >/dev/null 2>&1 || { echo "Error: $page" >&2; exit 1; }
      companies=$((companies + $(echo "$page" | jq .companies)))
      failed=$((failed + $(echo "$page" | jq '.failed | length')))
      echo "$page" | jq -r '.failed[] | "not reached: \(.)"'
      if [ "$what" = check ]; then
        against=$(echo "$page" | jq -r .against)
        same=$((same + $(echo "$page" | jq .same)))
        changed=$((changed + $(echo "$page" | jq '.changed | length')))
        bad=$((bad + $(echo "$page" | jq '(.differs | length) + (.countOff | length) + (.notMoved | length)')))
        echo "$page" | jq -r '.differs[] | "differs: \(.company)  object \(.object.files) files \(.object.bytes) B; file_object \(if .fileObject then "\(.fileObject.files) files \(.fileObject.bytes) B" else "none" end); file_total \(if .fileTotal then "\(.fileTotal.files) files \(.fileTotal.bytes) B" else "none" end)\(if .mode then "  (mode \(.mode), redo \(.redo))" else "" end)"'
        echo "$page" | jq -r '.changed[] | "changed since the deploy (file_object no longer follows): \(.company)  object \(.object.files) files \(.object.bytes) B, at \(.at)"'
        echo "$page" | jq -r '.fileTotalDiffers[] | "file_total differs: \(.company)  object \(.object.files)/\(.object.bytes), file_total \(if .fileTotal then "\(.fileTotal.files)/\(.fileTotal.bytes)" else "none" end)"'
        echo "$page" | jq -r '.countOff[] | "kept count off: \(.company)  kept \(.kept.files)/\(.kept.bytes), rows \(.real.files)/\(.real.bytes)"'
        echo "$page" | jq -r '.notMoved[] | "not in do mode: \(.company)  mode \(.mode), redo \(.redo)"'
        tdiff=$((tdiff + $(echo "$page" | jq '.fileTotalDiffers | length')))
      fi
      after=$(echo "$page" | jq -r '.next // empty')
      [ -n "$after" ] || break
    done
    if [ "$what" = check ]; then
      echo "$companies companies, against $against: $same the same, $bad to look at (reconcile them), $changed changed since the deploy, $tdiff with another file_total, $failed not reached"
      [ "$bad" = 0 ] && [ "$failed" = 0 ] && [ "$tdiff" = 0 ] || exit 1
    else
      echo "$companies companies written, $failed not reached"
      [ "$failed" = 0 ] || exit 1
    fi ;;
  runtimes)
    kept=$(api GET /admin/api/runtimes)
    echo "$kept" | jq -r '"current \(.current), baseline \(.baseline), kept: \(.kept | join(" "))" + (if (.insecure | length) > 0 then ", insecure: \(.insecure | keys | join(" "))" else "" end)'
    after=""; total='{}'; moved='{}'; failed=0; companies=0
    while :; do
      page=$(api POST /admin/api/runtimes/count "$(jq -cn --arg a "$after" '{after: $a, limit: 100}')")
      echo "$page" | jq -e .versions >/dev/null 2>&1 || { echo "Error: $page" >&2; exit 1; }
      total=$(jq -cn --argjson t "$total" --argjson p "$(echo "$page" | jq -c .versions)" '$t as $a | reduce ($p | to_entries[]) as $e ($a; .[$e.key] += $e.value)')
      moved=$(jq -cn --argjson t "$moved" --argjson p "$(echo "$page" | jq -c .moved)" '$t as $a | reduce ($p | to_entries[]) as $e ($a; .[$e.key] += $e.value)')
      failed=$((failed + $(echo "$page" | jq '.failed | length')))
      companies=$((companies + $(echo "$page" | jq .companies)))
      after=$(echo "$page" | jq -r '.next // empty')
      [ -n "$after" ] || break
    done
    echo "$companies companies, $failed not reached"
    # A company not reached may still use a runtime: nothing is retirable then
    echo "$kept" | jq -r --argjson t "$total" --argjson f "$failed" '.kept[] as $k | "  \($k)  \($t[$k] // 0) versions" + (if $f == 0 and ($t[$k] // 0) == 0 and $k != .current then "  (can be retired)" else "" end)'
    [ "$failed" = 0 ] || echo "Not every company was reached: run it again before retiring a runtime."
    [ "$moved" = '{}' ] || echo "moved to the current runtime: $moved" ;;
  runtime-upgrade)
    [ $# -ge 3 ] || { echo "Usage: $0 runtime-upgrade <company> <app> [--force] [--path /x ...]" >&2; exit 1; }
    company="$2"; app="$3"; shift 3
    force=false; paths='[]'
    while [ $# -gt 0 ]; do
      case "$1" in
        --force) force=true ;;
        --path) paths=$(jq -cn --argjson p "$paths" --arg x "${2:-/}" '$p + [$x]'); shift ;;
        *) echo "Unknown option $1" >&2; exit 1 ;;
      esac
      shift
    done
    api POST "/admin/api/company/$(enc "$company")/apps/$(enc "$app")/runtime" "$(jq -cn --argjson f "$force" --argjson p "$paths" '{force: $f} + (if ($p | length) > 0 then {paths: $p} else {} end)')" ;;
  domains-unclaimed)
    api GET /admin/api/domains/unclaimed ;;
  copy-dns)
    # The source account's token comes from CF_SOURCE_TOKEN (never an
    # argument: it would stay in the shell history); sent in the body only
    [ -n "${2:-}" ] || { echo "Usage: CF_SOURCE_TOKEN=... $0 copy-dns <domain> [--apply]" >&2; exit 1; }
    [ -n "${CF_SOURCE_TOKEN:-}" ] || { echo "Set CF_SOURCE_TOKEN (the source account's token: Zone Read, DNS Read)" >&2; exit 1; }
    apply=false; [ "${3:-}" = "--apply" ] && apply=true
    api POST /admin/api/domains/copy-dns "$(jq -cn --arg d "$2" --arg t "$CF_SOURCE_TOKEN" --argjson a "$apply" '{domain: $d, sourceToken: $t, apply: $a}')" ;;
  import-domain)
    usage="Usage: $0 import-domain <domain> <company> [app] [--auto-renew on|off]"
    [ $# -ge 3 ] || { echo "$usage" >&2; exit 1; }
    domain="$2"; company="$3"; app=""; renew=""; shift 3
    while [ $# -gt 0 ]; do
      case "$1" in
        --auto-renew) case "${2:-}" in on) renew=true ;; off) renew=false ;; *) echo "$usage" >&2; exit 1 ;; esac; shift 2 ;;
        *) app="$1"; shift ;;
      esac
    done
    api POST /admin/api/domains/import "$(jq -cn --arg d "$domain" --arg c "$company" --arg a "$app" --arg r "$renew" '{domain: $d, company: $c} + (if $a == "" then {} else {app: $a} end) + (if $r == "" then {} else {autoRenew: ($r == "true")} end)')" ;;
  close-transfer-in)
    [ -n "${2:-}" ] || { echo "Usage: $0 close-transfer-in <domain>" >&2; exit 1; }
    api POST /admin/api/domains/transfer-in-close "$(jq -cn --arg d "$2" '{domain: $d}')" ;;
  renewal-prices)
    api GET "/admin/api/domains/renewal-prices?limit=50&offset=$(enc "${2:-0}")" ;;
  edge-deploy)
    case "${2:-}" in registrar|platform) ;; *) echo "Usage: $0 edge-deploy <registrar|platform>" >&2; exit 1 ;; esac
    api POST /admin/api/domains/edge-deploy "$(jq -cn --arg a "$2" '{account: $a}')" ;;
  zone-grant)
    [ $# -ge 3 ] || { echo "Usage: $0 zone-grant <zone> <company> [--remove] [--force] [--registrar]" >&2; exit 1; }
    remove=false; force=false; acct=platform
    for f in "${@:4}"; do case "$f" in --remove) remove=true ;; --force) force=true ;; --registrar) acct=registrar ;; esac; done
    api POST /admin/api/domains/zone-grant "$(jq -cn --arg z "$2" --arg c "$3" --argjson r "$remove" --argjson f "$force" --arg a "$acct" '{zone: $z, company: $c, remove: $r, force: $f, account: $a}')" ;;
  catchalls)
    api GET /admin/api/domains/catchalls ;;
  logout)
    rm -f "$TOKEN_FILE"; echo "Logged out" ;;
  *)
    sed -n 2,38p "$0"; exit 1 ;;
esac
