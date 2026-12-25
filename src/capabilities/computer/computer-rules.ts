import files from "./tools/files.txt";
import hyperframes from "./tools/hyperframes.txt";
import install from "./tools/install.txt";
import npmLock from "./tools/package-lock.txt";
import npm from "./tools/package.txt";
import words from "./tools/words.txt";

// The cloud computer's numbers and scripts (computer.ts). No Cloudflare
// imports: tests and the texts read them.
export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
const GB = 1024 ** 3;

export const COMPUTER_LIMITS = {
  /** Off after this long without a job or a call */
  idleMs: 3 * MIN,
  /** A job stops after this long, unless it asks for less or more (jobMostMs) */
  jobMs: 30 * MIN,
  jobMostMs: 2 * HOUR,
  /** On at a stretch */
  upMs: 6 * HOUR,
  /** On per company in 30 days */
  monthMs: 40 * HOUR,
  /** On at once, and minutes a day, all companies of a region together */
  atOnce: 5,
  dayMinutes: 3000,
  /** Jobs at once on one computer; the others wait */
  jobs: 4,
  queue: 20,
  /** A start counts for at least this long (starting it costs us too) */
  leastMs: MIN,
  /** A company's own computer: minutes held in its wallet at a time */
  holdMs: 10 * MIN,
  /** Bytes out of the computer count as time: they cost us money, not time */
  outMsPerGb: 2 * MIN,
  /** Out of one computer in 24 hours, saving too */
  outDayBytes: 20 * GB,
  /** One file in or out (R2's most for one request) */
  fileBytes: 4_990_000_000,
  /** What is kept while it is off */
  keepBytes: 12 * GB,
  keepMs: 7 * DAY,
  /** Time given back when the computer goes away by itself: per time, and in 30 days */
  backMs: 30 * MIN,
  backMonthMs: 60 * MIN,
  /** What one look or read answers */
  peekBytes: 1024 * 1024
} as const;

/** The most our own work on a computer may take; longer: it hangs. A start and
 *  a save each stay well under the 15 minutes an alarm may run */
export const WAIT = {
  /** One of our short commands */
  short: 30_000,
  /** ... while a call waits for it (useApp waits 15 seconds) */
  call: 8_000,
  /** Reading through all of /work */
  list: 2 * MIN,
  start: 10 * MIN,
  /** /work back on a computer that started */
  restore: 10 * MIN,
  save: 10 * MIN,
  /** ... when all computers are stopped (COMPUTERS_STOP) */
  halt: 2 * MIN,
  /** Off after a job that asked for it: this long after it ended, for one who comes to look */
  off: 25_000
};

export const WORK = "/work";
/** Scripts, exit codes and process ids of the jobs (not kept) */
export const CTL = "/tmp/.computer";
/** Changed when TOOLS changes: a snapshot of the old set isn't used again */
export const TOOLS_VERSION = "1";
export const TOOLS =
  "ca-certificates curl git jq unzip zip file procps bc ffmpeg imagemagick python3 python3-pip python3-venv python3-numpy python3-pil sox fonts-dejavu-core fonts-liberation2 fonts-noto-core fonts-noto-color-emoji fontconfig";

const CA = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
const BUNDLE = "/etc/ssl/certs/ca-certificates.crt";
/** HTTPS goes through our filter, which signs with this machine's own
 *  certificate: every tool must trust it. No value of ours is in here. */
export const JOB_ENV = {
  HOME: "/root",
  LANG: "C.UTF-8",
  DEBIAN_FRONTEND: "noninteractive",
  PIP_BREAK_SYSTEM_PACKAGES: "1",
  SSL_CERT_FILE: BUNDLE,
  REQUESTS_CA_BUNDLE: BUNDLE,
  CURL_CA_BUNDLE: BUNDLE,
  GIT_SSL_CAINFO: BUNDLE,
  NODE_EXTRA_CA_CERTS: CA,
  // No tool tells its maker what is done here
  DO_NOT_TRACK: "1",
  HYPERFRAMES_NO_TELEMETRY: "1",
  HYPERFRAMES_NO_UPDATE_CHECK: "1",
  HF_HUB_DISABLE_TELEMETRY: "1"
};
export const TRUST = `mkdir -p ${WORK}/.jobs ${CTL} && if [ -f ${CA} ]; then mkdir -p /usr/local/share/ca-certificates && cp ${CA} /usr/local/share/ca-certificates/way.crt && update-ca-certificates >/dev/null 2>&1; fi; echo 'Acquire::EnableSrvRecords "false";' > /etc/apt/apt.conf.d/90way 2>/dev/null; true`;

/** What is kept of /work: `list` prints one JSON line per file that is
 *  stored by itself (large) and a last one for all others; `tar` prints those
 *  others as a tar; `tarsize` how long that is. Folders that can be made
 *  again aren't kept. */
export const PACK_PY = `import hashlib, json, os, sys, tarfile
ROOT = "${WORK}"
SKIP = {"node_modules", ".cache", "__pycache__", ".venv", "venv", ".npm"}
BIG = 16 * 1024 * 1024
MAX_FILE, MAX_ALL, MAX_SMALL, MAX_COUNT = ${COMPUTER_LIMITS.fileBytes}, ${COMPUTER_LIMITS.keepBytes}, 2 * 1024 ** 3, 20000
found = []
for d, dirs, files in os.walk(ROOT):
    dirs[:] = [x for x in dirs if x not in SKIP and not os.path.islink(os.path.join(d, x))]
    for f in files:
        p = os.path.join(d, f)
        try:
            s = os.lstat(p)
            p.encode("utf-8")
        except (OSError, UnicodeEncodeError):
            continue
        if os.path.isfile(p) and not os.path.islink(p):
            found.append((s.st_mtime, s.st_size, os.path.relpath(p, ROOT)))
found.sort(key=lambda x: (-x[0], x[2]))
big, small, left_out, total, small_total = [], [], [], 0, 0
for m, n, p in found:
    if n > MAX_FILE or total + n > MAX_ALL or (n < BIG and (small_total + n > MAX_SMALL or len(small) >= MAX_COUNT)):
        left_out.append(p)
        continue
    total += n
    if n >= BIG:
        big.append((m, n, p))
    else:
        small.append((m, n, p))
        small_total += n
small.sort(key=lambda x: x[2])
class Count:
    n = 0
    def write(self, b):
        self.n += len(b)
        return len(b)
    def flush(self):
        pass
def tar(out):
    with tarfile.open(fileobj=out, mode="w|", format=tarfile.PAX_FORMAT) as t:
        for m, n, p in small:
            t.add(os.path.join(ROOT, p), arcname=p, recursive=False)
what = sys.argv[1]
if what == "tar":
    tar(sys.stdout.buffer)
elif what == "tarsize":
    c = Count()
    tar(c)
    print(c.n)
else:
    for m, n, p in big:
        print(json.dumps({"path": p, "size": n, "mtime": m}))
    sign = hashlib.sha256(json.dumps(small).encode()).hexdigest() if small else ""
    print(json.dumps({"small": sign, "count": len(small), "out": left_out[:20], "outCount": len(left_out)}))
`;

/** Commands of ours on every computer, first in a job's PATH (tools/), and
 *  what they install from */
const BIN = `${CTL}/bin`;
/** Our scripts onto the computer: one command, `scripts` as its input */
export const PUT = `python3 -c 'import json, os, sys
for path, text in json.load(sys.stdin).items():
    os.makedirs(os.path.dirname(path), exist_ok=True)
    open(path + ".new", "w").write(text)
    os.chmod(path + ".new", 0o755)
    os.replace(path + ".new", path)' # ${CTL}/pack.py`;
export const SCRIPTS = JSON.stringify({ [`${CTL}/pack.py`]: PACK_PY, [`${BIN}/words`]: words, [`${BIN}/hyperframes`]: hyperframes, [`${BIN}/install.sh`]: install, [`${BIN}/files.txt`]: files, [`${BIN}/package.json`]: npm, [`${BIN}/package-lock.json`]: npmLock });

export const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Starts a job once, whatever is asked twice (exec may fail after the
 *  command began): its own process group, its output in a log that is kept,
 *  its exit code in a file */
export const jobStart = (id: string) =>
  `mkdir ${CTL}/${id}.d 2>/dev/null || exit 0; cd ${WORK} && setsid nohup sh -c 'echo $$ > ${CTL}/${id}.pid; PATH=${BIN}:$PATH bash ${CTL}/${id}.sh > ${WORK}/.jobs/${id}.log 2>&1 < /dev/null; echo $? > ${CTL}/${id}.exit' >/dev/null 2>&1 </dev/null &`;
/** One line per job: its id, its exit code ("-": none yet) and whether it still
 *  runs. That first: one that ends in between has written its code */
export const jobPoll = (ids: string[]) =>
  `for i in ${ids.join(" ")}; do a=0; p=$(cat ${CTL}/$i.pid 2>/dev/null); if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then a=1; fi; x=$(cat ${CTL}/$i.exit 2>/dev/null); echo "$i \${x:--} $a"; done; df -Pk ${WORK} | tail -1 | awk '{print "disk", $4, $5}'`;
/** The whole group (Debian's sh, dash, knows no "--" here: it would stop nothing) */
export const jobKill = (ids: string[]) =>
  `for i in ${ids.join(" ")}; do p=$(cat ${CTL}/$i.pid 2>/dev/null); [ -n "$p" ] && kill -TERM "-$p" 2>/dev/null; done; sleep 1; for i in ${ids.join(" ")}; do p=$(cat ${CTL}/$i.pid 2>/dev/null); [ -n "$p" ] && kill -KILL "-$p" 2>/dev/null; done; true`;

/** The same for a job whose start gave no answer: it doesn't begin after this either */
export const jobDrop = (id: string) => `mkdir ${CTL}/${id}.d 2>/dev/null; ${jobKill([id])}`;

/** A path on the computer, inside /work, or null */
export function workPath(raw: unknown): string | null {
  const s = String(raw ?? "").trim();
  if (!s || s.length > 500 || /[\u0000-\u001f\u007f]/.test(s)) return null;
  const parts: string[] = [];
  for (const p of (s.startsWith("/") ? s : `${WORK}/${s}`).split("/")) {
    if (!p || p === ".") continue;
    if (p === "..") return null;
    parts.push(p);
  }
  const path = "/" + parts.join("/");
  return path.startsWith(WORK + "/") ? path : null;
}

const TYPES: Record<string, string> = { mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", webm: "video/webm", mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/wav", jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif", pdf: "application/pdf", srt: "text/plain; charset=utf-8", txt: "text/plain; charset=utf-8", zip: "application/zip" };
/** By its extension; anything a browser could run is a download */
export const typeOf = (name: string) => TYPES[(/\.([a-z0-9]+)$/i.exec(name)?.[1] || "").toLowerCase()] || "application/octet-stream";
