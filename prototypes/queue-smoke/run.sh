#!/usr/bin/env bash
# Retry and dead-letter smoke test on production (research/queues.md):
# deploys this folder as a preview app, sends one message of each kind,
# waits 40 s, checks every message's deliveries against what Cloudflare
# Queues does, prints the app's queue log lines, then deletes the app
# (KEEP=1 keeps it). COMPANY=<id or slug> prototypes/queue-smoke/run.sh
set -euo pipefail
DIR=$(cd "$(dirname "$0")" && pwd)
COMPANY=${COMPANY:-firmkit}
APP=${APP:-qsmoke}
RUN=${RUN:-s$(date +%s)}
KEEP=${KEEP:-0}

op() { agent-codemode call openpolsia "$1" --json "$2" --text; }
js() { python3 -c 'import json,sys; print(json.dumps(dict(zip(sys.argv[1::2], sys.argv[2::2]))))' "$@"; }

for f in wrangler.toml index.js; do
  op writeFile "$(python3 -c 'import json,sys; print(json.dumps({"company": sys.argv[1], "title": sys.argv[2], "content": open(sys.argv[3]).read()}))' "$COMPANY" "apps/$APP/$f" "$DIR/$f")" >/dev/null
done
U=$(op deployApp "$(js company "$COMPANY" name "$APP")" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d.get("previewUrl") or sys.exit("deploy failed: " + json.dumps(d)[:500]))')
echo "app $APP (preview), run $RUN"
curl -s "$U/send?run=$RUN"; echo
sleep 40
curl -s "$U/log?run=$RUN" | python3 -c '
import json, sys
rows = json.load(sys.stdin)
by = {}
for r in rows: by.setdefault((r["queue"], r["kind"]), []).append(r)
t0 = min(r["ts"] for r in rows) if rows else 0
for k in sorted(by):
    rs = by[k]
    print("%-10s %-6s attempts %-10s at +s %s" % (k[0], k[1], [r["attempts"] for r in rs], [round((r["at"] - t0) / 1000, 1) for r in rs]))
want = {("smoke", "ok"): [1], ("smoke", "once"): [1, 2], ("smoke", "delay"): [1, 2], ("smoke", "fail"): [1, 2, 3], ("smoke", "throw"): [1, 2, 3], ("smoke-dlq", "fail"): [1], ("smoke-dlq", "throw"): [1]}
bad = [k for k in want if [r["attempts"] for r in by.get(k, [])] != want[k]] + [k for k in by if k not in want]
d = by.get(("smoke", "delay"), [])
if len(d) == 2 and d[1]["at"] - d[0]["at"] < 4000: bad.append("delay under 4 s")
f = by.get(("smoke", "fail"), [])
if len(f) == 3 and min(f[i + 1]["at"] - f[i]["at"] for i in range(2)) < 2000: bad.append("retry_delay under 2 s")
for q in ("fail", "throw"):
    a, b = by.get(("smoke", q), []), by.get(("smoke-dlq", q), [])
    if a and b and (b[0]["ts"] != a[0]["ts"]): bad.append(q + ": dead letter kept its first timestamp")
print("OK" if not bad else "FAILED: %s" % bad)
'
op appLogs "$(js company "$COMPANY" app "$APP" env preview)" | python3 -c '
import json, sys
for l in json.load(sys.stdin).get("lines", "").splitlines():
    if "queue " in l: print(" ", l[:300])
' || true
if [ "$KEEP" != 1 ]; then op deleteApp "$(js company "$COMPANY" name "$APP")" >/dev/null && echo "deleted $APP (in the trash 7 days)"; fi
