#!/usr/bin/env bash
# The proof of the Git transfer to the EU on Cloudflare itself, with a
# throwaway EU company, before any other company's (research/eu-region.md,
# "Git repos", step 3). What tests on this machine can't show: the namespace's
# jurisdiction, and what Artifacts really answers.
#
#   scripts/prove-eu-repos.sh fill  <work-dir> <links>             before the release
#   scripts/prove-eu-repos.sh move  <work-dir> <company id>        after it
#   scripts/prove-eu-repos.sh after <work-dir> <company id> <links>
#
# <work-dir>: a new folder; everything stays there. <links>: a file (mode
# 600) with "<repo> <link>" per line, made by the founder's AI: for fill,
# repoPushLink of each repo; for after, a private clone link of small, empty,
# gone and parts. Links are never printed.
#
# fill: first createRepo in that company: a-delete, b-purge, small, empty,
#   gone, parts, and importRepo of any public repo as imported. Then this fills
#   them and keeps a mirror of each. b-purge then goes to the trash (deleteRepo).
#   Two hours later every push link has ended (an hour, and 15 minutes): move.
# move: what Artifacts says of the namespace, of a repo and of one that isn't
#   there; `opadmin.sh repos-eu check`; then the transfer, with a delete and a
#   purge by hand during it. Changes only that company.
# after: clones again and compares with the mirrors: every ref, HEAD, the
#   number of objects, git fsck; the deleted ones are in neither namespace.
# By hand after that, in the same company: createRepo, commitFolder, a push
#   by repoPushLink, importRepo, a public clone, deleteRepo and
#   restoreFromTrash. Then delete the company: `repos-eu` lists nothing of it.
set -euo pipefail
OLD=openpolsia-companies
EU=openpolsia-companies-eu
HERE=$(cd "$(dirname "$0")" && pwd)
usage() { sed -n '7,9p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
fail() { echo "NOT PROVEN: $*" >&2; exit 1; }
link() { awk -v r="$1" '$1 == r { print $2 }' "$LINKS"; }
g() { git -c user.name=Proof -c user.email=proof@example.com -c commit.gpgsign=false "$@"; }
artifacts() { npx wrangler artifacts "$@" --json 2>&1; }

fill() {
  mkdir "$WORK"
  local r d
  for r in a-delete b-purge small empty gone parts; do
    [ -n "$(link "$r")" ] || fail "no link for $r in the file"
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
  for r in small empty gone parts; do git clone -q --mirror "$(link "$r")" "$WORK/before-$r"; done
  echo "Filled. Now deleteRepo b-purge (to the trash), and wait two hours."
}

move() {
  local ns out
  ns=$(artifacts namespaces get "$EU") || fail "the namespace $EU can't be read: $ns"
  echo "$ns" | jq -e '.jurisdiction == "eu"' >/dev/null || fail "the namespace doesn't say it is in the EU: $ns"
  echo "Namespace: in the EU"
  echo "What Artifacts says of a repo (look for the last push and the default branch):"
  artifacts repos get "$COMPANY--small" --namespace "$OLD"
  echo "... and of one that isn't there (an error with a code or \"not found\"; the transfer takes it as gone):"
  if out=$(artifacts repos get "$COMPANY--none" --namespace "$EU"); then fail "a repo that isn't there has an answer: $out"; fi
  echo "$out"
  "$HERE/opadmin.sh" repos-eu check | command grep "$COMPANY--" | tee "$WORK/check"
  command grep -q "$COMPANY--parts: .*pushes: [2-9]" "$WORK/check" || fail "parts should go in more than one push"
  ! command grep -q "MOVE\|WAITS\|NOT CHECKED" "$WORK/check" || fail "not everything can go now"
  echo "Open the page of a-delete at Delete repository with its name typed, and the trash at b-purge."
  echo "Press Delete repository a second or two after you press Enter here, and Delete now of b-purge a second or two after the line \"moved a-delete\"."
  read -r _
  "$HERE/opadmin.sh" repos-eu transfer "$COMPANY" | tee "$WORK/transfer"
  command grep -q "moved a-delete" "$WORK/transfer" && command grep -q "moved b-purge" "$WORK/transfer" || echo "The delete or the purge came before the copy, not during it: that one isn't proven."
  ! command grep "to move: $COMPANY " "$WORK/transfer" || fail "not everything has moved"
  ! command grep "IN THE EU, NO COMPANY HAS IT: eu:$COMPANY--" "$WORK/transfer" || fail "something was left in the EU"
}

after() {
  local r ns out b a
  for r in a-delete b-purge; do
    for ns in "$OLD" "$EU"; do
      if out=$(artifacts repos get "$COMPANY--$r" --namespace "$ns"); then fail "$r is still in $ns"; fi
      echo "$out" | command grep -qi "not.\{0,3\}found" || fail "$r in $ns: no clear answer: $out"
    done
    echo "$r: in neither namespace"
  done
  for r in small empty gone parts; do
    case "$(link "$r")" in */$EU/*) ;; *) fail "the link of $r isn't in the EU namespace" ;; esac
    git clone -q --mirror "$(link "$r")" "$WORK/after-$r"
    b="$WORK/before-$r" a="$WORK/after-$r"
    [ "$(git -C "$b" for-each-ref)" = "$(git -C "$a" for-each-ref)" ] || fail "$r: other refs"
    [ "$(git -C "$b" symbolic-ref HEAD)" = "$(git -C "$a" symbolic-ref HEAD)" ] || fail "$r: another default branch"
    [ "$(git -C "$b" rev-list --all --objects | wc -l)" = "$(git -C "$a" rev-list --all --objects | wc -l)" ] || fail "$r: other objects"
    git -C "$a" fsck --full --strict || fail "$r: git fsck"
    echo "$r: the same, $(git -C "$a" for-each-ref | wc -l | tr -d ' ') refs, $(git -C "$a" rev-list --all --objects | wc -l | tr -d ' ') objects"
  done
  echo "Proven. The rest by hand: see the top of this file."
}

STEP="${1:-}" WORK="${2:-}"
case "$STEP" in
  fill) [ $# = 3 ] || usage; LINKS="$3"; fill ;;
  move) [ $# = 3 ] || usage; COMPANY="$3"; move ;;
  after) [ $# = 4 ] || usage; COMPANY="$3" LINKS="$4"; after ;;
  *) usage ;;
esac
