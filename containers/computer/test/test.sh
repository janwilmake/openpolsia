#!/bin/bash
# In the computer's image, or in the plain one after TOOLS (the first use then
# installs). /t: this folder, /scripts: what the platform puts on a computer
# (scripts.mjs), /in/speech.wav, /out.
set -euo pipefail
export HOME=/root PATH=/tmp/.computer/bin:$PATH DO_NOT_TRACK=1 HYPERFRAMES_NO_TELEMETRY=1 HYPERFRAMES_NO_UPDATE_CHECK=1
mkdir -p /tmp/.computer/bin /work
cp /scripts/* /tmp/.computer/bin/
chmod 755 /tmp/.computer/bin/*
cd /work
took() { local s=$(date +%s.%N); "$@"; echo "== $(awk -v a="$s" -v b="$(date +%s.%N)" 'BEGIN { printf "%.1f", b - a }') s: $1 $2"; }

# As the network's filter does: a certificate of this machine only
mkdir -p /etc/cloudflare/certs /tmp/ca
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=Test filter" -keyout /tmp/ca/ca.key -out /etc/cloudflare/certs/cloudflare-containers-ca.crt 2> /dev/null
openssl req -newkey rsa:2048 -nodes -subj "/CN=localhost" -keyout /tmp/ca/s.key -out /tmp/ca/s.csr 2> /dev/null
openssl x509 -req -in /tmp/ca/s.csr -CA /etc/cloudflare/certs/cloudflare-containers-ca.crt -CAkey /tmp/ca/ca.key -CAcreateserial -days 2 -extfile <(echo "subjectAltName=DNS:localhost") -out /tmp/ca/s.crt 2> /dev/null
# (a / that belongs to another account, as on a real computer: HyperFrames refuses that)
chown 1000:1000 / && chmod 775 /

took bash /tmp/.computer/bin/install.sh words
took bash /tmp/.computer/bin/install.sh animate

ffmpeg -v error -y -f lavfi -i testsrc2=s=1280x720:r=30 -i /in/speech.wav -shortest -pix_fmt yuv420p talk.mp4
took words talk.mp4 --language en
jq -e '[.words[].word | ascii_downcase | gsub("[^a-z]"; "")] | (index("silence") and index("every") and index("word"))' talk.mp4.json
jq -e '.words | length > 10 and all(.[]; .end >= .start) and ([.[].start] | . == sort)' talk.mp4.json
grep -c -- "-->" talk.mp4.srt
cp talk.mp4.json talk.mp4.srt /out/

# Sound that starts 3 seconds after the picture: so do its words
ffmpeg -v error -y -f lavfi -i testsrc2=s=1280x720:r=30:d=14 -itsoffset 3 -i /in/speech.wav -map 0:v -map 1:a -pix_fmt yuv420p late.mp4
words late.mp4 --language en
jq -n -e --slurpfile a talk.mp4.json --slurpfile b late.mp4.json '($b[0].words[0].start - $a[0].words[0].start) as $d | $d > 2.6 and $d < 3.4'

# The first word after a silence, in a room with some noise: at its sound (at 3 s), not early
for l in en nl de; do
  ffmpeg -v error -y -i /in/first-$l.wav -f lavfi -i anoisesrc=a=0.002:c=pink:d=9:seed=1 -filter_complex "[0:a]silenceremove=start_periods=1:start_threshold=-50dB,adelay=3000[a];[a][1:a]amix=2:duration=longest:normalize=0" first-$l.wav
  words first-$l.wav --language $l
  jq -e '.words[0] | "== starts at \(.start): \(.word)", (.start > 2.88 and .start < 3.02)' first-$l.wav.json
done

# In pieces: every number once, in its order, also where two pieces meet
cp /in/count.wav count.wav
took env WORDS_PIECE=40 words count.wav --language en > /out/count.txt
python3 - <<'E'
import json, re
w = json.load(open("count.wav.json"))["words"]
n = [int(x) for x in re.findall(r"station (\d+)", re.sub(r"[^a-z0-9 ]", "", " ".join(x["word"] for x in w).lower()))]
print("== stations heard:", n)
assert n == list(range(21, 61)), n
E

# 25 minutes (only when the workflow is started by hand): how fast, and the most memory
if [ -f /in/long.wav ]; then
  cp /in/long.wav long.wav
  python3 - <<'E'
import resource, subprocess, time
t = time.time()
subprocess.run(["words", "long.wav", "--language", "en"], check=True, stdout=subprocess.DEVNULL)
print("== 25 minutes of speech: %d s, at most %.1f GB of memory" % (time.time() - t, resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss / 1e6))
E
fi

mkdir -p film && cp /t/index.html film/
[ -z "$(find /opt/computer/animate -iname 'gsap*.min.js')" ] || { echo "GSAP is in it"; exit 1; }
! hyperframes publish film 2> /dev/null
took hyperframes render film -f 30 -q draft -w 4 -o /work/film.mp4
ffprobe -v error -show_entries format=duration:stream=width,height -of csv=p=0 film.mp4
cp film.mp4 /out/
[ "$(fc-list | grep -c -i 'gelasio\|Inter')" -ge 4 ]

python3 -c "$(cat /tmp/.computer/bin/look.py)" film.mp4 '{}' > /out/film.jpg
python3 -c "$(cat /tmp/.computer/bin/look.py)" film.mp4 '{"at": [0.15, 0.4, 0.8, 2, 3.2, 3.7, 5, 5.7, 6, 7.5]}' > /out/moments.jpg
python3 -c "$(cat /tmp/.computer/bin/look.py)" talk.mp4 '{"from": 0, "to": 6}' > /out/strip.jpg
# A picture too: a sheet of frames as a jpg
ffmpeg -v error -y -i film.mp4 -vf "fps=2,scale=600:-2,tile=3x6" -frames:v 1 sheet.jpg
python3 -c "$(cat /tmp/.computer/bin/look.py)" sheet.jpg '{}' > /out/sheet.jpg

# Chrome trusts the filter's certificate
mkdir -p site && echo '<p id=x>trusted</p>' > site/index.html
(cd site && node -e 'const f = require("fs"); require("https").createServer({ key: f.readFileSync("/tmp/ca/s.key"), cert: f.readFileSync("/tmp/ca/s.crt") }, (q, r) => r.end(f.readFileSync("index.html"))).listen(8443)' & echo $! > /tmp/site.pid)
sleep 1
/usr/lib/chromium/chromium-headless-shell --no-sandbox --dump-dom https://localhost:8443/ 2> /dev/null | grep -q trusted && echo "== Chrome trusts the filter"
echo "== all good"
