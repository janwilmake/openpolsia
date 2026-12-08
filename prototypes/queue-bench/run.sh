#!/usr/bin/env bash
# The queue shard curve on production (research/queues.md "Shards"): deploys
# this folder as a preview app, sends RATE messages a second to queue Q for
# SECS seconds, prints every 10 s the messages delivered a second and the
# queue's width (shard 0's qmeta), waits for the backlog to drain, prints
# the totals and the app's cost, then deletes the app (KEEP=1 keeps it).
#
#   COMPANY=firmkit RATE=500 SECS=120 Q=q10s prototypes/queue-bench/run.sh
#
# Needs agent-codemode (npm i -g agent-codemode) signed in to openpolsia
# (claude mcp login openpolsia). Q: q10 / q10s (batch 10, 5 s) or q100 /
# q100s (batch 100, 1 s); the "s" handlers wait 50 ms. One object did
# ~100/s on q10s, ~250/s on q10, ~1,000/s on q100s, ~2,000/s on q100.
# Cost: about $3.5 per million messages (500/s for 120 s: ~$0.20). An app
# name in the trash can't be used again for 7 days: APP=qcurve2 then.
set -euo pipefail
DIR=$(cd "$(dirname "$0")" && pwd)
COMPANY=${COMPANY:-firmkit}
APP=${APP:-qcurve}
Q=${Q:-q10s}
RATE=${RATE:-500}
SECS=${SECS:-120}
RUN=${RUN:-c$(date +%s)}
KEEP=${KEEP:-0}

op() { agent-codemode call openpolsia "$1" --json "$2" --text; }
js() { python3 -c 'import json,sys; print(json.dumps(dict(zip(sys.argv[1::2], sys.argv[2::2]))))' "$@"; }

for f in wrangler.toml index.js; do
  op writeFile "$(python3 -c 'import json,sys; print(json.dumps({"company": sys.argv[1], "title": sys.argv[2], "content": open(sys.argv[3]).read()}))' "$COMPANY" "apps/$APP/$f" "$DIR/$f")" >/dev/null
done
U=$(op deployApp "$(js company "$COMPANY" name "$APP")" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d.get("previewUrl") or sys.exit("deploy failed: " + json.dumps(d)[:500]))')
echo "app $APP (preview), queue $Q, $RATE/s for ${SECS}s, run $RUN"

width() {
  op queryAppDb "$(js company "$COMPANY" app "$APP" env preview className __Queue objectName "$Q" sql "SELECT width FROM qmeta")" 2>/dev/null |
    python3 -c 'import json,sys
try: print(json.load(sys.stdin)["rows"][0]["width"])
except Exception: print(1)'
}
rate() { # delivered a second over the last 10 s
  curl -s "$U/curve?run=$RUN" | python3 -c 'import json,sys,time
c=json.load(sys.stdin); now=int(time.time())
print(round(sum(n for s,n in c if now-11 <= s < now-1)/10))'
}

curl -s "$U/send?q=$Q&n=1&run=warm" >/dev/null
start=$(date +%s)
echo "  t(s)  sent/s  delivered/s  width"
next=$start
while [ $(( $(date +%s) - start )) -lt "$SECS" ]; do
  curl -s -o /dev/null "$U/send?q=$Q&n=$RATE&run=$RUN&p=10" &
  next=$((next + 1))
  t=$(( $(date +%s) - start ))
  if [ $((t % 10)) -eq 0 ] && [ "$t" -gt 0 ]; then printf "%6d  %6d  %11s  %5s\n" "$t" "$RATE" "$(rate)" "$(width)"; fi
  while [ "$(date +%s)" -lt "$next" ]; do sleep 0.1; done
done
wait
echo "sending stopped; draining"
for _ in $(seq 1 60); do
  t=$(( $(date +%s) - start ))
  s=$(curl -s "$U/stats?run=$RUN")
  printf "%6d  %6d  %11s  %5s  (%s of %s delivered)\n" "$t" 0 "$(rate)" "$(width)" "$(echo "$s" | python3 -c 'import json,sys; print(json.load(sys.stdin)["delivered"])')" "$(echo "$s" | python3 -c 'import json,sys; print(json.load(sys.stdin)["sent"])')"
  echo "$s" | python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if d["delivered"] >= d["sent"] else 1)' && break
  sleep 10
done
curl -s "$U/stats?run=$RUN" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(json.dumps({k: d[k] for k in ("sent","sendErrors","sendErr","sendRate","delivered","deliverRate","peakPerSec","drainSeconds","p50","p95","p99")}, indent=1))'
op appUsage "$(js company "$COMPANY")" | APP="$APP" python3 -c 'import json,sys,os; d=json.load(sys.stdin); print("app cost this month:", [a["cost"] for a in d["apps"] if a["app"] == os.environ["APP"]])' || true
if [ "$KEEP" != 1 ]; then op deleteApp "$(js company "$COMPANY" name "$APP")" >/dev/null && echo "deleted $APP (in the trash 7 days)"; fi
