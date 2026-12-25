// What the cloud computer does (computer.ts has the shape and the rules):
// who may use it, a result by its link, the way out, and the object's work.
// In the Worker's second part: only a computer in use loads it.
import { companyRegion, inRegion, type CompanyRegion } from "../../platform/company-region";
import { BOX_IMAGE, aptInstall, boxIn, boxOf, boxOut, boxSh, type Box } from "../../platform/container";
import { onPlatformDomain, onSitesDomain } from "../../platform/hosts";
import { outsideEuRefusal } from "../../platform/outside-eu";
import { hostBlockReason } from "../../platform/net-guard";
import { COMPUTER_FOLDER } from "../../platform/region-files";
import { selfFetch } from "../../platform/self-fetch";
import type { Env } from "../../platform/types";
import { readCaller } from "../hosting/app-open-token";
import type { AppComputerProps, Answer, Who } from "./computer";
import { BOX_IDLE_MS, COMPUTER_LIMITS as L, CTL, DAY, JOB_ENV, PACK_PY, TOOLS, TOOLS_VERSION, TRUST, WORK, jobKill, jobPoll, jobStart, shq, typeOf, workPath } from "./computer-rules";

// ---------- The app's binding ----------

/** The one app that gets it: this name, in our company ComputerPlease (by its
 *  id: a slug or a name can become someone else's) */
export const COMPUTER_APP = "computer";
export const COMPUTER_COMPANY = "5dcae258-743c-47a4-8fae-a8fb1a803d3c";
/** May it be open to other owners' companies ("computer": "open")? Not before
 *  Cloudflare says in writing that others may pay for a container's time
 *  (research/cloud-computer.md). Opening takes this change and the app's */
export const COMPUTER_MAY_OPEN: boolean = false;
export const COMPUTER_CLOSED = `"computer": "open" isn't allowed yet: only "owner" (the companies of this app's own owner).`;
export const COMPUTER_ONLY = `"computer" (a cloud computer) is only for the platform's own app "${COMPUTER_APP}".`;

const ownerOf = (db: D1Database, companyId: string) =>
  db.prepare(`SELECT c.user_id AS id, u.email AS email FROM company c JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`).bind(companyId).first<{ id: string; email: string | null }>();

/** May this app have the binding? Asked at the deploy and again at every call */
export const computerAllowed = (companyId: string, app: string): boolean => app === COMPUTER_APP && companyId === COMPUTER_COMPANY;

const OPS = ["account", "grant", "run", "jobs", "stop", "peek", "write", "get", "save", "link", "off"] as const;
type Op = (typeof OPS)[number];
const no = (code: string, error: string): Answer => ({ error, code });

/** One call to the caller's computer. `own` in the answer: a company of
 *  the app's own owner (what it never pays for; the app decides). */
export async function computerCall(env: Env, p: AppComputerProps, who: Who, op: string, args: Record<string, unknown> = {}): Promise<Answer> {
  try {
    if (!OPS.includes(op as Op)) return no("bad", "Unknown.");
    if (!computerAllowed(p.companyId, p.app)) return no("no", COMPUTER_ONLY);
    const caller = who === "own" ? p.companyId : (await readCaller(env, who.token, { host: who.host, method: who.method, path: who.path, target: { companyId: p.companyId, app: p.app } }))?.companyId;
    if (!caller) return no("who", "Call this app with useApp, as a company: it needs to know whose computer it is.");
    const [mine, theirs] = await Promise.all([ownerOf(env.DB, p.companyId), ownerOf(env.DB, caller)]);
    const own = !!mine && mine.id === theirs?.id;
    if (!theirs || (!own && p.access !== "open")) return no("no", "This app isn't open to other companies yet.");
    if (!env.COMPUTERS || (env as { LOCAL_DEV?: string }).LOCAL_DEV) return no("no", "There are no computers on this server.");
    // What the app will send to an AI model (`ai`: the sound for captions) is
    // the caller's. The hold of the app's env.AI asks the app's own company
    // (apps.ts aiHold), which can't say yes for another one
    const outside = args.ai ? await outsideEuRefusal(env.DB, caller, "ai") : null;
    if (outside) return no("no", outside);
    const ns = inRegion(env.COMPUTERS, await companyRegion(env, caller));
    const stub = ns.get(ns.idFromName(`${p.companyId}:${p.app}:${p.env}:${caller}`)) as unknown as ComputerWork;
    return { ...(await stub.op(caller, op as Op, args)), own };
  } catch (e) {
    console.error("computer", op, String((e as Error)?.message || e).slice(0, 200));
    return no("failed", "Something went wrong on our side. Try again in a minute.");
  }
}

/** A result by its link (op "link"), for anyone who has it: a range too, so a video plays */
export async function computerFile(env: Env, p: AppComputerProps, token: string, range?: string | null): Promise<Response> {
  const none = () => new Response("This link doesn't work (any more).", { status: 404 });
  const m = /^([de])([0-9a-f]{64})([0-9a-f]{32})$/.exec(String(token));
  if (!m || !env.COMPUTERS || !env.FILES || !computerAllowed(p.companyId, p.app)) return none();
  const ns = inRegion(env.COMPUTERS, m[1] === "e" ? "eu" : null);
  let id: DurableObjectId;
  try {
    id = ns.idFromString(m[2]);
  } catch {
    return none();
  }
  const f = await (ns.get(id) as unknown as ComputerWork).linked(token);
  if (!f) return none();
  const r = /^bytes=(\d*)-(\d*)$/.exec(range || "");
  let from = 0;
  let to = f.size - 1;
  if (r && (r[1] || r[2])) {
    if (r[1]) {
      from = Number(r[1]);
      if (r[2]) to = Math.min(to, Number(r[2]));
    } else from = Math.max(0, f.size - Number(r[2]));
    if (from > to) return new Response(null, { status: 416, headers: { "content-range": `bytes */${f.size}` } });
  }
  const part = from > 0 || to < f.size - 1 || !!r;
  const o = await env.FILES.get(f.key, part ? { range: { offset: from, length: to - from + 1 } } : {});
  if (!o || !("body" in o)) return none();
  const inline = /^(video|audio|image)\/|^application\/pdf|^text\/plain/.test(f.type);
  return new Response(o.body, {
    status: part ? 206 : 200,
    headers: {
      "content-type": f.type,
      "content-length": String(to - from + 1),
      ...(part ? { "content-range": `bytes ${from}-${to}/${f.size}` } : {}),
      "accept-ranges": "bytes",
      "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(f.name)}`,
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "referrer-policy": "no-referrer",
      "x-robots-tag": "noindex",
      "cache-control": "private, no-store"
    }
  });
}

// ---------- The way out ----------

/** Why the computer may not reach this address, or null. Names are checked
 *  here; an address behind a public name can't be a private one: a Worker's
 *  fetch only reaches the public internet. */
export function wayBlocked(u: URL): string | null {
  if (u.port && !["80", "443"].includes(u.port)) return "only the usual web ports";
  return hostBlockReason(u.hostname);
}

/** One request of a computer (ComputerWay) */
export async function wayOut(request: Request): Promise<Response> {
  const why = wayBlocked(new URL(request.url));
  if (why) return new Response(`Blocked: ${why}.`, { status: 403 });
  try {
    // (a redirect goes back to the computer: its next request is checked as this one)
    return await fetch(new Request(request, { redirect: "manual" }));
  } catch {
    return new Response("That site didn't answer.", { status: 502 });
  }
}

// ---------- The object ----------

interface State {
  company: string;
  phase: "off" | "boot" | "ready" | "closing";
  /** Since when it is in this phase */
  since: number;
  tries: number;
  /** The last call or job's end: idle counts from here */
  touched: number;
  /** Turn it off, and why */
  want?: string;
  /** Said with the next state: why it went off, what was lost */
  note?: string;
  disk?: string;
  savedAt?: number;
  renewAt?: number;
}
interface Job {
  id: string;
  kind: "run" | "get" | "save" | "link";
  name: string;
  arg: string;
  state: "queued" | "running" | "done" | "failed" | "stopped";
  at: number;
  began: number | null;
  ended: number | null;
  exit: number | null;
  most: number;
  tries: number;
  note: string | null;
  result: string | null;
}
interface Run {
  id: number;
  ready: number;
  seen: number;
  ended: number | null;
  used: number;
  back: number;
}
const OUT: Record<string, string> = {
  idle: "It went to sleep after a few minutes without work. Your files in /work are kept; anything you call starts it again.",
  asked: "It was turned off. Your files in /work are kept; anything you call starts it again.",
  credit: "The minutes are used up, so it stopped. Your files in /work are kept for 7 days: buy minutes and go on where you were.",
  long: "It was on for 6 hours at a stretch and stopped. Your files in /work are kept; anything you call starts it again.",
  month: "This company used its hours for this month (40 in 30 days). Your files in /work are kept for 7 days.",
  busy: "All computers are in use right now, so it stopped. Your files in /work are kept; try again in a while.",
  gone: "The computer went away by itself (a fault on our side, or something on it stopped it). Files since the last save are lost; the time was given back."
};
const RETRY = "The computer couldn't be started. Nothing was counted. Try again in a few minutes.";
const TICK = 5_000;
const SNAPSHOT_MS = 14 * DAY;
/** A message of ours, for the caller */
class Said extends Error {}

export class ComputerWork {
  private store: DurableObjectStorage;
  private sql: SqlStorage;
  private box?: Box;
  /** Transfers this instance is busy with, by job */
  private live = new Set<string>();
  private polling: Promise<void> | null = null;
  private saving: Promise<unknown> | null = null;

  constructor(
    private ctx: DurableObjectState,
    private bindings: Env
  ) {
    this.store = ctx.storage;
    this.sql = ctx.storage.sql;
    this.box = boxOf(ctx);
    this.tables();
  }

  private tables(): void {
    for (const t of [
      `grants (id TEXT PRIMARY KEY, ms INTEGER NOT NULL, left INTEGER NOT NULL, at INTEGER NOT NULL, ends INTEGER NOT NULL)`,
      `runs (id INTEGER PRIMARY KEY AUTOINCREMENT, ready INTEGER NOT NULL, seen INTEGER NOT NULL, ended INTEGER, used INTEGER NOT NULL DEFAULT 0, back INTEGER NOT NULL DEFAULT 0, out INTEGER NOT NULL DEFAULT 0, why TEXT)`,
      `jobs (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, arg TEXT NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL, began INTEGER, ended INTEGER, exit INTEGER, most INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0, note TEXT, result TEXT)`,
      `kept (path TEXT PRIMARY KEY, key TEXT NOT NULL, size INTEGER NOT NULL, mtime REAL NOT NULL, sign TEXT)`,
      `links (token TEXT PRIMARY KEY, key TEXT NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL, type TEXT NOT NULL, ends INTEGER NOT NULL)`
    ])
      this.sql.exec(`CREATE TABLE IF NOT EXISTS ${t}`);
  }
  private rows<T>(q: string, ...a: (string | number | null)[]): T[] {
    return this.sql.exec(q, ...a).toArray() as T[];
  }
  private async state(): Promise<State | null> {
    return ((await this.store.get("s")) as State | undefined) ?? null;
  }
  private async set(s: State, change: Partial<State>): Promise<void> {
    Object.assign(s, change);
    // (what a call wrote while the alarm worked stays: only the changed fields)
    const now = await this.state();
    await this.store.put("s", { ...(now ?? s), ...change });
  }

  // ---------- Time ----------

  /** What is left, in ms */
  private left(now = Date.now()): number {
    return Number(this.rows<{ n: number | null }>(`SELECT SUM(left) AS n FROM grants WHERE ends > ?`, now)[0]?.n ?? 0);
  }
  private run(): Run | undefined {
    return this.rows<Run>(`SELECT id, ready, seen, ended, used, back FROM runs WHERE ended IS NULL ORDER BY id DESC LIMIT 1`)[0];
  }
  private month(now: number, col: "used" | "back"): number {
    return Number(this.rows<{ n: number | null }>(`SELECT SUM(${col}) AS n FROM runs WHERE ready > ?`, now - 30 * DAY)[0]?.n ?? 0);
  }
  /** Takes time from the grants, the one that ends first before the others;
   *  never more than there is. In one step with the run it is for. */
  private take(run: number, ms: number, now: number, seen: number): void {
    this.store.transactionSync(() => {
      let want = Math.max(0, Math.round(ms));
      let took = 0;
      for (const g of this.rows<{ id: string; left: number }>(`SELECT id, left FROM grants WHERE left > 0 AND ends > ? ORDER BY ends, at`, now)) {
        const n = Math.min(want, g.left);
        if (!n) break;
        this.sql.exec(`UPDATE grants SET left = left - ? WHERE id = ?`, n, g.id);
        want -= n;
        took += n;
      }
      this.sql.exec(`UPDATE runs SET used = used + ?, seen = MAX(seen, ?) WHERE id = ?`, took, seen, run);
    });
  }
  /** Counts the running time up to now; what is left */
  private charge(now = Date.now()): number {
    const r = this.run();
    if (r) this.take(r.id, now - r.seen, now, now);
    return this.left(now);
  }
  private outMs = (bytes: number) => Math.ceil((bytes / 1024 ** 3) * L.outMsPerGb);
  /** Bytes that left the computer, on its last run (saving comes after the run's end) */
  private chargeOut(bytes: number): void {
    const r = this.rows<{ id: number }>(`SELECT id FROM runs ORDER BY id DESC LIMIT 1`)[0];
    if (!r) return;
    this.sql.exec(`UPDATE runs SET out = out + ? WHERE id = ?`, bytes, r.id);
    this.take(r.id, this.outMs(bytes), Date.now(), 0);
  }
  /** May this many bytes still go out today? Counted time can't cover them when none is left */
  private outLeft(bytes: number): boolean {
    return Number(this.rows<{ n: number | null }>(`SELECT SUM(out) AS n FROM runs WHERE seen > ?`, Date.now() - DAY)[0]?.n ?? 0) + bytes <= L.outDayBytes;
  }
  /** The run is over: at least leastMs; gone by itself: its time back, within limits */
  private endRun(why: string, now: number): void {
    const r = this.run();
    if (!r) return;
    if (why === "gone") {
      const back = Math.max(0, Math.min(r.used, L.backMs, L.backMonthMs - this.month(now, "back")));
      this.sql.exec(`UPDATE runs SET back = ? WHERE id = ?`, back, r.id);
      if (back) this.grant(`back-${r.id}`, back, 90, now);
    } else if (r.used < L.leastMs) this.take(r.id, L.leastMs - r.used, now, now);
    this.sql.exec(`UPDATE runs SET ended = ?, why = ? WHERE id = ?`, now, why, r.id);
  }
  /** Minutes the app gives, once per id */
  private grant(id: string, ms: number, days: number, now = Date.now()): boolean {
    return this.rows(`INSERT INTO grants (id, ms, left, at, ends) VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING RETURNING id`, id, ms, ms, now, now + days * DAY).length > 0;
  }

  // ---------- Calls ----------

  /** The one door: every command (run, peek), text (write) and file in (get)
   *  or out (save, link) a company asks for passes here before anything
   *  happens. A check of what is asked belongs here; one of a file's bytes in
   *  fetchIn, saveTo and makeLink, the only places they come in or go out. */
  async op(company: string, op: Op, a: Record<string, unknown>): Promise<Answer> {
    const now = Date.now();
    let s = await this.state();
    if (!s) await this.store.put("s", (s = { company, phase: "off", since: now, tries: 0, touched: now }));
    // (its name has the company in it: another one here is a mistake of ours)
    if (s.company !== company) throw new Error("computer: another company");
    if (op === "account") return this.account(s, now);
    if (op === "grant") {
      const id = String(a.id ?? "");
      const minutes = Number(a.minutes);
      const days = Number(a.days);
      if (!/^[A-Za-z0-9._:-]{1,120}$/.test(id) || !(minutes > 0 && minutes <= 6000) || !(days > 0 && days <= 400)) return no("bad", "Not a grant.");
      const made = this.grant(id, Math.round(minutes * 60_000), days, now);
      return { ...this.account((await this.state())!, now), made };
    }
    if (op === "jobs") return this.jobs(a);
    if (op === "off") {
      if (s.phase === "off") return this.account(s, now);
      await this.set(s, { want: "asked" });
      await this.store.setAlarm(now);
      return { ...this.account(s, now), computer: "going off" };
    }
    if (op === "stop") return this.stop(String(a.id ?? ""));

    // The rest needs a computer that is on, so time to spend
    if (this.charge(now) < L.leastMs) return no("credit", OUT.credit);
    if (this.month(now, "used") >= L.monthMs) return no("limit", OUT.month);
    await this.set(s, { touched: now });
    if (op === "peek" || op === "write") {
      if (!(await this.wake(s))) return { starting: true, computer: s.phase === "closing" ? "going off, then on again" : "starting" };
      return op === "peek" ? this.peek(a) : this.write(a);
    }
    return this.add(op, a, s, now);
  }

  private account(s: State, now: number): Answer {
    const left = this.charge(now);
    const r = this.run();
    return {
      computer: { off: "off", boot: "starting", ready: "on", closing: "going off" }[s.phase],
      ...(s.phase === "boot" ? { startingForSeconds: Math.round((now - s.since) / 1000) } : {}),
      secondsLeft: Math.floor(left / 1000),
      minutes: this.rows<{ id: string; ms: number; left: number; ends: number }>(`SELECT id, ms, left, ends FROM grants WHERE left > 0 AND ends > ? ORDER BY ends, at LIMIT 20`, now).map((g) => ({ id: g.id, seconds: Math.round(g.ms / 1000), left: Math.floor(g.left / 1000), until: new Date(g.ends).toISOString().slice(0, 10) })),
      ...(r ? { onSince: new Date(r.ready).toISOString(), usedThisTime: Math.round(r.used / 1000) } : {}),
      usedIn30Days: Math.round(this.month(now, "used") / 1000),
      ...(s.disk ? { disk: s.disk } : {}),
      ...(s.note ? { note: s.note } : {}),
      ...(s.phase === "off" && this.rows(`SELECT 1 FROM kept LIMIT 1`).length ? { filesKeptUntil: new Date(s.touched + L.keepMs).toISOString() } : {})
    };
  }

  /** Is it on? Starts it when it isn't */
  private async wake(s: State): Promise<boolean> {
    if (s.phase === "ready" && this.box?.running) return true;
    if (s.phase === "off") await this.set(s, { phase: "boot", since: Date.now(), tries: 0, note: undefined, want: undefined });
    await this.store.setAlarm(Date.now());
    return false;
  }

  private async add(kind: Job["kind"], a: Record<string, unknown>, s: State, now: number): Promise<Answer> {
    const waiting = this.rows<{ n: number }>(`SELECT COUNT(*) AS n FROM jobs WHERE state IN ('queued', 'running')`)[0].n;
    if (waiting >= L.queue) return no("limit", `There are ${waiting} jobs already: wait for them or stop some.`);
    const path = kind === "run" ? null : workPath(a.path);
    if (kind !== "run" && !path) return no("bad", `path is a file in ${WORK}, like "clip.mp4".`);
    const cmd = String(a.cmd ?? "");
    if (kind === "run" && (!cmd.trim() || cmd.length > 60_000)) return no("bad", "cmd is a shell command or a whole script, up to 60,000 characters.");
    let url: string | undefined;
    if (kind === "get" || kind === "save") {
      try {
        const u = new URL(String(a.url ?? ""));
        if (u.protocol !== "https:" || u.username || u.password) throw 0;
        if (kind === "save" && !(onPlatformDomain(u.hostname) && UPLOAD.test(u.pathname))) return no("bad", "to is an upload link: call uploadLink for the folder it should go to, and give that link.");
        url = u.toString();
      } catch {
        return no("bad", "The link must be a whole https:// address.");
      }
    }
    const minutes = a.minutes === undefined ? L.jobMs / 60_000 : Number(a.minutes);
    if (!(minutes > 0 && minutes <= L.jobMostMs / 60_000)) return no("bad", `minutes is the most this job may take: up to ${L.jobMostMs / 60_000}.`);
    const id = "j" + crypto.randomUUID().replace(/-/g, "").slice(0, 10);
    const name = String(a.name || (kind === "run" ? cmd.trim().split("\n")[0] : `${kind} ${path}`)).replace(/[\u0000-\u001f]/g, " ").slice(0, 80);
    this.sql.exec(`INSERT INTO jobs (id, kind, name, arg, state, at, most) VALUES (?, ?, ?, ?, 'queued', ?, ?)`, id, kind, name, JSON.stringify({ ...(kind === "run" ? { cmd } : { path }), ...(url ? { url } : {}) }), now, Math.round(minutes * 60_000));
    // (the last 200 jobs are remembered)
    this.sql.exec(`DELETE FROM jobs WHERE state NOT IN ('queued', 'running') AND id NOT IN (SELECT id FROM jobs ORDER BY at DESC LIMIT 200)`);
    if (await this.wake(s)) await this.startJobs();
    return this.jobs({ id, wait: a.wait });
  }

  /** The jobs, or one with the end of its output; waits up to `wait` seconds for it to end */
  private async jobs(a: Record<string, unknown>): Promise<Answer> {
    const until = Date.now() + Math.min(10, Math.max(0, Number(a.wait) || 0)) * 1000;
    const id = a.id ? String(a.id) : null;
    const find = () => this.rows<Job>(`SELECT * FROM jobs WHERE id = ?`, id)[0];
    if (id && !find()) return no("bad", "There is no such job (the last 200 are remembered).");
    for (;;) {
      const s = (await this.state())!;
      if (s.phase === "ready" && this.box?.running) await this.poll().catch(() => {});
      const j = id ? find() : null;
      if (j && ["queued", "running"].includes(j.state) && Date.now() < until) {
        await new Promise((r) => setTimeout(r, 400));
        continue;
      }
      const now = Date.now();
      const acc = this.account((await this.state())!, now);
      if (!j) return { ...acc, jobs: this.rows<Job>(`SELECT * FROM jobs ORDER BY at DESC, rowid DESC LIMIT 15`).map((x) => this.shown(x, now)) };
      return { ...acc, job: { ...this.shown(j, now), ...(j.kind === "run" && j.state !== "queued" ? await this.output(j) : {}) } };
    }
  }
  private shown(j: Job, now: number) {
    return {
      id: j.id,
      name: j.name,
      state: j.state,
      ...(j.began ? { seconds: Math.round(((j.ended ?? now) - j.began) / 1000) } : {}),
      ...(j.exit !== null ? { exit: j.exit } : {}),
      ...(j.note ? { note: j.note } : {}),
      ...(j.result ? (JSON.parse(j.result) as object) : {})
    };
  }
  private async output(j: Job): Promise<{ output?: string; cut?: boolean; log?: string }> {
    const log = `${WORK}/.jobs/${j.id}.log`;
    if (!this.box?.running) return {};
    try {
      // (progress lines that overwrite themselves: only what would be on the screen)
      const text = await boxSh(this.box, `wc -c < ${log}; tail -c 24000 ${log} | sed -e 's/.*\\r\\(.\\)/\\1/' | tail -c 8000`);
      const cut = text.indexOf("\n");
      const size = Number(cut < 0 ? text : text.slice(0, cut));
      const out = cut < 0 ? "" : text.slice(cut + 1);
      return { output: out, ...(size > 8000 ? { cut: true, log } : {}) };
    } catch {
      return {};
    }
  }

  private async stop(id: string): Promise<Answer> {
    const j = this.rows<Job>(`SELECT * FROM jobs WHERE id = ?`, id)[0];
    if (!j) return no("bad", "There is no such job.");
    if (j.state === "queued" || j.state === "running") {
      this.end(j.id, "stopped", "Stopped, as asked.");
      if (j.kind === "run" && j.state === "running" && this.box?.running) await boxSh(this.box, jobKill([j.id])).catch(() => {});
    }
    return this.jobs({ id });
  }
  /** A job's end, once; its link is forgotten */
  private end(id: string, state: Job["state"], note: string | null, exit: number | null = null, result: object | null = null): void {
    this.sql.exec(`UPDATE jobs SET state = ?, note = ?, exit = ?, result = ?, ended = ?, arg = json_remove(arg, '$.url') WHERE id = ? AND state IN ('queued', 'running')`, state, note, exit, result ? JSON.stringify(result) : null, Date.now(), id);
  }

  /** One short command, its output's bytes (a frame, the end of a file) */
  private async peek(a: Record<string, unknown>): Promise<Answer> {
    const p = await this.box!.exec(["bash", "-c", `cd ${WORK} && timeout 12 bash -c ${shq(String(a.cmd ?? ""))} 2>${CTL}/peek.err | head -c ${L.peekBytes + 1}; exit \${PIPESTATUS[0]}`], { stdout: "pipe", stderr: "ignore", env: JOB_ENV });
    const r = await p.output();
    if (r.stdout.byteLength > L.peekBytes) return no("large", "That is more than 1 MB: ask for less, or make it smaller.");
    if (r.exitCode !== 0) return { ...no("command", await boxSh(this.box!, `tail -c 1500 ${CTL}/peek.err`).catch(() => "")), exit: r.exitCode };
    this.chargeOut(r.stdout.byteLength);
    return { bytes: r.stdout };
  }
  private async write(a: Record<string, unknown>): Promise<Answer> {
    const path = workPath(a.path);
    if (!path) return no("bad", `path is a file in ${WORK}, like "captions.srt".`);
    const text = String(a.text ?? "");
    const code = await boxIn(this.box!, `mkdir -p "$(dirname ${shq(path)})" && cat > ${shq(path)}`, new Response(text).body ?? new Response("").body!);
    return code === 0 ? { path, written: new TextEncoder().encode(text).length } : no("command", "It couldn't be written: the disk may be full.");
  }

  // ---------- Jobs on the computer ----------

  private async startJobs(): Promise<void> {
    const box = this.box!;
    for (;;) {
      const running = this.rows<{ id: string }>(`SELECT id FROM jobs WHERE state = 'running'`);
      // (setup.sh first: the others may need what it installs)
      if (running.length >= L.jobs || running.some((r) => r.id.startsWith("setup"))) return;
      // Taken before anything is awaited, so two calls never start one job twice
      const j = this.rows<Job>(`UPDATE jobs SET state = 'running', began = ? WHERE id = (SELECT id FROM jobs WHERE state = 'queued' ORDER BY (id LIKE 'setup%') DESC, at, rowid LIMIT 1) RETURNING *`, Date.now())[0];
      if (!j) return;
      if (j.kind !== "run") this.move(j);
      else await this.startRun(box, j).catch(() => this.end(j.id, "failed", "It couldn't be started: the disk may be full. Look with: df -h /work; ls -la /work"));
    }
  }
  private async startRun(box: Box, j: Job): Promise<void> {
    const { cmd } = JSON.parse(j.arg) as { cmd: string };
    // (4 MB in reserve: on a full disk the command that empties it still fits)
    const spare = `${CTL}/spare`;
    const write = () => boxIn(box, `cat > ${CTL}/${j.id}.sh && { [ -f ${spare} ] || head -c 4194304 /dev/zero > ${spare} 2>/dev/null || rm -f ${spare}; }`, new Response(cmd + "\n").body!);
    if ((await write()) !== 0) {
      await boxSh(box, `rm -f ${spare}`);
      if ((await write()) !== 0) throw new Error("not written");
    }
    const start = () => boxSh(box, jobStart(j.id), { env: JOB_ENV });
    await start().catch(start);
  }

  /** What became of the running jobs; starts the ones that wait */
  private poll(): Promise<void> {
    return (this.polling ??= this.pollNow().finally(() => (this.polling = null)));
  }
  private async pollNow(): Promise<void> {
    const box = this.box!;
    const now = Date.now();
    const all = this.rows<Job>(`SELECT * FROM jobs WHERE state = 'running'`);
    for (const j of all.filter((x) => x.kind !== "run" && !this.live.has(x.id))) {
      // This object restarted during a transfer: once more from the start
      if (j.tries >= 2) this.end(j.id, "failed", "The transfer broke off. Try again with a new link.");
      else this.move(j);
    }
    const jobs = all.filter((x) => x.kind === "run");
    const lines = (await boxSh(box, jobPoll(jobs.map((j) => j.id)))).split("\n");
    const disk = lines.find((l) => l.startsWith("disk "))?.split(" ");
    if (disk) {
      const text = `${(Number(disk[1]) / 1024 ** 2).toFixed(1)} GB free (${disk[2]} used)`;
      const s = (await this.state())!;
      if (s.disk !== text) await this.set(s, { disk: text });
    }
    const full = disk && parseInt(disk[2]) >= 99 ? " The disk is full: delete files you don't need." : "";
    const late: string[] = [];
    let ended = false;
    for (const j of jobs) {
      const [, exit, alive] = lines.find((l) => l.startsWith(j.id + " "))?.split(" ") ?? [];
      if (exit === undefined) continue;
      if (exit !== "-") {
        const code = Number(exit);
        this.end(j.id, code === 0 ? "done" : "failed", code === 0 ? null : (code === 137 ? "It was killed, mostly for using too much memory (12 GB)." : "It ended with an error: read the output.") + full, code);
        ended = true;
      } else if (now - (j.began ?? now) > j.most) {
        late.push(j.id);
        this.end(j.id, "stopped", `Stopped after ${Math.round(j.most / 60_000)} minutes, the most it was given (minutes, up to ${L.jobMostMs / 60_000}).`);
        ended = true;
      } else if (alive === "0" && now - (j.began ?? now) > 5_000) {
        this.end(j.id, "failed", "It ended without an exit code." + (full || " It may have been killed."));
        ended = true;
      }
    }
    if (late.length) await boxSh(box, jobKill(late)).catch(() => {});
    if (ended) await this.set((await this.state())!, { touched: now });
    await this.startJobs();
  }

  // ---------- Files in and out ----------

  private move(j: Job): void {
    this.live.add(j.id);
    this.sql.exec(`UPDATE jobs SET tries = tries + 1 WHERE id = ?`, j.id);
    const arg = JSON.parse(j.arg) as { path: string; url?: string };
    const work = j.kind === "get" ? this.fetchIn(j.id, arg.path, arg.url!) : j.kind === "save" ? this.saveTo(arg.path, arg.url!) : this.makeLink(arg.path);
    const done = work
      .then((r) => this.end(j.id, "done", null, null, r))
      .catch((e) => {
        // (never the link: only our own words)
        if (!(e instanceof Said)) console.error("computer", j.kind, String((e as Error)?.name || "error").slice(0, 40));
        this.end(j.id, "failed", e instanceof Said ? e.message : "The transfer broke off. Try again with a new link.");
      })
      .then(async () => {
        this.live.delete(j.id);
        const s = await this.state();
        if (s) await this.set(s, { touched: Date.now() });
      });
    this.ctx.waitUntil(done);
  }
  /** Our own addresses don't route back to this worker: served in-process */
  private async open(request: Request): Promise<Response> {
    const host = new URL(request.url).hostname;
    if (!onPlatformDomain(host) && !onSitesDomain(host)) return fetch(request);
    const own = selfFetch(this.bindings, this.ctx as unknown as ExecutionContext);
    if (!own) throw new Said("That address can't be reached from here.");
    return own(request);
  }
  /** A link's file onto the computer: a download link of a company here, or any public address */
  private async fetchIn(id: string, path: string, link: string): Promise<object> {
    let url = new URL(link);
    let res: Response | null = null;
    for (let hop = 0; hop < 6; hop++) {
      // Of the platform's own pages only a file's download link; the apps' sites as any visitor sees them
      const ours = onPlatformDomain(url.hostname);
      if (url.protocol !== "https:" || (ours ? !DOWNLOAD.test(url.pathname) : !onSitesDomain(url.hostname) && wayBlocked(url))) throw new Said("That address isn't allowed: use a download link (listFiles with a path gives one) or a public https:// address.");
      res = await this.open(new Request(url, { redirect: "manual", headers: { "user-agent": "Mozilla/5.0 (compatible; cloud-computer)" } }));
      const to = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
      if (!to) break;
      res.body?.cancel().catch(() => {});
      url = new URL(to, url);
    }
    if (!res || res.status !== 200 || !res.body) {
      res?.body?.cancel().catch(() => {});
      throw new Said(res?.status === 410 || res?.status === 404 ? "That link is used up, expired or wrong: get a new one and try again." : `The link answered ${res?.status ?? "nothing"} instead of a file.`);
    }
    const size = Number(res.headers.get("content-length")) || 0;
    const box = this.box!;
    const free = Number(await boxSh(box, `mkdir -p "$(dirname ${shq(path)})"; df -Pk ${WORK} | tail -1 | awk '{print $4}'`)) * 1024;
    const most = Math.min(L.fileBytes, free - 200 * 1024 * 1024);
    const tooLarge = `The file doesn't fit: ${size ? sizeText(size) + ", with " : ""}${sizeText(Math.max(0, free))} free on the computer, and at most ${sizeText(L.fileBytes)} a file.`;
    if (size > most) {
      res.body.cancel().catch(() => {});
      throw new Said(tooLarge);
    }
    let n = 0;
    const counted = res.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(c, out) {
          n += c.byteLength;
          if (n > most) throw new Said(tooLarge);
          out.enqueue(c);
        }
      })
    );
    const tmp = `${path}.${id}.part`;
    const code = await boxIn(box, `cat > ${shq(tmp)}`, counted).catch(() => 1);
    const got = Number(await boxSh(box, `wc -c < ${shq(tmp)}`).catch(() => "0"));
    if (n > most) await boxSh(box, `rm -f ${shq(tmp)}`).catch(() => {});
    if (n > most) throw new Said(tooLarge);
    if (code !== 0 || got !== n || (size && !res.headers.get("content-encoding") && got !== size)) {
      await boxSh(box, `rm -f ${shq(tmp)}`).catch(() => {});
      throw new Said("The download broke off before the end. Try again with a new link.");
    }
    await boxSh(box, `mv ${shq(tmp)} ${shq(path)}`);
    return { path, bytes: got };
  }

  private async sizeOf(path: string): Promise<number> {
    const n = Number(await boxSh(this.box!, `[ -f ${shq(path)} ] && wc -c < ${shq(path)}`).catch(() => "0"));
    if (!n) throw new Said(`There is no file ${path}, or it is empty.`);
    if (n > L.fileBytes) throw new Said(`It is ${sizeText(n)}: at most ${sizeText(L.fileBytes)} a file. Make it smaller first.`);
    if (this.charge() < this.outMs(n)) throw new Said(OUT.credit);
    if (!this.outLeft(n)) throw new Said(`At most ${sizeText(L.outDayBytes)} a day leaves a computer, and today's is used.`);
    return n;
  }
  /** Into a company's files, with the upload link that company's AI made */
  private async saveTo(path: string, link: string): Promise<object> {
    const size = await this.sizeOf(path);
    const name = path.split("/").pop()!;
    const post = async (action: "sign" | "done", body?: string) =>
      (await (await this.open(new Request(`${link.replace(/\/+$/, "")}/${action}`, { method: "POST", headers: { accept: "application/json" }, ...(body ? { body } : {}) }))).json()) as any;
    const signed = await post("sign", `${size} ${name}\n`);
    const line = signed.lines?.[0];
    if (signed.error || !line) throw new Said(`The upload link refused it: ${String(signed.error || "no answer").slice(0, 200)}`);
    if (line.kind !== "put") throw new Said(line.kind === "doc" ? "That is a text file: read it (GET /read) and save it with writeFile instead." : `The upload link refused it: ${String(line.reason || "").slice(0, 200)}`);
    const res = await fetch(line.url, { method: "PUT", headers: { "content-type": line.type }, body: await boxOut(this.box!, ["cat", path], size) });
    res.body?.cancel().catch(() => {});
    if (!res.ok) throw new Said("Storing the file failed. Try again with a new upload link.");
    this.chargeOut(size);
    let d: any;
    for (let i = 0; i < 20; i++) {
      d = await post("done");
      if (d.error || !(d.pending?.length || d.waiting?.length)) break;
      await new Promise((r) => setTimeout(r, 1500));
    }
    const saved = d?.saved?.find((x: any) => String(x.path).split("/").pop() === name);
    if (!saved) throw new Said(`The file arrived but wasn't saved: ${String(d?.error || d?.refused?.[0]?.reason || "try again with a new upload link").slice(0, 200)}`);
    return { savedAs: [d.folder, name].filter(Boolean).join("/"), bytes: size };
  }
  /** A link to look at a result, on a phone too; works while the computer is off */
  private async makeLink(path: string): Promise<object> {
    const size = await this.sizeOf(path);
    const s = (await this.state())!;
    const name = path.split("/").pop()!;
    const key = `${COMPUTER_FOLDER}/${s.company}/out-${crypto.randomUUID()}`;
    await this.bindings.FILES!.put(key, await boxOut(this.box!, ["cat", path], size), { httpMetadata: { contentType: typeOf(name) } });
    this.chargeOut(size);
    const eu: CompanyRegion | null = await companyRegion(this.bindings, s.company);
    const token = `${eu ? "e" : "d"}${this.ctx.id.toString()}${crypto.randomUUID().replace(/-/g, "")}`;
    const ends = Date.now() + L.keepMs;
    this.sql.exec(`INSERT INTO links (token, key, name, size, type, ends) VALUES (?, ?, ?, ?, ?, ?)`, token, key, name, size, typeOf(name), ends);
    return { link: token, name, bytes: size, until: new Date(ends).toISOString() };
  }
  async linked(token: string): Promise<{ key: string; name: string; size: number; type: string } | null> {
    return this.rows<{ key: string; name: string; size: number; type: string }>(`SELECT key, name, size, type FROM links WHERE token = ? AND ends > ?`, token, Date.now())[0] ?? null;
  }

  // ---------- What is kept ----------

  /** /work to R2: files that changed, and what is gone deleted. A file that
   *  changes while it is read stays as it was kept before. */
  private async save(s: State): Promise<string | null> {
    const box = this.box!;
    const FILES = this.bindings.FILES!;
    const prefix = `${COMPUTER_FOLDER}/${s.company}/`;
    const pack = (what: string) => `python3 ${CTL}/pack.py ${what}`;
    const lines = (await boxSh(box, pack("list"))).split("\n").map((l) => JSON.parse(l));
    const end = lines.pop() as { small: string; count: number; out: string[]; outCount: number };
    const had = new Map(this.rows<{ path: string; key: string; size: number; mtime: number; sign: string | null }>(`SELECT * FROM kept`).map((k) => [k.path, k]));
    const keep = async (path: string, size: number, mtime: number, sign: string | null, cmd: string[]) => {
      if (!this.outLeft(size)) throw new Error("today's bytes are used");
      const key = `${prefix}${crypto.randomUUID()}`;
      await FILES.put(key, await boxOut(box, cmd, size));
      this.chargeOut(size);
      this.sql.exec(`INSERT INTO kept (path, key, size, mtime, sign) VALUES (?, ?, ?, ?, ?) ON CONFLICT (path) DO UPDATE SET key = excluded.key, size = excluded.size, mtime = excluded.mtime, sign = excluded.sign`, path, key, size, mtime, sign);
      const old = had.get(path);
      if (old) await FILES.delete(old.key).catch(() => {});
    };
    const missed: string[] = [];
    // The small ones first: scripts, captions, logs
    if (end.small && had.get("")?.sign !== end.small) {
      const size = Number(await boxSh(box, pack("tarsize")));
      await keep("", size, 0, end.small, ["sh", "-c", pack("tar")]).catch(() => missed.push("the small files"));
    }
    for (const f of lines as { path: string; size: number; mtime: number }[]) {
      const k = had.get(f.path);
      if (k && k.size === f.size && k.mtime === f.mtime) continue;
      await keep(f.path, f.size, f.mtime, null, ["cat", `${WORK}/${f.path}`]).catch(() => missed.push(f.path));
    }
    const now = new Set([...(end.small ? [""] : []), ...lines.map((f: any) => f.path)]);
    for (const [path, k] of had) {
      if (now.has(path)) continue;
      this.sql.exec(`DELETE FROM kept WHERE path = ?`, path);
      await FILES.delete(k.key).catch(() => {});
    }
    await this.set(s, { savedAt: Date.now() });
    const out = [...missed, ...end.out];
    return out.length ? `Not kept: ${out.slice(0, 5).join(", ")}${end.outCount + missed.length > 5 ? ` and ${end.outCount + missed.length - 5} more` : ""} (at most ${sizeText(L.keepBytes)} in all is kept).` : null;
  }
  private async restore(box: Box): Promise<void> {
    for (const k of this.rows<{ path: string; key: string; mtime: number }>(`SELECT path, key, mtime FROM kept ORDER BY path`)) {
      const o = await this.bindings.FILES!.get(k.key);
      if (!o || !("body" in o) || !o.body) throw new Error("kept file missing");
      const at = shq(`${WORK}/${k.path}`);
      const cmd = k.path ? `mkdir -p "$(dirname ${at})" && cat > ${at} && python3 -c 'import os,sys; os.utime(sys.argv[1], (float(sys.argv[2]),) * 2)' ${at} ${Number(k.mtime)}` : `tar -xf - -C ${WORK}`;
      if ((await boxIn(box, cmd, o.body)) !== 0) throw new Error("restore failed");
    }
  }
  /** A week without use: the files go; the count of minutes stays as long as any could */
  private async clean(s: State, now: number): Promise<void> {
    for (const l of this.rows<{ token: string; key: string }>(`SELECT token, key FROM links WHERE ends <= ?`, now)) {
      await this.bindings.FILES!.delete(l.key);
      this.sql.exec(`DELETE FROM links WHERE token = ?`, l.token);
    }
    if (now - s.touched >= L.keepMs) {
      for (const k of this.rows<{ path: string; key: string }>(`SELECT path, key FROM kept`)) {
        await this.bindings.FILES!.delete(k.key);
        this.sql.exec(`DELETE FROM kept WHERE path = ?`, k.path);
      }
      this.sql.exec(`DELETE FROM jobs`);
    }
    if (now - s.touched > 400 * DAY && !this.rows(`SELECT 1 FROM links`).length) {
      await this.store.deleteAll();
      this.tables();
    }
  }

  // ---------- On and off: only the alarm does it ----------

  async alarm(): Promise<void> {
    let s = await this.state();
    if (!s) return;
    try {
      if (s.phase === "boot") await this.boot(s);
      else if (s.phase === "ready") await this.tick(s);
      // (an object that restarted while closing: what it can still save)
      else if (s.phase === "closing") await this.close(s, s.want || "asked");
      else await this.clean(s, Date.now());
    } catch (e) {
      console.error("computer alarm", s.phase, String((e as Error)?.message || e).slice(0, 200));
    }
    s = await this.state();
    if (!s) return;
    const now = Date.now();
    if (s.phase === "off") {
      // Work that came while it went off: on again
      if (this.rows(`SELECT 1 FROM jobs WHERE state = 'queued' LIMIT 1`).length) {
        await this.set(s, { phase: "boot", since: now, tries: 0, want: undefined });
        return this.store.setAlarm(now);
      }
      const ends = this.rows<{ n: number | null }>(`SELECT MIN(ends) AS n FROM links`)[0]?.n;
      const kept = this.rows(`SELECT 1 FROM kept LIMIT 1`).length || this.rows(`SELECT 1 FROM jobs LIMIT 1`).length;
      return this.store.setAlarm(Math.max(now + 60_000, Math.min(ends ?? Infinity, s.touched + (kept ? L.keepMs : 401 * DAY))));
    }
    // (to the ms when the minutes end: never on longer than was paid for)
    await this.store.setAlarm(s.want || s.phase !== "ready" ? now : now + Math.max(0, Math.min(TICK, this.left(now))));
  }

  private async registry(s: State) {
    // (its own region's: the ids in it are opaque)
    const ns = inRegion(this.bindings.COMPUTERS!, await companyRegion(this.bindings, s.company));
    return ns.get(ns.idFromName("registry")) as unknown as Pick<ComputerWork, "enter" | "leave" | "snapshot">;
  }

  private async boot(s: State): Promise<void> {
    const box = this.box;
    const fail = async (why: string) => {
      await box?.destroy().catch(() => {});
      for (const j of this.rows<{ id: string }>(`SELECT id FROM jobs WHERE state IN ('queued', 'running')`)) this.end(j.id, "failed", why);
      await (await this.registry(s)).leave(this.ctx.id.toString());
      await this.set(s, { phase: "off", since: Date.now(), note: why, want: undefined });
    };
    if (!box) return fail("There are no computers on this server.");
    if (s.want) return fail(OUT.asked);
    const slot = await (await this.registry(s)).enter(this.ctx.id.toString());
    if (!slot.ok) return fail(OUT.busy);
    const snapshot = s.tries === 0 ? slot.snapshot : null;
    try {
      if (box.running) await box.destroy();
      const way = (this.ctx as unknown as { exports: Record<string, unknown> }).exports.ComputerWay;
      await box.interceptAllOutboundHttp(way);
      await box.interceptOutboundHttps("*", way);
      // The image's own command ends at once, and the container with it
      const o = { entrypoint: ["sleep", "infinity"], enableInternet: false, instance: "standard-4" };
      box.start(snapshot ? { ...o, containerSnapshot: { id: snapshot } } : { ...o, image: BOX_IMAGE });
      await box.setInactivityTimeout(BOX_IDLE_MS);
      if (snapshot) await boxSh(box, `rm -rf ${CTL} ${WORK}; ffmpeg -version >/dev/null && python3 --version >/dev/null`);
      else {
        await boxSh(box, `${aptInstall(TOOLS)} && rm -rf /var/lib/apt/lists/*`);
        // Every computer after this one starts from here. Nothing of the
        // caller is on it yet
        await box
          .snapshotContainer({ name: `computer-tools-${TOOLS_VERSION}` })
          .then(async (x) => (await this.registry(s)).snapshot(x.id))
          .catch((e) => console.error("computer: no snapshot", String((e as Error)?.message || e).slice(0, 200)));
      }
      await boxSh(box, TRUST);
      if ((await boxIn(box, `cat > ${CTL}/pack.py`, new Response(PACK_PY).body!)) !== 0) throw new Error("pack.py");
      await this.restore(box);
    } catch (e) {
      console.error("computer boot", String((e as Error)?.message || e).slice(0, 300));
      if (snapshot) await (await this.registry(s)).snapshot(null);
      await box.destroy().catch(() => {});
      if (s.tries >= 2) return fail(RETRY);
      return this.set(s, { tries: s.tries + 1 });
    }
    const now = Date.now();
    this.sql.exec(`INSERT INTO runs (ready, seen) VALUES (?, ?)`, now, now);
    const setup = await boxSh(box, `[ -f ${WORK}/setup.sh ] && echo y || true`).catch(() => "");
    if (setup) this.sql.exec(`INSERT INTO jobs (id, kind, name, arg, state, at, most) VALUES (?, 'run', 'setup.sh', ?, 'queued', ?, ?)`, `setup${now.toString(36)}`, JSON.stringify({ cmd: `bash ${WORK}/setup.sh` }), now, 10 * 60_000);
    await this.set(s, { phase: "ready", since: now, tries: 0, touched: now, savedAt: now, renewAt: now + 5 * 60_000 });
    await this.startJobs();
  }

  private async tick(s: State): Promise<void> {
    const box = this.box;
    const now = Date.now();
    if (!box?.running) return this.gone(s, now);
    const left = this.charge(now);
    if (left <= 0) return this.close(s, "credit");
    if (s.want) return this.close(s, s.want);
    await this.poll().catch((e) => {
      if (box.running) console.error("computer poll", String((e as Error)?.message || e).slice(0, 200));
    });
    if (!box.running) return this.gone(s, Date.now());
    if (now - s.since > L.upMs) return this.close(s, "long");
    if (this.month(now, "used") >= L.monthMs) return this.close(s, "month");
    if (now >= (s.renewAt ?? 0)) {
      if (!(await (await this.registry(s)).enter(this.ctx.id.toString())).ok) return this.close(s, "busy");
      await this.set(s, { renewAt: now + 5 * 60_000 });
    }
    const busy = this.rows(`SELECT 1 FROM jobs WHERE state IN ('queued', 'running') LIMIT 1`).length > 0;
    const touched = (await this.state())!.touched;
    if (!busy && !this.saving && Date.now() - touched > L.idleMs) return this.close(s, "idle");
    // Between two jobs, now and then: less is lost when the computer goes away
    if (!busy && !this.saving && now - (s.savedAt ?? now) > 10 * 60_000) this.ctx.waitUntil((this.saving = this.save(s).catch(() => {}).finally(() => (this.saving = null))));
  }

  /** It went away by itself */
  private async gone(s: State, now: number): Promise<void> {
    for (const j of this.rows<{ id: string }>(`SELECT id FROM jobs WHERE state = 'running'`)) this.end(j.id, "failed", OUT.gone);
    this.endRun("gone", now);
    await (await this.registry(s)).leave(this.ctx.id.toString());
    await this.set(s, { phase: "off", since: now, note: OUT.gone, want: undefined });
  }

  private async close(s: State, why: string): Promise<void> {
    const box = this.box!;
    // The time stops here: saving isn't counted
    if (s.phase === "ready") {
      this.charge();
      this.endRun(why, Date.now());
      await this.set(s, { phase: "closing", since: Date.now(), want: why });
    }
    const running = this.rows<Job>(`SELECT * FROM jobs WHERE state = 'running'`);
    for (const j of running) this.end(j.id, "stopped", OUT[why] ?? OUT.asked);
    const ids = running.filter((j) => j.kind === "run").map((j) => j.id);
    if (ids.length) await boxSh(box, jobKill(ids)).catch(() => {});
    await this.saving;
    let lost: string | null = null;
    try {
      lost = await this.save(s);
    } catch (e) {
      console.error("computer save", String((e as Error)?.message || e).slice(0, 200));
      if (s.tries < 2 && box.running) return this.set(s, { tries: s.tries + 1 });
      lost = "Files since the last save couldn't be kept.";
    }
    const now = Date.now();
    await box.destroy().catch(() => {});
    await (await this.registry(s)).leave(this.ctx.id.toString());
    await this.set(s, { phase: "off", since: now, tries: 0, want: undefined, note: [OUT[why] ?? OUT.asked, lost].filter(Boolean).join(" ") });
  }

  // ---------- The registry: one object per region, named "registry" ----------

  /** A place for five more minutes, and the tools' snapshot to start from */
  async enter(id: string): Promise<{ ok: boolean; snapshot: string | null }> {
    const now = Date.now();
    const r = ((await this.store.get("r")) as { on: Record<string, number>; day: string; minutes: number; snap?: { id: string; at: number; v: string } } | undefined) ?? { on: {}, day: "", minutes: 0 };
    const day = new Date(now).toISOString().slice(0, 10);
    if (r.day !== day) Object.assign(r, { day, minutes: 0 });
    for (const [k, until] of Object.entries(r.on)) if (until < now) delete r.on[k];
    const ok = (id in r.on || Object.keys(r.on).length < L.atOnce) && r.minutes + 5 <= L.dayMinutes;
    if (ok) {
      // (twice the time to renew: one missed renewal doesn't give the place away)
      r.on[id] = now + 10 * 60_000;
      r.minutes += 5;
    }
    await this.store.put("r", r);
    return { ok, snapshot: r.snap && r.snap.v === TOOLS_VERSION && now - r.snap.at < SNAPSHOT_MS ? r.snap.id : null };
  }
  async leave(id: string): Promise<void> {
    const r = (await this.store.get("r")) as { on: Record<string, number> } | undefined;
    if (!r) return;
    delete r.on[id];
    await this.store.put("r", r);
  }
  async snapshot(id: string | null): Promise<void> {
    const r = (await this.store.get("r")) as { snap?: unknown } | undefined;
    if (r) await this.store.put("r", { ...r, snap: id ? { id, at: Date.now(), v: TOOLS_VERSION } : undefined });
  }
}

/** Our own links it may use (mcp-files.ts FILE_LINK_PATH, mcp-upload.ts UPLOAD_PATH; not imported: this is in the apps' small part) */
export const DOWNLOAD = /^\/mcp\/file\/[A-Za-z0-9._-]+$/;
export const UPLOAD = /^\/mcp\/upload\/[A-Za-z0-9._-]+\/?$/;
const sizeText = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1e6))} MB`);
