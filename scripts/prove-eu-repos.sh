#!/usr/bin/env bash
# The proof of the Git transfer to the EU on Cloudflare itself, with a
# throwaway EU company, before any other company's (research/eu-region.md,
# "Git repos", step 3). What tests on this machine can't show: the namespace's
# jurisdiction, and what Artifacts really answers.
#
#   scripts/prove-eu-repos.sh fill  <work-dir> <company id> <links> before the release
#   scripts/prove-eu-repos.sh move  <work-dir> <company id> <links> after it
#   scripts/prove-eu-repos.sh after <work-dir> <company id> <links>
#
# <work-dir>: a new folder; everything stays there. <links>: a file (mode
# 600) with "<repo> <link>" per line, made by the founder's AI: for fill,
# repoPushLink of each repo; for move, a private clone link of small made just
# before (it must stop); for after, a new private clone link of small, parts
# and large, and repoPushLink of empty and gone (a repo without commits has no
# clone link). Links are never printed.
#
# move, the only step that changes a company itself, first asks what it is, and
# stops unless it is in the EU, has no domain, no payments and nobody else in
# it, and you type its name. (fill comes before the release that can answer
# this: it only pushes, without force, by links of that company's repos.)
#
# fill: first createRepo in that company: a-delete, b-purge, small, empty,
#   gone, parts, large, and importRepo of any public repo as imported. Then this fills
#   them and keeps a mirror of each. b-purge then goes to the trash (deleteRepo).
#   Two hours later every push link has ended (an hour, and 15 minutes): move.
# move: what Artifacts says of the namespace, of a repo and of one that isn't
#   there; `opadmin.sh repos-eu check` of that company; then its transfer,
#   with a delete by hand during it (a-delete); b-purge moves in the trash (a
#   purge during a copy: only scripts/repo-import-test.ts). Changes only that
#   company.
#   The clone link from before works until then, and not after it.
#   Then how each call ended and how long it took, or its CPU time when that
#   was 25 s or more (large is near the limits in repos.ts, of the content
#   that takes the most, and goes in several calls), and per repo: done,
#   failed or not tried. Can run again: only what is left moves. Without the delete by hand a-delete just moves.
#   What wasn't shown is kept in <work-dir>/not-live, and after ends with it.
# after: clones again and compares with the mirrors: every ref, HEAD, each
#   object's id, git fsck; only after a move that ended well; the deleted
#   ones are in neither namespace (first restoreFromTrash b-purge, and delete it for good on its page).
# By hand after that, in the same company: createRepo, commitFolder, a push
#   by repoPushLink, importRepo, a public clone, deleteRepo and
#   restoreFromTrash. Then delete the company: `repos-eu` lists nothing of it.
set -euo pipefail
OLD=openpolsia-companies
EU=openpolsia-companies-eu
WORKER=openpolsia-prod
MAX_CALL="${MAX_CALL:-25}"
HERE=$(cd "$(dirname "$0")" && pwd)
usage() { sed -n '7,9p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
fail() { echo "NOT PROVEN: $*" >&2; exit 1; }
reads() { GIT_TERMINAL_PROMPT=0 git -c credential.helper= ls-remote "$(link "$1")"; }
link() { awk -v r="$1" '$1 == r { print $2 }' "$LINKS"; }
g() { git -c user.name=Proof -c user.email=proof@example.com -c commit.gpgsign=false "$@"; }
# "not found", not "ENOTFOUND" (a name that didn't resolve)
not_found() { command grep -qiE '(^|[^a-z])not.{0,3}found'; }
artifacts() { npx wrangler artifacts "$@" --json 2>&1; }

# Only a company that is clearly the throwaway
throwaway() {
  local facts name typed
  facts=$("$HERE/opadmin.sh" repos-eu about "$COMPANY")
  echo "$facts" | jq -e '.region == "eu" and .domains == 0 and .payments == 0 and .people == 0' >/dev/null 2>&1 || fail "not a throwaway EU company (no domain, payments or other people): $facts"
  name=$(echo "$facts" | jq -r .name)
  echo "This changes the company \"$name\". Type its name to go on:"
  read -r typed
  [ "$typed" = "$name" ] || fail "that isn't its name; nothing was done"
}
# The link of a repo of that company, or stop
own_link() {
  case "$(link "$1")" in *"/$COMPANY--$1"*) ;; *) fail "the file has no link of $1 in this company" ;; esac
}

# One line per repo that was to move: done, failed (why) or not tried
# $1: what check said, $2: what transfer said
outcomes() {
  local r line
  sed -n "s/^$COMPANY--\\([^:]*\\): .*/\\1/p" "$1" | while read -r r; do
    if command grep -q "^$COMPANY moved $r:" "$2"; then echo "done       $r"
    elif line=$(command grep -E "^$COMPANY (NOT MOVED|WAITS) $r:" "$2" | tail -1) && [ -n "$line" ]; then echo "FAILED     $r: ${line#*: }"
    elif [ "$(sed -n "s/^$COMPANY goes on with \\([^:]*\\): .*/\\1/p" "$2" | tail -1)" = "$r" ]; then echo "FAILED     $r: stopped half-way, $(command grep "^$COMPANY goes on with $r:" "$2" | tail -1 | sed 's/^[^:]*: //')"
    else echo "not tried  $r"; fi
  done
  # (a call that stopped says no name; with no FAILED above, it was at the start of one "not tried")
  command grep "^CALL FAILED $COMPANY" "$2" || true
}
# What this proof couldn't show; after names it all in its last line
not_live() {
  echo "NOT PROVEN LIVE: $*"
  command grep -qxF -- "$*" "$WORK/not-live" 2>/dev/null || echo "$*" >> "$WORK/not-live"
}
# How each request's calls ended, and that none came near its 30 seconds of
# CPU. A call can't use more CPU than the time it takes, and the calls of a
# request run one after the other, so one that was done within MAX_CALL seconds,
# waiting included, is proven. A longer one needs its CPU time from the tail
# (which shows a call minutes later, or never): what is left of the request
# without the calls it showed must be under MAX_CALL, as nothing else ran.
calls_ended() {
  local _ judged
  for _ in $(seq "${TAIL_ROUNDS:-24}"); do
    judged=$(jq -nc --slurpfile calls "$WORK/calls" --slurpfile cpu "$WORK/cpu" --argjson max "$MAX_CALL" '$calls[] | . as $c
      | [$cpu[] | select(.at / 1000 >= $c.from and (.at + .wallTime) / 1000 <= $c.from + $c.seconds + 1)] as $seen
      | . + {cpu: [$seen[].cpuTime], open: (.seconds >= $max and .seconds - ([$seen[].wallTime] | add // 0) / 1000 >= $max)}')
    echo "$judged" | jq -se 'any(.[]; .open)' >/dev/null || break
    sleep "${TAIL_WAIT:-10}"
  done
  echo "How each request ended (a call gets 30 s of CPU, and can't use more than the time it takes):"
  echo "$judged" | jq -r '"\(if .ok then "ok    " else "ERROR " end) \(.what), \(.calls) call\(if .calls == 1 then "" else "s" end): \(.seconds) s" + (if .cpu != [] then ", CPU seen: \(.cpu | map(tostring) | join(", ")) ms" else "" end) + (if .open then "  CPU NOT KNOWN" else "" end)'
  jq -r 'select(.outcome != "ok") | "\(.outcome) \(.cpuTime) \(.why // "")"' "$WORK/cpu"
  [ -n "$judged" ] || fail "no call was counted"
  echo "$judged" | jq -se 'all(.[]; .ok)' >/dev/null || fail "a call ended in an error"
  jq -se --argjson max "$MAX_CALL" 'all(.[]; .outcome == "ok" and .cpuTime < $max * 1000)' "$WORK/cpu" >/dev/null || fail "a call stopped, or came near its 30 seconds of CPU: lower CALL_LIMITS in repos.ts first"
  ! echo "$judged" | jq -se 'any(.[]; .open)' >/dev/null || fail "a call took $MAX_CALL s or more and the tail didn't show its CPU time: look it up in the object's analytics at Cloudflare"
}

fill() {
  local r d
  for r in a-delete b-purge small empty gone parts large; do own_link "$r"; done
  mkdir "$WORK"
  for r in a-delete b-purge small empty gone parts large; do
    d="$WORK/$r"
    git init -q -b main "$d"
    git -C "$d" remote add origin "$(link "$r")"
  done
  # Large enough that the copy takes a while; no file over 32 MB
  for r in a-delete b-purge; do
    d="$WORK/$r"
    head -c 26000000 /dev/urandom > "$d/one.bin"
    head -c 26000000 /dev/urandom > "$d/two.bin"
    g -C "$d" add -A && g -C "$d" commit -qm "Large" && git -C "$d" push -q origin main
  done
  d="$WORK/small"
  for i in 1 2 3 4 5; do echo "$i" > "$d/f"; g -C "$d" add -A; g -C "$d" commit -qm "Commit $i"; done
  git -C "$d" tag light HEAD~2
  g -C "$d" tag -a v1 -m "One"
  git -C "$d" checkout -qb side HEAD~3
  echo x > "$d/x"; g -C "$d" add -A; g -C "$d" commit -qm "Side"
  git -C "$d" push -q origin main side light v1
  # Every branch deleted again
  d="$WORK/gone"
  echo x > "$d/x"; g -C "$d" add -A; g -C "$d" commit -qm "Gone"
  git -C "$d" push -q origin main
  git -C "$d" push -q origin --delete main || echo "gone: Artifacts keeps the last branch"
  # More objects than one push takes: only goes in parts
  d="$WORK/parts"
  for i in 1 2 3; do
    mkdir "$d/$i"
    (cd "$d/$i" && awk -v p="$i" 'BEGIN { for (n = 0; n < 25000; n++) { f = n ".txt"; print p "-" n > f; close(f) } }')
    g -C "$d" add -A; g -C "$d" commit -qm "Part $i"; git -C "$d" push -q origin main
  done
  # Near the 200 MB a transfer takes; hex, as each byte of it has a code to read
  d="$WORK/large"
  for i in 1 2 3 4; do
    for r in 1 2 3; do head -c 13000000 /dev/urandom | xxd -p > "$d/$i-$r.txt"; done
    g -C "$d" add -A; g -C "$d" commit -qm "Part $i"; git -C "$d" push -q origin main
  done
  for r in small empty gone parts large; do git clone -q --mirror "$(link "$r")" "$WORK/before-$r"; done
  echo "Filled. Now deleteRepo b-purge (to the trash), and wait two hours."
}

move() {
  local ns out
  # Only a move that ends well writes it; after asks for it
  : > "$WORK/moved"
  ns=$(artifacts namespaces get "$EU") || fail "the namespace $EU can't be read: $ns"
  echo "$ns" | jq -e '.jurisdiction == "eu"' >/dev/null || fail "the namespace doesn't say it is in the EU: $ns"
  echo "Namespace: in the EU"
  echo "What Artifacts says of a repo (look for the last push and the default branch):"
  artifacts repos get "$COMPANY--small" --namespace "$OLD"
  own_link small
  case "$(link small)" in */"$OLD"/*) ;; *) fail "the link of small isn't of the old namespace" ;; esac
  reads small >/dev/null 2>&1 || fail "the clone link of small doesn't work before the transfer, so it proves nothing"
  echo "... and of one that isn't there (an error with a code or \"not found\"; the transfer takes it as gone):"
  if out=$(artifacts repos get "$COMPANY--none" --namespace "$EU"); then fail "a repo that isn't there has an answer: $out"; fi
  echo "$out"
  echo "$out" | not_found || fail "no clear answer for a repo that isn't there"
  # The CPU time of the company's calls; of the rest that passes by nothing is kept
  npx wrangler tail "$WORKER" --format json 2>"$WORK/tail-errors" > >(jq -c --unbuffered 'select(.event.rpcMethod? == "reposToEu") | {at: .eventTimestamp, outcome, cpuTime, wallTime, why: ([.exceptions[]?.message] | join("; "))}' > "$WORK/cpu") &
  TAIL=$!
  trap 'kill "$TAIL" 2>/dev/null || true' EXIT
  sleep "${TAIL_START:-15}"
  # (of this run: what an earlier one couldn't show stays in not-live)
  : > "$WORK/calls"
  export EU_CALLS="$WORK/calls"
  "$HERE/opadmin.sh" repos-eu check "$COMPANY" | tee "$WORK/check"
  command grep -q "$COMPANY--parts: .*pushes: [2-9]" "$WORK/check" || fail "parts should go in more than one push"
  command grep -q "$COMPANY--large: .* objects" "$WORK/check" || fail "large can't be read in one call"
  ! command grep -q "MOVE\|WAITS\|NOT CHECKED" "$WORK/check" || fail "not everything can go now"
  if command grep -q "^$COMPANY--a-delete:" "$WORK/check"; then
    echo "Open the page of a-delete at Settings, Delete repository, with its name typed."
    echo "Press Enter here, count to five, then press Delete this repository. b-purge moves in the trash; nothing to press."
    echo "Or only press Enter: then a delete during the copy isn't proven live (scripts/repo-import-test.ts has it)."
    read -r _
  fi
  "$HERE/opadmin.sh" repos-eu transfer "$COMPANY" | tee "$WORK/transfer"
  echo
  outcomes "$WORK/check" "$WORK/transfer"
  if command grep -q "^$COMPANY--a-delete:" "$WORK/check" && ! command grep -qE "^$COMPANY (moved|NOT MOVED|WAITS|goes on with) a-delete:|^to move: $COMPANY a-delete( |$)" "$WORK/transfer"; then
    echo "The delete of a-delete came before its copy, not during it."
    not_live "a delete during a copy"
  fi
  echo
  calls_ended
  command grep -q "CALL FAILED" "$WORK/transfer" && fail "a call stopped: see how the calls ended above. Its repo is where it was"
  ! command grep "to move: $COMPANY " "$WORK/transfer" || fail "not everything has moved"
  ! command grep "IN THE EU, NO COMPANY HAS IT: eu:$COMPANY--" "$WORK/transfer" || fail "something was left in the EU"
  ! command grep "OLD CLONE LINKS" "$WORK/transfer" || fail "old clone links may still work"
  # Refused, not only unreachable
  if out=$(reads small 2>&1); then fail "the old clone link of small still reads the old copy"; fi
  echo "$out" | command grep -qiE "40[134]|authentication|not found|denied|terminal prompts" || fail "no clear refusal of the old clone link"
  echo "The old clone link of small: refused"
  date -u +%Y-%m-%dT%H:%M:%SZ > "$WORK/moved"
  echo "move: proven. Now after."
}

after() {
  local r ns out b a
  [ -s "$WORK/moved" ] || fail "move didn't run here, or didn't end well"
  for r in a-delete b-purge; do
    # Moved and never deleted for good: nothing to see here
    if artifacts repos get "$COMPANY--$r" --namespace "$EU" >/dev/null; then
      echo "$r: in the EU, not deleted"
      if [ "$r" = a-delete ]; then not_live "a delete during a copy"; else not_live "a purge after the transfer"; fi
      continue
    fi
    for ns in "$OLD" "$EU"; do
      if out=$(artifacts repos get "$COMPANY--$r" --namespace "$ns"); then fail "$r is still in $ns"; fi
      echo "$out" | not_found || fail "$r in $ns: no clear answer: $out"
    done
    echo "$r: in neither namespace"
  done
  for r in small empty gone parts large; do
    own_link "$r"
    case "$(link "$r")" in */$EU/*) ;; *) fail "the link of $r isn't in the EU namespace" ;; esac
    git clone -q --mirror "$(link "$r")" "$WORK/after-$r"
    b="$WORK/before-$r" a="$WORK/after-$r"
    [ "$(git -C "$b" for-each-ref)" = "$(git -C "$a" for-each-ref)" ] || fail "$r: other refs"
    [ "$(git -C "$b" symbolic-ref HEAD)" = "$(git -C "$a" symbolic-ref HEAD)" ] || fail "$r: another default branch"
    git -C "$b" rev-list --all --objects --no-object-names | sort > "$WORK/objects-before" || fail "$r: its objects can't be listed (before)"
    git -C "$a" rev-list --all --objects --no-object-names | sort > "$WORK/objects-after" || fail "$r: its objects can't be listed (after)"
    cmp -s "$WORK/objects-before" "$WORK/objects-after" || fail "$r: other objects"
    git -C "$a" fsck --full --strict || fail "$r: git fsck"
    echo "$r: the same, $(git -C "$a" for-each-ref | wc -l | tr -d ' ') refs, $(git -C "$a" rev-list --all --objects | wc -l | tr -d ' ') objects"
  done
  echo "The rest by hand: see the top of this file."
  if [ -s "$WORK/not-live" ]; then
    echo "The copies are the same. NOT PROVEN LIVE: $(awk 'NR > 1 { printf "; " } { printf "%s", $0 }' "$WORK/not-live")"
  else
    echo "Proven."
  fi
}

STEP="${1:-}" WORK="${2:-}"
case "$STEP" in
  fill) [ $# = 4 ] || usage; COMPANY="$3" LINKS="$4"; fill ;;
  move) [ $# = 4 ] || usage; COMPANY="$3" LINKS="$4"; throwaway; move ;;
  after) [ $# = 4 ] || usage; COMPANY="$3" LINKS="$4"; after ;;
  *) usage ;;
esac
