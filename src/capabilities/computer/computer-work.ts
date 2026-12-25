// What the cloud computer does (computer.ts has the shape and the rules):
// who may use it, a result by its link, the way out, and the object's work.
// In the Worker's second part: only a computer in use loads it.
import { TOOLS_HOST, toolFile } from "./tools-cache";
import { companyDo, companyRegion, inRegion, type CompanyRegion } from "../../platform/company-region";
import { BOX_IMAGE, BoxSlow, aptInstall, boxIn, boxOf, boxSh as boxShell, inTime, type Box } from "../../platform/container";
import { BoxFull, BoxLost, boxFill, boxRead } from "../../platform/container-files";
import { onPlatformDomain, onSitesDomain } from "../../platform/hosts";
import { outsideEuRefusal } from "../../platform/outside-eu";
import { hostBlockReason } from "../../platform/net-guard";
import { COMPUTER_FOLDER, filesEverywhere } from "../../platform/region-files";
import { selfFetch } from "../../platform/self-fetch";
import type { Env } from "../../platform/types";
import { readCaller } from "../hosting/app-open-token";
import { BOX_IDLE_MS, type AppComputerProps, type Answer, type WayProps, type Who } from "./computer";
import { COMPUTER_LIMITS as L, CTL, DAY, JOB_ENV, MIN, PUT, SCRIPTS, TOOLS, TOOLS_VERSION, TRUST, WAIT, WORK, jobDrop, jobKill, jobPoll, jobStart, shq, typeOf, workPath } from "./computer-rules";

// ---------- The app's binding ----------

/** The one app that gets it: this name, in our company ComputerPlease (by its
 *  id: a slug or a name can become someone else's) */
export const COMPUTER_APP = "computer";
export const COMPUTER_COMPANY = "5dcae258-743c-47a4-8fae-a8fb1a803d3c";
/** May it be open to other owners' companies ("computer": "open")? Not before
 *  Cloudflare says in writing that others may pay for a container's time
 *  (research/cloud-computer.md). Opening takes this change and the app's.
 *  Asked at the deploy, at every call and while a computer is on, so false
 *  again also closes it for them (then deploy the app with "owner" too: the
 *  gate would go on selling) */
export const COMPUTER_MAY_OPEN: boolean = false;
let mayOpen = COMPUTER_MAY_OPEN;
export const computerMayOpen = (): boolean => mayOpen;
/** The tests' own setting */
export const setComputerMayOpen = (on: boolean): void => void (mayOpen = on);
export const COMPUTER_CLOSED = `"computer": "open" isn't allowed yet: only "owner" (the companies of this app's own owner).`;
export const COMPUTER_ONLY = `"computer" (a cloud computer) is only for the platform's own app "${COMPUTER_APP}".`;

const ownerOf = (db: D1Database, companyId: string) =>
  db.prepare(`SELECT c.user_id AS id, u.email AS email FROM company c JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`).bind(companyId).first<{ id: string; email: string | null }>();

/** May this app have the binding? Asked at the deploy and again at every call */
export const computerAllowed = (companyId: string, app: string): boolean => app === COMPUTER_APP && companyId === COMPUTER_COMPANY;

const OPS = ["account", "grant", "run", "jobs", "stop", "peek", "write", "get", "save", "link", "unlink", "off"] as const;
type Op = (typeof OPS)[number];
const no = (code: string, error: string): Answer => ({ error, code });
/** Our short commands: none waits longer than WAIT.short, unless it says so */
const boxSh = (box: Box, cmd: string, o: Record<string, unknown> & { ms?: number } = {}) => boxShell(box, cmd, { ms: WAIT.short, ...o });
/** A short text of ours into a command, as long at most */
const textIn = (box: Box, cmd: string, text: string) => inTime(WAIT.short, (signal) => boxIn(box, cmd, new Blob([text]).stream(), signal));
/** The switch that stops them all */
const allStopped = (env: Env) => env.COMPUTERS_STOP === "1" || env.COMPUTERS_STOP === "true";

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
    if (!theirs || (!own && !(p.access === "open" && mayOpen))) return no("no", "This app isn't open to other companies yet.");
    if (!env.COMPUTERS || (env as { LOCAL_DEV?: string }).LOCAL_DEV) return no("no", "There are no computers on this server.");
    // What the app will send to an AI model (`ai`: the sound for captions) is
    // the caller's. The hold of the app's env.AI asks the app's own company
    // (apps.ts aiHold), which can't say yes for another one
    if (allStopped(env)) return no("limit", OUT.halt);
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

// ---------- A company's own computer ----------

/** May this company have its own computer (the tool "computer")? For now
 *  only the companies of the platform's own founder: whoever owns
 *  ComputerPlease. COMPUTER_MAY_OPEN doesn't open this one */
export async function computerFor(env: Env, companyId: string): Promise<boolean> {
  const [ours, theirs] = await Promise.all([ownerOf(env.DB, COMPUTER_COMPANY), ownerOf(env.DB, companyId)]);
  return !!ours && ours.id === theirs?.id;
}
/** Who asked for a job: files move with this connection's rights, checked again each time */
export interface OwnBy {
  grantId: string;
  origin: string;
}
/** What the object asks of its company (company-do.ts computerDoor); limit:
 *  the founder's click on a higher one (wallet-tools.ts walletPage) */
export type DoorOp = "hold" | "settle" | "in" | "out" | "save" | "limit";
export interface DoorArgs {
  id?: string;
  ms?: number;
  path?: string;
  by?: OwnBy;
  bytes?: Uint8Array;
  usd?: number;
}
export type DoorAnswer = { error?: string; bytes?: Uint8Array; url?: string; saved?: string };

/** One call to the company's own computer, from its own tools only
 *  (mcp/tools/computer.ts). Another object than the one it has with
 *  ComputerPlease; its minutes are the wallet's (ComputerWork.topUp). */
export async function ownComputer(env: Env, companyId: string, op: "run" | "jobs" | "stop" | "peek" | "off", args: Record<string, unknown>): Promise<Answer> {
  try {
    if (!(await computerFor(env, companyId)) || !env.COMPUTERS || (env as { LOCAL_DEV?: string }).LOCAL_DEV) return no("no", OWN_CLOSED);
    if (allStopped(env)) return no("limit", OUT.halt);
    const ns = inRegion(env.COMPUTERS, await companyRegion(env, companyId));
    return await (ns.get(ns.idFromName(`own:${companyId}`)) as unknown as ComputerWork).op(companyId, op, args, true);
  } catch (e) {
    console.error("computer", op, String((e as Error)?.message || e).slice(0, 200));
    return no("failed", "Something went wrong on our side. Try again in a minute.");
  }
}

/** A result by its link (op "link"), for anyone who has it: a range too, so a video plays */
export async function computerFile(env: Env, p: AppComputerProps, token: string, range?: string | null): Promise<Response> {
  const none = () => new Response("This link doesn't work (any more).", { status: 404 });
  const m = /^([de])([0-9a-f]{64})([0-9a-f]{32})$/.exec(String(token));
  if (!m || !env.COMPUTERS || !env.FILES || allStopped(env) || !computerAllowed(p.companyId, p.app)) return none();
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

/** What a request reserves at a time when its length isn't said */
const WAY_STEP = 8 * 1024 * 1024;

/** One request of a computer (ComputerWay). Its own object says before bytes
 *  leave whether they may, and counts them by host: at the start, every 8 MB
 *  or 5 seconds, and at the end. So a computer that goes off, or has sent its
 *  day's most, sends nothing more, however many requests it makes at once */
export async function wayOut(request: Request, env: Env, p: WayProps | undefined, waitUntil: (p: Promise<unknown>) => void): Promise<Response> {
  const url = new URL(request.url);
  if (url.hostname === TOOLS_HOST) return toolFile(request, env.FILES!);
  const stop = (why: string) => new Response(`Blocked: ${why}.`, { status: 403 });
  const why = wayBlocked(url);
  if (why) return stop(why);
  // (its bytes couldn't be counted)
  if (request.headers.has("upgrade")) return stop("no WebSockets");
  if (!p?.id || !env.COMPUTERS) return stop("whose computer this is isn't known");
  let head = url.href.length;
  request.headers.forEach((v, k) => (head += k.length + v.length + 4));
  let sent = 0;
  let told = 0;
  let may = 0;
  let asked = 0;
  try {
    const ns = inRegion(env.COMPUTERS, await companyRegion(env, p.company));
    const own = ns.get(ns.idFromString(p.id)) as unknown as ComputerWork;
    const id = crypto.randomUUID();
    /** Says what was sent since the last time, and asks for room for `more` */
    const ask = async (more: number): Promise<boolean> => {
      const at = sent;
      const n = at - told;
      told = at;
      asked = Date.now();
      const ok = await own.way(p.company, url.hostname, id, n, more).catch((e) => {
        told -= n;
        throw e;
      });
      may = at + (ok ? more : 0);
      return ok;
    };
    const tell = (more: number) => waitUntil(ask(more).catch(() => console.error("computer: bytes out not counted")));
    const length = Number(request.headers.get("content-length")) || 0;
    if (!(await ask(head + (length || (request.body ? WAY_STEP : 0))))) return stop("this computer is going off, or sent as much as it may in a day");
    sent = head;
    let body: ReadableStream | undefined;
    if (request.body) {
      const through: TransformStream = length ? new FixedLengthStream(length) : new TransformStream();
      body = through.readable;
      const count = new TransformStream<Uint8Array, Uint8Array>({
        async transform(c, out) {
          if (sent + c.byteLength > may || sent - told >= WAY_STEP || Date.now() - asked > 5_000)
            if (!(await ask(Math.max(c.byteLength, length ? head + length - sent : WAY_STEP)))) throw new Error("it may send no more");
          sent += c.byteLength;
          out.enqueue(c);
        }
      });
      waitUntil(
        request.body
          .pipeThrough(count)
          .pipeTo(through.writable)
          .catch(() => {})
          .then(() => tell(0))
      );
    }
    // (a redirect goes back to the computer: its next request is checked as this one)
    // (a site can answer before it has the whole body: what is left stays reserved)
    return await fetch(new Request(request, { redirect: "manual", ...(body ? { body, duplex: "half" } : {}) } as RequestInit)).finally(() => tell(Math.max(0, may - sent)));
  } catch {
    return new Response("That site didn't answer.", { status: 502 });
  }
}

// ---------- The object ----------

interface State {
  company: string;
  /** The company's own (ownComputer): its minutes are the wallet's */
  own?: boolean;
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
  /** What the last save couldn't keep: said with every state until one keeps all (from before a start: as long as it is on) */
  unkept?: string;
  disk?: string;
  savedAt?: number;
  /** Ask again then whether the company is still there */
  askAt?: number;
  /** Since when every look at it failed */
  hung?: number;
  /** Starting: it is on, with its tools; /work comes next */
  up?: boolean;
  /** How far /work is put back (by path), and what we no longer have */
  back?: { path: string; lost: string[] };
  renewAt?: number;
  /** All is done but the container itself, tried until it is gone; the note for then */
  over?: string;
  /** The company was deleted for good: tried until everything is gone */
  gone?: boolean;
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
  /** The company's own: the end of what it printed, as JSON (Printed), for when it is off */
  out: string | null;
}
interface Printed {
  output?: string;
  cut?: boolean;
  log?: string;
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
  halt: "All computers are stopped for a while. Your files in /work are kept for 7 days. Try again later.",
  trash: "This company is in the trash, so the computer stopped. Its files in /work are kept for 7 days.",
  closed: "This app isn't open to other companies, so the computer stopped. Your files in /work are kept for 7 days.",
  idle: "It went to sleep after a few minutes without work. Your files in /work are kept; anything you call starts it again.",
  asked: "It was turned off. Your files in /work are kept; anything you call starts it again.",
  credit: "The minutes are used up, so it stopped. Your files in /work are kept for 7 days: buy minutes and go on where you were.",
  long: "It was on for 6 hours at a stretch and stopped. Your files in /work are kept; anything you call starts it again.",
  month: "This company used its hours for this month (40 in 30 days). Your files in /work are kept for 7 days.",
  busy: "All computers are in use right now, so it stopped. Your files in /work are kept; try again in a while.",
  gone: "The computer went away by itself (a fault on our side, or something on it stopped it). Files since the last save are lost; the time was given back."
};
export const OWN_CLOSED = "The computer isn't available for this company yet.";
const RETRY = "The computer couldn't be started. Nothing was counted. Try again in a few minutes.";
/** Before what wasn't kept, once the computer started again without it */
const BEFORE = "When it last went off, files were lost, and what is in /work can be older. ";
const UNKEPT = "Files since the last save couldn't be kept.";
const TICK = 5_000;
const SNAPSHOT_MS = 14 * DAY;
/** What a job is, kept with it. A "run" of the company's own computer has
 *  its files in and out around the command (step) */
interface JobArg {
  cmd?: string;
  path?: string;
  url?: string;
  files?: string[];
  saves?: { from: string; to: string }[];
  by?: OwnBy;
  step?: "in" | "cmd" | "out";
  /** Its computer goes off once it is done well, by itself (tick) */
  off?: boolean;
  /** The command of the look asked with it: done before that, for a later answer (Seen) */
  look?: string;
}
/** The last look done for a job whose computer went off: one, under "seen" */
interface Seen {
  id: string;
  cmd: string;
  answer: Answer;
}
const argOf = (j: Job) => JSON.parse(j.arg) as JobArg;
const offOf = (a: Record<string, unknown>): Pick<JobArg, "off" | "look"> => (a.off ? { off: true, ...(a.look ? { look: String(a.look) } : {}) } : {});
/** Files are moving, no command runs */
const moving = (j: Job) => j.kind !== "run" || ["in", "out"].includes(argOf(j).step ?? "");
/** A result up to this size goes to its company in one call (text becomes a
 *  document there); a larger one by an upload link */
const DIRECT_BYTES = 10 * 1024 * 1024;
/** The small files in one, on their way to or from what is kept: a name for
 *  each time, as a save that was ended may still be clearing up */
const smallTar = () => `${CTL}/small-${crypto.randomUUID()}.tar`;
/** Without room to pack them they are read from the script, which runs again
 *  for each part: only for this much */
const UNPACKED = 256 * 1024 * 1024;
/** A file that breaks off on its way is sent this often */
const TRANSFER_TRIES = 4;
/** A message of ours, for the caller */
class Said extends Error {}
/** A download's next piece isn't of the file it began with */
class Changed extends Error {}

export class ComputerWork {
  private store: DurableObjectStorage;
  private sql: SqlStorage;
  private box?: Box;
  /** Transfers this instance is busy with, by job */
  private live = new Map<string, AbortController>();
  private polling: Promise<void> | null = null;
  private saving: Promise<unknown> | null = null;
  /** The company's own computer (State.own) */
  private own = false;
  /** Calls that may just have got minutes for a start that comes */
  private asking = 0;
  /** Looks (peek) that are going on: no jobs, but "off" of another chat waits for them */
  private looking = 0;
  /** Jobs whose start is under way */
  private launching = new Set<string>();
  /** Our scripts of this version are on it: not when it was on before a release */
  private scripts = false;
  private holding: Promise<void> | null = null;
  /** Why the company gave no more minutes */
  private refused?: string;
  private stopSaving?: AbortController;
  /** Since when an alarm works; 0: none does */
  private working = 0;
  /** Bytes requests of its programs may still send (wayOut), by request */
  private held = new Map<string, { n: number; at: number }>();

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
      `jobs (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, arg TEXT NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL, began INTEGER, ended INTEGER, exit INTEGER, most INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0, note TEXT, result TEXT, out TEXT)`,
      `kept (path TEXT PRIMARY KEY, key TEXT NOT NULL, size INTEGER NOT NULL, mtime REAL NOT NULL, sign TEXT)`,
      `links (token TEXT PRIMARY KEY, key TEXT NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL, type TEXT NOT NULL, ends INTEGER NOT NULL)`,
      // Held minutes that are over, until the company heard what they used
      `owed (id TEXT PRIMARY KEY, ms INTEGER NOT NULL)`,
      // What its own programs sent, by host and day (30 days)
      `way (day TEXT NOT NULL, host TEXT NOT NULL, n INTEGER NOT NULL, bytes INTEGER NOT NULL, PRIMARY KEY (day, host))`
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
  /** Bytes that left the computer, on its last run. Storing /work counts for
   *  the day's most only (`asTime` false): it is ours to do, not asked for */
  private chargeOut(bytes: number, asTime = true): void {
    const r = this.rows<{ id: number }>(`SELECT id FROM runs ORDER BY id DESC LIMIT 1`)[0];
    if (!r) return;
    this.sql.exec(`UPDATE runs SET out = out + ? WHERE id = ?`, bytes, r.id);
    if (asTime) this.take(r.id, this.outMs(bytes), Date.now(), 0);
  }
  /** What the computer's own programs sent (one request, by its id), and may
   *  it send so many more? Those are reserved until it says more, a minute at
   *  most. Before it is ready (its tools) and while it goes off it costs no time */
  async way(company: string, host: string, id: string, sent: number, more: number): Promise<boolean> {
    const s = await this.state();
    if (s?.company !== company) return false;
    if (sent > 0) {
      const day = new Date().toISOString().slice(0, 10);
      const many = this.rows<{ n: number }>(`SELECT COUNT(*) AS n FROM way WHERE day = ?`, day)[0].n >= 1000 && !this.rows(`SELECT 1 FROM way WHERE day = ? AND host = ?`, day, host).length;
      this.sql.exec(`INSERT INTO way (day, host, n, bytes) VALUES (?, ?, 1, ?) ON CONFLICT (day, host) DO UPDATE SET n = n + 1, bytes = bytes + excluded.bytes`, day, many ? "(others)" : host.slice(0, 253), sent);
      this.chargeOut(sent, !!this.run());
    }
    this.held.delete(id);
    if (!(more > 0) || allStopped(this.bindings) || !["boot", "ready"].includes(s.phase) || !this.outLeft(more)) return false;
    this.held.set(id, { n: more, at: Date.now() });
    return true;
  }
  private oldWay = (now: number) => void this.sql.exec(`DELETE FROM way WHERE day < ?`, new Date(now - 30 * DAY).toISOString().slice(0, 10));
  private outToday(): number {
    return Number(this.rows<{ n: number | null }>(`SELECT SUM(out) AS n FROM runs WHERE seen > ?`, Date.now() - DAY)[0]?.n ?? 0);
  }
  /** May this many bytes still go out today? Counted time can't cover them when none is left */
  private outLeft(bytes: number): boolean {
    let held = 0;
    for (const [id, h] of this.held) h.at < Date.now() - MIN ? this.held.delete(id) : (held += h.n);
    return this.outToday() + held + bytes <= L.outDayBytes;
  }
  /** The run is over: at least leastMs; gone by itself: its time back, within limits */
  private endRun(why: string, now: number): void {
    const r = this.run();
    if (!r) return;
    if (why === "gone") {
      const back = Math.max(0, Math.min(r.used, L.backMs, L.backMonthMs - this.month(now, "back")));
      this.sql.exec(`UPDATE runs SET back = ? WHERE id = ?`, back, r.id);
      if (back && !this.own) this.grant(`back-${r.id}`, back, 90, now);
      // (held minutes of this run, not told yet: they just weren't used)
      let give = this.own ? back : 0;
      for (const g of this.rows<{ id: string; n: number }>(`SELECT id, ms - left AS n FROM grants WHERE id LIKE 'hold-%' ORDER BY at DESC`)) {
        const n = Math.min(give, g.n);
        this.sql.exec(`UPDATE grants SET left = left + ? WHERE id = ?`, n, g.id);
        give -= n;
      }
    } else if (r.used < L.leastMs) this.take(r.id, L.leastMs - r.used, now, now);
    this.sql.exec(`UPDATE runs SET ended = ?, why = ? WHERE id = ?`, now, why, r.id);
    this.oldWay(now);
  }
  /** One line per run in our logs: who, how long, how much its own programs sent and where to */
  private told(s: State, why: string): void {
    const r = this.rows<{ ready: number; ended: number; used: number; out: number }>(`SELECT ready, ended, used - back AS used, out FROM runs ORDER BY id DESC LIMIT 1`)[0];
    const hosts = this.rows<{ host: string; bytes: number }>(`SELECT host, SUM(bytes) AS bytes FROM way WHERE day >= ? GROUP BY host ORDER BY bytes DESC LIMIT 5`, new Date(r?.ready ?? 0).toISOString().slice(0, 10));
    if (r) console.log("computer run", JSON.stringify({ company: s.company, why, seconds: Math.round((r.ended - r.ready) / 1000), counted: Math.round(r.used / 1000), out: r.out, hosts }));
  }
  /** Minutes the app gives, once per id */
  private grant(id: string, ms: number, days: number, now = Date.now()): boolean {
    return this.rows(`INSERT INTO grants (id, ms, left, at, ends) VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING RETURNING id`, id, ms, ms, now, now + days * DAY).length > 0;
  }

  // ---------- The company's own: minutes from its wallet ----------
  //
  // Held there in blocks (apps.ts computerHold) before they are used, a
  // grant "hold-..." here; told what was used once the computer is off. Each
  // id counts once there, so telling it again is safe. What the company
  // never hears about costs nothing (usage.ts expireHolds).

  private async door(op: DoorOp, a: DoorArgs): Promise<DoorAnswer> {
    return (companyDo(this.bindings, (await this.state())!.company) as unknown as { computerDoor(op: DoorOp, a: DoorArgs): Promise<DoorAnswer> }).computerDoor(op, a);
  }
  /** Asks for minutes when fewer than `need` are left; the app's come from its grants */
  private async topUp(need: number = L.leastMs): Promise<void> {
    if (!this.own || this.charge() >= need) return;
    await (this.holding ??= this.hold(Math.max(L.holdMs, need)).finally(() => (this.holding = null)));
  }
  private async hold(ms: number): Promise<void> {
    const id = `hold-${crypto.randomUUID()}`;
    // First here, as nothing used: when the answer gets lost, the alarm lets it go
    this.sql.exec(`INSERT INTO owed (id, ms) VALUES (?, 0)`, id);
    const at = await this.store.getAlarm();
    if (at === null || at > Date.now() + MIN) await this.store.setAlarm(Date.now() + MIN);
    const r = await this.door("hold", { id, ms }).catch(() => ({ error: "The wallet didn't answer: try again in a minute.", lost: true }));
    this.refused = r.error;
    if (r.error && "lost" in r) return;
    this.store.transactionSync(() => {
      this.sql.exec(`DELETE FROM owed WHERE id = ?`, id);
      if (!r.error) this.grant(id, ms, 2);
    });
  }
  /** Off or going off (its time stopped; a container that won't go is ours to
   *  pay), and nothing waits: what the held minutes were used for, to the company */
  private async settle(): Promise<void> {
    const s = await this.state();
    if (!s || !this.own || this.holding) return;
    // (a container that won't go can take long: what waits asks for its own minutes when it starts)
    const stuck = s.phase === "closing" && s.over !== undefined;
    if ((s.phase === "off" || s.phase === "closing") && !this.run() && (stuck || (!this.asking && !this.rows(`SELECT 1 FROM jobs WHERE state = 'queued' LIMIT 1`).length)))
      this.store.transactionSync(() => {
        this.sql.exec(`INSERT INTO owed (id, ms) SELECT id, ms - left FROM grants WHERE id LIKE 'hold-%'`);
        this.sql.exec(`DELETE FROM grants WHERE id LIKE 'hold-%'`);
      });
    for (const o of this.rows<{ id: string; ms: number }>(`SELECT id, ms FROM owed`)) {
      await this.door("settle", o);
      this.sql.exec(`DELETE FROM owed WHERE id = ?`, o.id);
    }
  }
  private unsettled = (): boolean => this.own && this.rows(`SELECT id FROM owed UNION SELECT id FROM grants WHERE id LIKE 'hold-%' LIMIT 1`).length > 0;
  /** Why it is off or can't start, in this computer's words */
  private why(code: string): string {
    if (this.own && code === "credit") return `${this.refused ?? "There is no money for more minutes."} The computer is off; files in ${WORK} are kept for 7 days.`;
    return this.own && code === "closed" ? OWN_CLOSED : OUT[code];
  }

  // ---------- Calls ----------

  /** The one door: every command (run, peek), text (write) and file in (get)
   *  or out (save, link) a company asks for passes here before anything
   *  happens. A check of what is asked belongs here. Bytes pass in more
   *  places: our own transfers in fetchIn, saveTo and makeLink, short answers
   *  in peek, and whatever a command itself loads or sends (curl, pip, git)
   *  only in wayOut, counted by host in the table way. */
  async op(company: string, op: Op, a: Record<string, unknown>, own = false): Promise<Answer> {
    this.asking++;
    try {
      return await this.answer(company, op, a, own);
    } finally {
      this.asking--;
    }
  }
  private async answer(company: string, op: Op, a: Record<string, unknown>, own: boolean): Promise<Answer> {
    const now = Date.now();
    let s = await this.state();
    if (!s) await this.store.put("s", (s = { company, ...(own ? { own } : {}), phase: "off", since: now, tries: 0, touched: now }));
    this.own = !!s.own;
    // (its name has the company in it: another one here is a mistake of ours)
    if (s.company !== company) throw new Error("computer: another company");
    // (an alarm can get lost: without one nothing here ends)
    if (s.phase !== "off" && (await this.store.getAlarm()) === null) await this.store.setAlarm(now);
    if (op === "account") return this.account(s, now);
    if (op === "grant") {
      const id = String(a.id ?? "");
      const minutes = Number(a.minutes);
      const days = Number(a.days);
      // (back- and hold-: the platform's own bookings; one of the app's there would block them)
      if (!/^(?!back-|hold-)[A-Za-z0-9._:-]{1,120}$/.test(id) || !(minutes > 0 && minutes <= 6000) || !(days > 0 && days <= 400)) return no("bad", "Not a grant.");
      const made = this.grant(id, Math.round(minutes * 60_000), days, now);
      return { ...this.account((await this.state())!, now), made };
    }
    if (op === "jobs") return this.jobs(a);
    if (op === "off") {
      for (const end = now + WAIT.short; a.unlessBusy && this.looking && Date.now() < end; s = (await this.state()) ?? s) await new Promise((r) => setTimeout(r, 200));
      if (s.phase === "off" || (a.unlessBusy && this.rows(`SELECT 1 FROM jobs WHERE state IN ('queued', 'running') LIMIT 1`).length)) return this.account(s, now);
      // What waits goes too, now: what is asked after this starts it again
      this.endAll("queued", OUT.asked);
      await this.set(s, { want: "asked" });
      await this.store.setAlarm(now);
      return { ...this.account(s, now), computer: "going off" };
    }
    if (op === "stop") return this.stop(String(a.id ?? ""));
    if (op === "unlink") {
      const token = /(?:^|\/)([de][0-9a-f]{96})(?:$|\/)/.exec(String(a.link ?? ""))?.[1] ?? "";
      const l = this.rows<{ key: string }>(`SELECT key FROM links WHERE token = ?`, token)[0];
      if (!l) return no("bad", "There is no such link of this company, or it ended already.");
      await this.bindings.FILES!.delete(l.key);
      this.sql.exec(`DELETE FROM links WHERE token = ?`, token);
      return { removed: true };
    }

    // (its computer went off by itself: what was seen before that)
    if (op === "peek" && a.job && (s.phase !== "ready" || s.want)) {
      const seen = (await this.store.get("seen")) as Seen | undefined;
      if (seen && seen.id === a.job && seen.cmd === a.cmd) return seen.answer;
    }
    // The rest needs a computer that is on, so time to spend
    await this.topUp();
    if (this.charge() < L.leastMs) return no("credit", this.why("credit"));
    if (this.month(now, "used") >= L.monthMs) return no("limit", OUT.month);
    await this.set(s, { touched: now });
    if (op === "peek" || op === "write") {
      if (!(await this.wake(s))) return { starting: true, computer: s.phase === "closing" || s.want ? "going off, then on again" : "starting" };
      if (op === "write") return this.write(a);
      this.looking++;
      return this.peek(a).finally(() => void this.looking--);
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
      ...(s.note || s.unkept ? { note: [s.note, s.unkept].filter(Boolean).join(" ") } : {}),
      ...(s.phase === "off" && this.rows(`SELECT 1 FROM kept LIMIT 1`).length ? { filesKeptUntil: new Date(s.touched + L.keepMs).toISOString() } : {})
    };
  }

  /** Is it on? Starts it when it isn't */
  private async wake(s: State): Promise<boolean> {
    if (s.phase === "ready" && this.box?.running && !s.want) return true;
    // (turned off while it started, now asked for again)
    if (s.phase === "boot" && s.want) await this.set(s, { want: undefined });
    if (s.phase === "off") await this.again(s);
    await this.store.setAlarm(Date.now());
    return false;
  }

  /** From off to starting. What got lost when it went away by itself is said until a save keeps all, too */
  private again = (s: State) => this.set(s, { phase: "boot", since: Date.now(), tries: 0, note: undefined, want: undefined, unkept: s.unkept ?? (s.note === OUT.gone ? UNKEPT : undefined) });

  private async add(kind: Job["kind"], a: Record<string, unknown>, s: State, now: number): Promise<Answer> {
    // The same word again (a call whose answer got lost): the job there is
    if (a.order !== undefined && !/^[A-Za-z0-9._-]{1,80}$/.test(String(a.order))) return no("bad", 'order is a word of your own, like "cut-1".');
    const hash = a.order === undefined ? null : new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${kind} ${a.order}`)));
    const id = hash ? "o" + [...hash.slice(0, 10)].map((b) => b.toString(16).padStart(2, "0")).join("") : "j" + crypto.randomUUID().replace(/-/g, "").slice(0, 10);
    if (hash && this.rows(`SELECT 1 FROM jobs WHERE id = ?`, id).length) return { ...(await this.jobs({ id, wait: a.wait })), again: "This order was given before: this is that job. For a new one use a new word." };
    // (the company's own: the same work again while it runs, as when an answer got lost)
    const extra: JobArg = this.own && kind === "run" ? { files: a.files as string[], saves: a.saves as JobArg["saves"], by: a.by as OwnBy, step: (a.files as string[]).length ? "in" : "cmd", ...offOf(a) } : {};
    const same = extra.step && this.rows<{ id: string }>(`SELECT id FROM jobs WHERE state IN ('queued', 'running') AND json_extract(arg, '$.cmd') = ? AND json_extract(arg, '$.files') = ? AND json_extract(arg, '$.saves') = ?`, String(a.cmd), JSON.stringify(a.files), JSON.stringify(a.saves))[0];
    // (its `off` stays as it was: whoever asked first may go on after it)
    if (same) return this.jobs({ id: same.id, wait: a.wait });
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
    const line = String(a.name || (kind === "run" ? cmd.trim().split("\n")[0] : `${kind} ${path}`)).replace(/[\u0000-\u001f]/g, " ");
    const name = line.length > 80 ? `${line.slice(0, 79)}…` : line;
    this.sql.exec(`INSERT INTO jobs (id, kind, name, arg, state, at, most) VALUES (?, ?, ?, ?, 'queued', ?, ?)`, id, kind, name, JSON.stringify({ ...(kind === "run" ? { cmd } : { path }), ...(url ? { url } : {}), ...extra }), now, Math.round(minutes * 60_000));
    // (the last 200 jobs are remembered)
    this.sql.exec(`DELETE FROM jobs WHERE state NOT IN ('queued', 'running') AND id NOT IN (SELECT id FROM jobs ORDER BY at DESC LIMIT 200)`);
    if (await this.wake(s)) await inTime(WAIT.call, () => this.startJobs()).catch(() => {});
    return this.jobs({ id, wait: a.wait });
  }

  /** The jobs, or one with the end of its output; waits up to `wait` seconds for it to end */
  private async jobs(a: Record<string, unknown>): Promise<Answer> {
    const until = Date.now() + Math.min(10, Math.max(0, Number(a.wait) || 0)) * 1000;
    const id = a.id ? String(a.id) : null;
    const find = () => this.rows<Job>(`SELECT * FROM jobs WHERE id = ?`, id)[0];
    if (id && !find()) return no("bad", "There is no such job (the last 200 are remembered).");
    if (id && this.own && a.off) this.sql.exec(`UPDATE jobs SET arg = json_patch(arg, ?) WHERE id = ? AND state IN ('queued', 'running')`, JSON.stringify(offOf(a)), id);
    if (id && this.own && a.off === false) this.sql.exec(`UPDATE jobs SET arg = json_remove(arg, '$.off', '$.look') WHERE id = ?`, id);
    for (;;) {
      const s = (await this.state())!;
      if (s.phase === "ready" && this.box?.running) await inTime(WAIT.call, () => this.poll()).catch(() => {});
      const j = id ? find() : null;
      if (j && ["queued", "running"].includes(j.state) && Date.now() < until) {
        await new Promise((r) => setTimeout(r, 400));
        continue;
      }
      const now = Date.now();
      const acc = this.account((await this.state())!, now);
      if (!j) return { ...acc, jobs: this.rows<Job>(`SELECT * FROM jobs ${a.grantId ? `WHERE json_extract(arg, '$.by.grantId') = ? ` : ""}ORDER BY at DESC, rowid DESC LIMIT 15`, ...(a.grantId ? [String(a.grantId)] : [])).map((x) => this.shown(x, now)) };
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
      ...(j.result ? (JSON.parse(j.result) as object) : {}),
      ...(argOf(j).off ? { off: true } : {})
    };
  }
  private async output(j: Job): Promise<Printed> {
    if (j.out) return JSON.parse(j.out) as Printed;
    const log = `${WORK}/.jobs/${j.id}.log`;
    if (!this.box?.running) return {};
    try {
      // (progress lines that overwrite themselves: only what would be on the screen)
      const text = await boxSh(this.box, `wc -c < ${log}; tail -c 24000 ${log} | sed -e 's/.*\\r\\(.\\)/\\1/' | tail -c 8000`, { ms: WAIT.call });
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
      this.live.get(j.id)?.abort(new Said("Stopped, as asked."));
      if (j.kind === "run" && j.state === "running" && this.box?.running) await boxSh(this.box, jobKill([j.id])).catch(() => {});
    }
    return this.jobs({ id });
  }
  /** A job's end, once; its link is forgotten */
  private end(id: string, state: Job["state"], note: string | null, exit: number | null = null, result: object | null = null): void {
    this.sql.exec(`UPDATE jobs SET state = ?, note = ?, exit = ?, result = ?, ended = ?, arg = json_remove(arg, '$.url') WHERE id = ? AND state IN ('queued', 'running')`, state, note, exit, result ? JSON.stringify(result) : null, Date.now(), id);
  }

  private endAll(state: "queued" | "running", note: string, as: "stopped" | "failed" = "stopped"): Job[] {
    const all = this.rows<Job>(`SELECT * FROM jobs WHERE state = ?`, state);
    for (const j of all) {
      this.end(j.id, as, note);
      this.live.get(j.id)?.abort(new Said(note));
    }
    return all;
  }

  /** One short command, its output's bytes (a frame, the end of a file) */
  private async peek(a: Record<string, unknown>): Promise<Answer> {
    const r = await inTime(WAIT.short, async (signal) =>
      (await this.box!.exec(["bash", "-c", `cd ${WORK} && timeout 12 bash -c ${shq(String(a.cmd ?? ""))} 2>${CTL}/peek.err | head -c ${L.peekBytes + 1}; exit \${PIPESTATUS[0]}`], { stdout: "pipe", stderr: "ignore", env: JOB_ENV, signal })).output()
    );
    if (r.stdout.byteLength > L.peekBytes) return no("large", "That is more than 1 MB: ask for less, or make it smaller.");
    if (r.exitCode !== 0) return { ...no("command", await boxSh(this.box!, `tail -c 1500 ${CTL}/peek.err`).catch(() => "")), exit: r.exitCode };
    this.chargeOut(r.stdout.byteLength);
    return { bytes: r.stdout };
  }
  private async write(a: Record<string, unknown>): Promise<Answer> {
    const path = workPath(a.path);
    if (!path) return no("bad", `path is a file in ${WORK}, like "captions.srt".`);
    const text = String(a.text ?? "");
    const code = await textIn(this.box!, `mkdir -p "$(dirname ${shq(path)})" && cat > ${shq(path)}`, text);
    return code === 0 ? { path, written: new TextEncoder().encode(text).length } : no("command", "It couldn't be written: the disk may be full.");
  }

  // ---------- Jobs on the computer ----------

  private async startJobs(): Promise<void> {
    const box = this.box!;
    for (;;) {
      // (going off, asked before each one: what waits was asked after that, and starts it again)
      const s = await this.state();
      if (s?.phase !== "ready" || s.want) return;
      const running = this.rows<{ id: string }>(`SELECT id FROM jobs WHERE state = 'running'`);
      // (setup.sh first: the others may need what it installs)
      if (running.length >= L.jobs || running.some((r) => r.id.startsWith("setup"))) return;
      // Taken before anything is awaited, so two calls never start one job twice
      const j = this.rows<Job>(`UPDATE jobs SET state = 'running', began = ? WHERE id = (SELECT id FROM jobs WHERE state = 'queued' ORDER BY (id LIKE 'setup%') DESC, at, rowid LIMIT 1) RETURNING *`, Date.now())[0];
      if (!j) return;
      if (moving(j)) this.move(j);
      else await this.launch(box, j);
    }
  }
  private launch(box: Box, j: Job): Promise<void> {
    this.launching.add(j.id);
    return this.launched(box, j).finally(() => {
      this.launching.delete(j.id);
      // (its time counts from here)
      this.sql.exec(`UPDATE jobs SET began = ? WHERE id = ? AND state = 'running'`, Date.now(), j.id);
    });
  }
  private launched = (box: Box, j: Job): Promise<void> =>
    this.startRun(box, j).catch(async (e) => {
      // (it may have begun all the same: ended before anyone hears it failed. Not possible: poll says what became of it)
      const ended = await boxSh(box, jobDrop(j.id)).then(() => true, () => false);
      if (ended) this.end(j.id, "failed", e instanceof BoxSlow ? "The computer gave no answer. Try again in a minute." : "It couldn't be started: the disk may be full. Look with: df -h /work; ls -la /work");
    });
  /** On to a job's next step, unless it was ended meanwhile */
  private next(id: string, step: "cmd" | "out"): Job | undefined {
    return this.rows<Job>(`UPDATE jobs SET arg = json_set(arg, '$.step', ?), tries = 0, began = ? WHERE id = ? AND state = 'running' RETURNING *`, step, Date.now(), id)[0];
  }
  private async startRun(box: Box, j: Job): Promise<void> {
    const { cmd } = JSON.parse(j.arg) as { cmd: string };
    if (!this.scripts) this.scripts = (await textIn(box, PUT, SCRIPTS).catch(() => 1)) === 0;
    // (4 MB in reserve: on a full disk the command that empties it still fits)
    const spare = `${CTL}/spare`;
    const write = () => textIn(box, `cat > ${CTL}/${j.id}.sh && { [ -f ${spare} ] || head -c 4194304 /dev/zero > ${spare} 2>/dev/null || rm -f ${spare}; }`, cmd + "\n");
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
    const tooLong = (j: Job) => `Stopped after ${Math.round(j.most / 60_000)} minutes, the most it was given (minutes, up to ${L.jobMostMs / 60_000}).`;
    for (const j of all.filter(moving)) {
      if (now - (j.began ?? now) > j.most) {
        this.end(j.id, "stopped", tooLong(j));
        this.live.get(j.id)?.abort(new Said(tooLong(j)));
        if (!this.live.has(j.id)) await this.dropPart(j);
        await this.set((await this.state())!, { touched: now });
        continue;
      }
      if (this.live.has(j.id)) continue;
      // This object restarted during a transfer: once more from the start
      if (j.tries >= 2) {
        this.end(j.id, "failed", "Our server restarted twice during this transfer, so it was given up. Ask for it again, with a new link.");
        await this.dropPart(j);
      } else this.move(j);
    }
    // (one that is being started has no process yet: not gone)
    const jobs = all.filter((x) => !moving(x) && !this.launching.has(x.id));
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
        // (kept here too: whoever asks later may find the computer off)
        const said = this.own ? await this.output(j) : {};
        if (said.output !== undefined) this.sql.exec(`UPDATE jobs SET out = ? WHERE id = ?`, JSON.stringify(said), j.id);
        // It ended well: its results to the company's files, then it is done
        const out = code === 0 && argOf(j).saves?.length ? this.next(j.id, "out") : undefined;
        if (out) {
          this.move(out, { seconds: Math.round((now - (j.began ?? now)) / 1000) });
          continue;
        }
        this.end(j.id, code === 0 ? "done" : "failed", code === 0 ? null : (code === 137 ? "It was killed, mostly for using too much memory (12 GB)." : "It ended with an error: read the output.") + full, code);
        ended = true;
      } else if (now - (j.began ?? now) > j.most) {
        late.push(j.id);
        this.end(j.id, "stopped", tooLong(j));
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

  /** Where a file is really written: its folder made, links followed as a
   *  program would, so a link stays one; never a folder, never outside /work */
  private async place(path: string): Promise<string> {
    const long = (p: string) => new TextEncoder().encode(p.split("/").pop()).length > 255;
    if (long(path)) throw new Said("Its name is too long for the computer: at most 255 bytes. Give it a shorter one.");
    const [said, ...rest] = (
      await boxSh(
        this.box!,
        `p=${shq(path)}; mkdir -p "$(dirname "$p")" 2>/dev/null; w=$(readlink -f ${WORK}); if ! r=$(readlink -f "$p"); then echo none; else case "$r" in "$w"/*) if [ -e "$r" ] && [ ! -f "$r" ]; then echo folder; else printf 'at %s/' "\${r#"$w"/}"; fi;; *) echo out;; esac; fi`
      )
    ).split(" ");
    const name = path.slice(WORK.length + 1);
    if (said.trim() === "folder") throw new Said(`"${name}" is a folder on the computer (or no plain file): move it away first, or give the file another name.`);
    if (said.trim() === "out") throw new Said(`"${name}" is a link to outside ${WORK} on the computer: remove the link first.`);
    const to = rest.join(" ").replace(/\/\s*$/, "");
    if (said !== "at" || !to || long(to)) throw new Said(`"${name}" can't be made on the computer: one of its folders is a file, a link leads nowhere, or the disk is full.`);
    return `${WORK}/${to}`;
  }
  /** ... and where it is until all of it came in: a short name of its own next to that */
  private partOf = (id: string, to: string) => `${to.slice(0, to.lastIndexOf("/"))}/.${id}.part`;
  /** A file that comes in, written next to its place (`write`: its size then)
   *  and put there when all of it is there: what was there stays until then,
   *  and gives it its mode (a script stays one). `to`: from place() */
  private async inPlace(id: string, to: string, write: (tmp: string) => Promise<number>): Promise<number> {
    const tmp = shq(this.partOf(id, to));
    const at = shq(to);
    try {
      const size = await write(this.partOf(id, to));
      const whole = await boxSh(this.box!, `[ "$(wc -c < ${tmp})" -eq ${size} ] && { [ ! -e ${at} ] || chmod "$(stat -c %a ${at})" ${tmp}; } && [ ! -d ${at} ] && mv -f ${tmp} ${at}`).then(() => true, () => false);
      if (!whole) throw new Said("The file couldn't be put in its place: something on the computer changed it while it came in. Try again with a new link.");
      return size;
    } catch (e) {
      await boxSh(this.box!, `rm -f ${tmp}`).catch(() => {});
      throw e;
    }
  }
  private async dropPart(j: Job): Promise<void> {
    const { path, files = [] } = argOf(j);
    const all = j.kind === "get" ? [path!] : files.map((f) => workPath(f)!);
    if (all.length) await boxSh(this.box!, all.map((f) => `r=$(readlink -f ${shq(f)}) && rm -f "$(dirname "$r")/.${j.id}.part"`).join("; ") + "; true").catch(() => {});
  }
  private move(j: Job, told: object = {}): void {
    const c = new AbortController();
    this.live.set(j.id, c);
    this.sql.exec(`UPDATE jobs SET tries = tries + 1 WHERE id = ?`, j.id);
    const arg = argOf(j) as JobArg & { path: string };
    // (stop and the most it may take end it here, wherever it waits)
    const work = inTime<object>(undefined, (signal) => (arg.step === "in" ? this.bringIn(j.id, arg, signal) : arg.step === "out" ? this.bringOut(arg, signal) : j.kind === "get" ? this.fetchIn(j.id, arg.path, arg.url!, signal) : j.kind === "save" ? this.saveTo(arg.path, arg.url!, signal) : this.makeLink(arg.path, signal)), c.signal);
    const done = work
      .then(async (r) => {
        if (arg.step !== "in") return this.end(j.id, "done", null, j.kind === "run" ? 0 : null, { ...told, ...r });
        // Its files are there: now its command
        const run = this.next(j.id, "cmd");
        if (run) await this.launch(this.box!, run);
      })
      .catch((e) => {
        // (never the link: only our own words)
        if (!(e instanceof Said)) console.error("computer", j.kind, String((e as Error)?.name || "error").slice(0, 40));
        this.end(j.id, "failed", e instanceof Said ? e.message : "The transfer failed on our side. Try again with a new link; if it goes on, send a smaller file, or the file in parts.");
      })
      .then(async () => {
        // (its next step may be under way already, with an entry of its own)
        if (this.live.get(j.id) === c) this.live.delete(j.id);
        const s = await this.state();
        if (s) await this.set(s, { touched: Date.now() });
      });
    this.ctx.waitUntil(done);
  }
  /** The company's files a command needs, at their own paths in /work */
  private async bringIn(id: string, arg: JobArg, signal: AbortSignal): Promise<object> {
    for (const path of arg.files!) {
      const to = workPath(path)!;
      const f = await this.door("in", { path, by: arg.by });
      if (f.error) throw new Said(`${path}: ${f.error}`);
      if (f.url) await this.fetchIn(id, to, f.url, signal);
      else {
        const at = await this.place(to).catch((e) => {
          throw e instanceof Said ? new Said(`${path}: ${e.message}`) : e;
        });
        await this.inPlace(id, at, (tmp) =>
          boxFill(this.box!, tmp, new Blob([f.bytes as Uint8Array<ArrayBuffer>]).stream(), { signal }).catch((e) => {
            throw e instanceof BoxFull ? new Said(`${path} couldn't be written: the disk may be full.`) : e;
          })
        );
      }
    }
    return {};
  }
  /** ... and its results, to the company's files */
  private async bringOut(arg: JobArg, signal: AbortSignal): Promise<object> {
    const saved: string[] = [];
    for (const { from, to } of arg.saves!) {
      try {
        const path = workPath(from)!;
        const size = await this.sizeOf(path);
        if (size <= DIRECT_BYTES) {
          const bytes = new Uint8Array(await this.sent(path, size, signal, (body) => new Response(body).arrayBuffer()));
          const r = await this.door("save", { path: to, bytes, by: arg.by });
          if (r.error) throw new Said(r.error);
          saved.push(r.saved ?? to);
        } else {
          const link = await this.door("out", { path: to, by: arg.by });
          if (!link.url) throw new Said(link.error || "It can't be saved there.");
          saved.push(((await this.saveTo(path, link.url, signal, to.split("/").pop()!)) as { savedAs: string }).savedAs);
        }
      } catch (e) {
        if (signal.aborted) throw e;
        if (!(e instanceof Said)) console.error("computer save out", String((e as Error)?.name || "error").slice(0, 40));
        throw new Said(`The command ended well, but ${from} wasn't saved as ${to}: ${e instanceof Said ? e.message : "that broke off. It is still on the computer: save it with a new command."}${saved.length ? ` Saved: ${saved.join(", ")}.` : ""}`);
      }
    }
    return { saved };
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
  private async fetchIn(id: string, path: string, link: string, signal: AbortSignal): Promise<object> {
    // (first: a link may work only once)
    const to = await this.place(path);
    const res = await this.opened(link, signal);
    if (res.status !== 200 || !res.body) {
      res.body?.cancel().catch(() => {});
      throw new Said(res.status === 410 || res.status === 404 ? "That link is used up, expired or wrong: get a new one and try again." : `The link answered ${res.status} instead of a file.`);
    }
    let { size, mark } = this.known(res);
    const box = this.box!;
    const free = Number(await boxSh(box, `df -Pk ${WORK} | tail -1 | awk '{print $4}'`)) * 1024;
    const most = Math.min(L.fileBytes, free - 200 * 1024 * 1024);
    const tooLarge = () => `The file doesn't fit: ${size ? sizeText(size) + ", with " : ""}${sizeText(Math.max(0, free))} free on the computer, and at most ${sizeText(L.fileBytes)} a file.`;
    if (size > most) {
      res.body.cancel().catch(() => {});
      throw new Said(tooLarge());
    }
    let body: ReadableStream = res.body;
    let at = 0;
    const bytes = await this.inPlace(id, to, async (tmp) => {
      for (let tries = 1; ; tries++) {
        try {
          if (tries > 1) {
            const more = await this.further(link, size && mark ? at : 0, size, mark, after(at), signal);
            // (all of it again, maybe another file by now: over what is there)
            if (!more.part) (({ size, mark } = more), (at = 0));
            body = more.body;
          }
          await boxFill(box, tmp, body, { at, most, over: () => new Said(tooLarge()), signal, wrote: (n) => (at = n) });
          if (size && at !== size) throw new Error("it ended early");
          break;
        } catch (e) {
          if (signal.aborted || e instanceof Said) throw e;
          if (!box.running) throw new Said(OUT.gone);
          if (e instanceof BoxFull) throw new Said(`Writing it on the computer failed${after(at)}: its disk may be full. Delete files you don't need, then try again with a new link.`);
          // (it broke off after its last byte)
          if (size && at === size) break;
          if (tries >= TRANSFER_TRIES) throw new Said(`The download broke off ${tries} times${at ? `, the last time${after(at)}${size ? ` of ${sizeText(size)}` : ""}` : ""}; nothing of it was kept. Try again with a new link. If it goes on, send a smaller file, or the file in parts.`);
          if (e instanceof BoxLost || e instanceof Changed) at = 0;
          await new Promise((r) => setTimeout(r, 500 * 2 ** (tries - 1)));
        }
      }
      return at;
    });
    return { path, bytes };
  }
  /** What a link answers, through its redirects */
  private async opened(link: string, signal: AbortSignal, headers: Record<string, string> = {}): Promise<Response> {
    let url = new URL(link);
    for (let hop = 0; ; hop++) {
      // Of the platform's own pages only a file's download link; the apps' sites as any visitor sees them
      const ours = onPlatformDomain(url.hostname);
      if (url.protocol !== "https:" || (ours ? !DOWNLOAD.test(url.pathname) : !onSitesDomain(url.hostname) && wayBlocked(url))) throw new Said("That address isn't allowed: use a download link (listFiles with a path gives one) or a public https:// address.");
      const res = await this.open(new Request(url, { redirect: "manual", signal, headers: { "user-agent": "Mozilla/5.0 (compatible; cloud-computer)", ...headers } }));
      const to = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
      if (!to || hop >= 5) return res;
      res.body?.cancel().catch(() => {});
      url = new URL(to, url);
    }
  }
  /** What says that two answers are the same file: its size (0: not known) and
   *  a strong etag or its date. (Packed on its way: its length isn't the file's) */
  private known(res: Response): { size: number; mark: string } {
    const tag = res.headers.get("etag") ?? "";
    return { size: (!res.headers.get("content-encoding") && Number(res.headers.get("content-length"))) || 0, mark: (/^"/.test(tag) ? tag : res.headers.get("last-modified")) ?? "" };
  }
  /** A download that broke off: what follows its first `at` bytes, only when
   *  the site says it is the same file (`part`); else all of it again */
  private async further(link: string, at: number, size: number, mark: string, far: string, signal: AbortSignal): Promise<{ body: ReadableStream; part: boolean; size: number; mark: string }> {
    const res = await this.opened(link, signal, at ? { range: `bytes=${at}-`, "if-range": mark } : {});
    const refuse = (e: Error) => (res.body?.cancel().catch(() => {}), e);
    const now = this.known(res);
    const part = at > 0 && res.status === 206;
    if (at && res.status === 416) throw refuse(new Changed("no such part"));
    if (res.status >= 500 || res.status === 429) throw refuse(new Error(`answered ${res.status}`));
    if (!res.body || (res.status !== 200 && !part)) throw refuse(new Said(`The download broke off${far}, and the link can't be used again. Get a new link and try again.`));
    if (part) {
      const [, from, of] = /^bytes (\d+)-\d+\/(\d+)$/.exec(res.headers.get("content-range") ?? "") ?? [];
      if (Number(from) !== at || Number(of) !== size || now.mark !== mark) throw refuse(new Changed("another file"));
    }
    return { body: res.body, part, ...now };
  }

  private async sizeOf(path: string): Promise<number> {
    const n = Number(await boxSh(this.box!, `[ -f ${shq(path)} ] && wc -c < ${shq(path)}`).catch(() => "0"));
    if (!(Number.isSafeInteger(n) && n > 0)) throw new Said(`There is no file ${path}, or it is empty.`);
    if (n > L.fileBytes) throw new Said(`It is ${sizeText(n)}: at most ${sizeText(L.fileBytes)} a file. Make it smaller first.`);
    await this.topUp(this.outMs(n));
    if (this.charge() < this.outMs(n)) throw new Said(this.why("credit"));
    if (!this.outLeft(n)) throw new Said(`At most ${sizeText(L.outDayBytes)} a day leaves a computer, and today's is used.`);
    return n;
  }
  /** What `send` does with a file of the computer, `size` bytes, counted.
   *  Stopped halfway it counts whole: nobody sends for free by stopping */
  private async sent<T>(path: string, size: number, signal: AbortSignal, send: (body: ReadableStream) => Promise<T>): Promise<T> {
    const count = () => this.chargeOut(size);
    signal.addEventListener("abort", count, { once: true });
    try {
      for (let tries = 1; ; tries++) {
        // (over, or broken: nothing of it stays behind)
        const over = new AbortController();
        try {
          const r = await send(boxRead(this.box!, path, size, AbortSignal.any([signal, over.signal])));
          signal.throwIfAborted();
          count();
          return r;
        } catch (e) {
          if (signal.aborted || e instanceof Said) throw e;
          if (!this.box?.running) throw new Said(OUT.gone);
          if (tries >= TRANSFER_TRIES) throw new Said(`Sending the file broke off ${tries} times. It is still on the computer: try again in a few minutes.`);
          await new Promise((r) => setTimeout(r, 500 * 2 ** (tries - 1)));
        } finally {
          over.abort();
        }
      }
    } finally {
      signal.removeEventListener("abort", count);
    }
  }
  /** Into a company's files, with the upload link that company's AI made */
  private async saveTo(path: string, link: string, signal: AbortSignal, name = path.split("/").pop()!): Promise<object> {
    const size = await this.sizeOf(path);
    // (the link can end in ?path=: only its address counts, the file keeps its own name)
    const to = new URL(link);
    const post = async (action: "sign" | "done", body?: string) =>
      (await (await this.open(new Request(`${to.origin}${to.pathname.replace(/\/+$/, "")}/${action}`, { signal, method: "POST", headers: { accept: "application/json" }, ...(body ? { body } : {}) }))).json()) as any;
    const signed = await post("sign", `${size} ${name}\n`);
    const line = signed.lines?.[0];
    if (signed.error || !line) throw new Said(`The upload link refused it: ${String(signed.error || "no answer").slice(0, 200)}`);
    if (line.kind !== "put") throw new Said(line.kind === "doc" ? "That is a text file: read it (GET /read) and save it with writeFile instead." : `The upload link refused it: ${String(line.reason || "").slice(0, 200)}`);
    await this.sent(path, size, signal, async (body) => {
      const res = await fetch(line.url, { method: "PUT", headers: { "content-type": line.type }, body, signal });
      res.body?.cancel().catch(() => {});
      if (res.status >= 500) throw new Error(`answered ${res.status}`);
      if (!res.ok) throw new Said("Storing the file failed. Try again with a new upload link.");
    });
    let d: any;
    for (let i = 0; i < 20; i++) {
      signal.throwIfAborted();
      d = await post("done");
      if (d.error || !(d.pending?.length || d.waiting?.length)) break;
      await new Promise((r) => setTimeout(r, 1500));
    }
    const saved = d?.saved?.find((x: any) => String(x.path).split("/").pop() === name);
    if (!saved) throw new Said(`The file arrived but wasn't saved: ${String(d?.error || d?.refused?.[0]?.reason || "try again with a new upload link").slice(0, 200)}`);
    return { savedAs: [d.folder, name].filter(Boolean).join("/"), bytes: size };
  }
  /** A link to look at a result, on a phone too; works while the computer is off */
  private async makeLink(path: string, signal: AbortSignal): Promise<object> {
    const size = await this.sizeOf(path);
    const s = (await this.state())!;
    if ((await this.company(s)) === "gone") throw new Said("This company was deleted.");
    const name = path.split("/").pop()!;
    const key = `${COMPUTER_FOLDER}/${s.company}/out-${crypto.randomUUID()}`;
    const drop = async () => {
      for (const b of filesEverywhere(this.bindings.FILES!)) await b.delete(key);
    };
    await this.sent(path, size, signal, (body) => this.bindings.FILES!.put(key, body, { httpMetadata: { contentType: typeOf(name) } })).catch(async (e) => {
      await drop().catch(() => {});
      throw e;
    });
    if (!(await this.state())) {
      // (deleted meanwhile: forget() didn't know this one)
      await drop();
      throw new Said("This company was deleted.");
    }
    const eu: CompanyRegion | null = await companyRegion(this.bindings, s.company);
    if (signal.aborted) return drop().then(() => ({}));
    const token = `${eu ? "e" : "d"}${this.ctx.id.toString()}${crypto.randomUUID().replace(/-/g, "")}`;
    const ends = Date.now() + L.keepMs;
    this.sql.exec(`INSERT INTO links (token, key, name, size, type, ends) VALUES (?, ?, ?, ?, ?, ?)`, token, key, name, size, typeOf(name), ends);
    return { link: token, name, bytes: size, until: new Date(ends).toISOString() };
  }
  async linked(token: string): Promise<{ key: string; name: string; size: number; type: string } | null> {
    const l = this.rows<{ key: string; name: string; size: number; type: string }>(`SELECT key, name, size, type FROM links WHERE token = ? AND ends > ?`, token, Date.now())[0];
    const s = l && (await this.state());
    // (a company in the trash or deleted: its links stop; not known: not now)
    return s && ["here", "closed"].includes(await this.company(s).catch(() => "")) ? l : null;
  }

  // ---------- Whose it is ----------

  /** The company as it is now: in the trash, deleted for good, or of an owner
   *  this app isn't open to. Throws when that can't be read. */
  private async company(s: State): Promise<"here" | "closed" | "trash" | "gone"> {
    const r = await this.bindings.DB.prepare(
      `SELECT user_id AS u, 0 AS trash, (SELECT user_id FROM company WHERE id = ?2) AS o FROM company WHERE id = ?1
       UNION ALL SELECT user_id, 1, NULL FROM company_trash WHERE company_id = ?1`
    )
      .bind(s.company, COMPUTER_COMPANY)
      .first<{ u: string; trash: number; o: string | null }>();
    if (!r) return "gone";
    return r.trash ? "trash" : r.u === r.o || (mayOpen && !s.own) ? "here" : "closed";
  }
  /** Deleted for good: the computer stops, nothing is saved, and all of it
   *  goes: files (wherever they were stored), jobs, links, minutes */
  private async forget(s: State): Promise<void> {
    this.endAll("running", OUT.asked);
    // (first: what fails below is tried again within minutes)
    await this.set(s, { phase: "closing", gone: true, tries: s.tries + 1 });
    if (!(await this.destroy())) return;
    await this.endSaving();
    const keys = this.rows<{ key: string }>(`SELECT key FROM kept UNION SELECT key FROM links`).map((k) => k.key);
    for (const b of filesEverywhere(this.bindings.FILES!)) for (let i = 0; i < keys.length; i += 1000) await b.delete(keys.slice(i, i + 1000));
    await this.leaves(s);
    await this.store.deleteAll();
    this.tables();
  }

  // ---------- What is kept ----------

  /** What a command printed, at most so many bytes: what is on the computer
   *  is the caller's to change, our own scripts there too */
  private printed = (cmd: string, most: number, stop: AbortSignal) => inTime(WAIT.list, (signal) => this.print(cmd, most, signal), stop);
  private async print(cmd: string, most: number, signal: AbortSignal): Promise<string> {
    const p = await this.box!.exec(["sh", "-c", cmd], { stdout: "pipe", stderr: "ignore", signal });
    const r = p.stdout!.getReader();
    const text = new TextDecoder();
    let out = "";
    for (let n = 0; ; ) {
      const { done, value } = await r.read();
      if (done) break;
      if ((n += value.byteLength) > most) {
        r.cancel().catch(() => {});
        throw new Said("printed too much");
      }
      out += text.decode(value, { stream: true });
    }
    if ((await p.exitCode) !== 0) throw new Error("failed");
    return out.trim();
  }

  /** /work to R2: files that changed, and what is gone deleted. A file that
   *  changes while it is read stays as it was kept before. */
  private save = (s: State, ms = WAIT.save, stop?: AbortSignal) => inTime(ms, (signal) => this.saveAll(s, signal), stop);
  /** The one between two jobs, ended: what it stored so far is kept */
  private async endSaving(): Promise<void> {
    this.stopSaving?.abort(new Error("ended"));
    await this.saving;
  }
  private async saveAll(s: State, signal: AbortSignal): Promise<void> {
    const box = this.box!;
    const FILES = this.bindings.FILES!;
    const prefix = `${COMPUTER_FOLDER}/${s.company}/`;
    const pack = (what: string) => `python3 ${CTL}/pack.py ${what}`;
    // Checked here again: the script that prints it is on the caller's computer
    const raw = (await this.printed(pack("list"), 4_000_000, signal)).split("\n");
    if (raw.length > 1000) throw new Said("too many files");
    const lines = raw.map((l) => JSON.parse(l) as Record<string, unknown>);
    const last = lines.pop()!;
    const end = {
      small: /^[0-9a-f]{64}$/.test(String(last.small)) ? String(last.small) : "",
      out: (Array.isArray(last.out) ? last.out : []).slice(0, 20).map((x) => String(x).slice(0, 200)),
      outCount: Math.min(1e9, Math.max(0, Math.floor(Number(last.outCount)) || 0))
    };
    const had = new Map(this.rows<{ path: string; key: string; size: number; mtime: number; sign: string | null }>(`SELECT * FROM kept`).map((k) => [k.path, k]));
    const keep = async (path: string, size: number, mtime: number, sign: string | null, from: string | { cmd: string }) => {
      signal.throwIfAborted();
      const key = `${prefix}${crypto.randomUUID()}`;
      await FILES.put(key, boxRead(box, from, size, signal));
      if (signal.aborted) {
        // (another one may be storing this file by now)
        await FILES.delete(key).catch(() => {});
        signal.throwIfAborted();
      }
      this.chargeOut(size, false);
      this.sql.exec(`INSERT INTO kept (path, key, size, mtime, sign) VALUES (?, ?, ?, ?, ?) ON CONFLICT (path) DO UPDATE SET key = excluded.key, size = excluded.size, mtime = excluded.mtime, sign = excluded.sign`, path, key, size, mtime, sign);
      const old = had.get(path);
      if (old) await FILES.delete(old.key).catch(() => {});
    };
    /** What isn't kept, by why */
    const missed = new Map<string, string[]>();
    const miss = (why: string, path: string) => void missed.set(why, [...(missed.get(why) ?? []), path.slice(0, 200)]);
    const MUCH = `at most ${sizeText(L.keepBytes)} in all and ${sizeText(L.fileBytes)} a file is kept`;
    const store = async (path: string, name: string, size: number, mtime: number, sign: string | null, from: string | { cmd: string }) => {
      if (!this.outLeft(size)) return miss(`at most ${sizeText(L.outDayBytes)} a day leaves a computer, and today's is used`, name);
      await keep(path, size, mtime, sign, from).catch(() => miss("it changed while it was stored, or storing it failed", name));
    };
    let total = 0;
    /** A whole size that still fits in what is kept */
    const fits = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0 && (n as number) <= L.fileBytes && (total += n as number) <= L.keepBytes;
    // The small ones first: scripts, captions, logs
    if (end.small && had.get("")?.sign !== end.small) {
      const size = Number(await this.printed(pack("tarsize"), 100, signal));
      if (!fits(size)) miss(MUCH, "the small files");
      else {
        const tar = smallTar();
        try {
          const packed = await this.printed(`exec ${pack("tar")} > ${tar}`, 100, signal).then(() => true, () => false);
          signal.throwIfAborted();
          // (no room on the disk: what is written of it goes first)
          if (!packed) await boxSh(box, `rm -f ${tar}`).catch(() => {});
          if (packed || size <= UNPACKED) await store("", "the small files", size, 0, end.small, packed ? tar : { cmd: pack("tar") });
          else miss("the computer's disk had no room to pack them", "the small files");
        } finally {
          await boxSh(box, `rm -f ${tar}`).catch(() => {});
        }
      }
    } else if (end.small) total += had.get("")!.size;
    const seen = new Set<string>();
    for (const x of lines) {
      const f = { path: String(x.path), size: x.size as number, mtime: Number(x.mtime) };
      if (workPath(f.path) !== `${WORK}/${f.path}` || seen.has(f.path) || !Number.isFinite(f.mtime)) {
        miss("no name we can keep", f.path);
        continue;
      }
      if (!fits(f.size)) {
        miss(MUCH, f.path);
        continue;
      }
      seen.add(f.path);
      const k = had.get(f.path);
      if (k && k.size === f.size && k.mtime === f.mtime) continue;
      await store(f.path, f.path, f.size, f.mtime, null, `${WORK}/${f.path}`);
    }
    signal.throwIfAborted();
    const now = new Set([...(end.small ? [""] : []), ...lines.map((f) => String(f.path))]);
    for (const [path, k] of had) {
      if (now.has(path)) continue;
      this.sql.exec(`DELETE FROM kept WHERE path = ?`, path);
      await FILES.delete(k.key).catch(() => {});
    }
    for (const p of end.out) miss(MUCH, p);
    const more = (why: string, l: string[]) => (why === MUCH ? Math.max(0, end.outCount - end.out.length) : 0) + Math.max(0, l.length - 5);
    const unkept = missed.size ? `Not kept: ${[...missed].map(([why, l]) => `${l.slice(0, 5).join(", ")}${more(why, l) ? ` and ${more(why, l)} more` : ""} (${why})`).join("; ")}.` : undefined;
    // (what the start before lost: said as long as it is on. A save of what came back doesn't mend that)
    const before = s.phase === "ready" && s.unkept?.startsWith(BEFORE) ? s.unkept : undefined;
    await this.set(s, { savedAt: Date.now(), unkept: unkept ?? before });
  }
  /** /work as it was kept, on from where the last alarm was (s.back); what
   *  isn't there any more (named) doesn't stop the others */
  private async restore(s: State, box: Box, signal: AbortSignal): Promise<void> {
    const lost = s.back?.lost ?? [];
    const from = s.back?.path ?? null;
    for (const k of this.rows<{ path: string; key: string; mtime: number }>(`SELECT path, key, mtime FROM kept WHERE ? IS NULL OR path > ? ORDER BY path`, from, from)) {
      const o = await this.bindings.FILES!.get(k.key);
      if (!o || !("body" in o) || !o.body) {
        console.error("computer: a kept file is missing");
        lost.push(k.path || "the small files");
        await this.set(s, { back: { path: k.path, lost } });
        this.sql.exec(`DELETE FROM kept WHERE path = ?`, k.path);
        continue;
      }
      const to = k.path ? `${WORK}/${k.path}` : smallTar();
      const at = shq(to);
      if (k.path) await boxSh(box, `mkdir -p "$(dirname ${at})"`);
      await boxFill(box, to, o.body, { signal });
      await boxSh(box, k.path ? `python3 -c 'import os,sys; os.utime(sys.argv[1], (float(sys.argv[2]),) * 2)' ${at} ${Number(k.mtime)}` : `tar -xf ${at} -C ${WORK} && rm -f ${at}`, { ms: WAIT.list });
      signal.throwIfAborted();
      await this.set(s, { back: { path: k.path, lost } });
    }
  }
  /** While it is off, at least once a week. Its company deleted: all goes. A
   *  week without use: the files go; the count of minutes stays as long as any could */
  private async clean(s: State, now: number): Promise<void> {
    if ((await this.company(s)) === "gone") return this.forget(s);
    for (const l of this.rows<{ token: string; key: string }>(`SELECT token, key FROM links WHERE ends <= ?`, now)) {
      await this.bindings.FILES!.delete(l.key);
      this.sql.exec(`DELETE FROM links WHERE token = ?`, l.token);
    }
    this.oldWay(now);
    if (now - s.touched >= L.keepMs) {
      for (const k of this.rows<{ path: string; key: string }>(`SELECT path, key FROM kept`)) {
        await this.bindings.FILES!.delete(k.key);
        this.sql.exec(`DELETE FROM kept WHERE path = ?`, k.path);
      }
      this.sql.exec(`DELETE FROM jobs`);
      await this.store.delete("seen");
      await this.set(s, { unkept: undefined });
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
    this.own = !!s.own;
    // A new version of the server, or Cloudflare after 15 minutes, can end this
    // one halfway: then another comes. While this one works it only waits, those
    // 15 minutes at most
    await this.store.setAlarm(Date.now() + MIN);
    const mine = Date.now();
    if (this.working && mine - this.working < 15 * MIN) return;
    this.working = mine;
    try {
      if (s.gone) await this.forget(s);
      else if (s.over !== undefined) await this.goOff(s, s.over);
      else if (s.phase === "boot") await this.boot(s);
      else if (s.phase === "ready") await this.tick(s);
      // (an object that restarted while closing: what it can still save)
      else if (s.phase === "closing") await this.close(s, s.want || "asked");
      else if (this.box?.running) await this.goOff(s, s.note ?? OUT.asked);
      else await this.clean(s, Date.now());
    } catch (e) {
      console.error("computer alarm", s.phase, String((e as Error)?.message || e).slice(0, 200));
    } finally {
      if (this.working === mine) this.working = 0;
    }
    await this.settle().catch((e) => console.error("computer: the wallet wasn't told", String((e as Error)?.message || e).slice(0, 200)));
    s = await this.state();
    if (!s) return this.store.deleteAlarm();
    const now = Date.now();
    if (s.phase === "off") {
      // Work that came while it went off: on again (boot ends it when there is no time left)
      if (this.rows(`SELECT 1 FROM jobs WHERE state = 'queued' LIMIT 1`).length) {
        await this.again(s);
        return this.store.setAlarm(now);
      }
      if (this.unsettled()) return this.store.setAlarm(now + TICK);
      const ends = this.rows<{ n: number | null }>(`SELECT MIN(ends) AS n FROM links`)[0]?.n;
      const kept = this.rows(`SELECT 1 FROM kept LIMIT 1`).length || this.rows(`SELECT 1 FROM jobs LIMIT 1`).length;
      // (also with nothing to clean: a deleted company goes within a week, where its programs sent bytes after 30 days)
      const look = now + (this.rows(`SELECT 1 FROM way LIMIT 1`).length ? DAY : L.keepMs);
      return this.store.setAlarm(Math.max(now + 60_000, Math.min(ends ?? Infinity, kept ? s.touched + L.keepMs : Infinity, look)));
    }
    // (what failed: a little later, for a database or bucket that is back then; a container that is still on: soon)
    if (s.phase === "closing" && s.tries) return this.store.setAlarm(now + Math.min(s.tries * 5_000, this.box?.running ? 30_000 : 5 * MIN));
    // (to the ms when the minutes end: never on longer than was paid for)
    await this.store.setAlarm(s.want || s.phase !== "ready" ? now : now + Math.max(0, Math.min(TICK, this.left(now))));
  }

  private async registry(s: State) {
    // (its own region's: the ids in it are opaque)
    const ns = inRegion(this.bindings.COMPUTERS!, await companyRegion(this.bindings, s.company));
    return ns.get(ns.idFromName("registry")) as unknown as Pick<ComputerWork, "enter" | "leave" | "snapshot">;
  }
  /** Its place is free (when this fails it frees itself within 10 minutes) */
  private leaves = (s: State): Promise<void> =>
    this.registry(s)
      .then((r) => r.leave(this.ctx.id.toString()))
      .catch(() => {});
  /** Is the container gone? Only then is it off */
  private async destroy(): Promise<boolean> {
    await inTime(WAIT.short, async () => this.box?.destroy()).catch(() => {});
    if (this.box?.running) console.error("computer: not destroyed");
    return !this.box?.running;
  }
  /** The last step of every end: "going off" until the container is gone (alarm() tries again) */
  private async goOff(s: State, note: string): Promise<void> {
    await this.set(s, { phase: "closing", over: note, tries: s.tries + 1, up: undefined, back: undefined });
    if (!(await this.destroy())) return;
    await this.leaves(s);
    await this.set(s, { phase: "off", since: Date.now(), tries: 0, want: undefined, over: undefined, note });
  }

  private async boot(s: State): Promise<void> {
    const box = this.box;
    const fail = async (why: string) => {
      for (const state of ["queued", "running"] as const) this.endAll(state, why, "failed");
      await this.goOff(s, why);
    };
    if (!box) return fail("There are no computers on this server.");
    if (s.want) return fail(OUT.asked);
    if (allStopped(this.bindings)) return fail(OUT.halt);
    await this.topUp();
    if (this.left() < L.leastMs) return fail(this.why("credit"));
    if (this.month(Date.now(), "used") >= L.monthMs) return fail(OUT.month);
    const where = await this.company(s).catch(() => null);
    if (where === "gone") return this.forget(s);
    if (where !== "here") return fail(where ? this.why(where) : RETRY);
    const slot = await (await this.registry(s)).enter(this.ctx.id.toString());
    if (!slot.ok) return fail(OUT.busy);
    // Our image has all tools; one that doesn't start twice: as without it
    const image = s.tries < 2 ? box.images?.tools : undefined;
    const snapshot = s.tries < 2 && !image ? slot.snapshot : null;
    const start = async () => {
      if (box.running) await box.destroy();
      const way = (this.ctx as unknown as { exports: { ComputerWay(o: { props: WayProps }): unknown } }).exports.ComputerWay({ props: { company: s.company, id: this.ctx.id.toString() } });
      await box.interceptAllOutboundHttp(way);
      await box.interceptOutboundHttps("*", way);
      // The image's own command ends at once, and the container with it
      const o = { entrypoint: ["sleep", "infinity"], enableInternet: false, instance: "standard-4" };
      box.start(snapshot ? { ...o, containerSnapshot: { id: snapshot } } : { ...o, image: image ?? BOX_IMAGE });
      await box.setInactivityTimeout(BOX_IDLE_MS);
      if (snapshot || image) await boxSh(box, `rm -rf ${CTL} ${WORK}; ffmpeg -version >/dev/null && python3 --version >/dev/null`);
      else {
        await boxSh(box, `${aptInstall(TOOLS)} && rm -rf /var/lib/apt/lists/*`, { ms: WAIT.start });
        // Every computer after this one starts from here. Nothing of the
        // caller is on it yet
        await inTime(2 * MIN, () => box.snapshotContainer({ name: `computer-tools-${TOOLS_VERSION}` }))
          .then(async (x) => (await this.registry(s)).snapshot(x.id))
          .catch((e) => console.error("computer: no snapshot", String((e as Error)?.message || e).slice(0, 200)));
      }
    };
    let far = s.back?.path;
    try {
      if (!s.up || !box.running) {
        await inTime(WAIT.start, start);
        // (/work has a limit of its own, and an alarm of its own: those end after 15 minutes)
        return await this.set(s, { up: true, back: undefined });
      }
      await boxSh(box, TRUST);
      if ((await textIn(box, PUT, SCRIPTS)) !== 0) throw new Error("our scripts");
      this.scripts = true;
      await inTime(WAIT.restore, (signal) => this.restore(s, box, signal));
    } catch (e) {
      // (much to put back: a file more is there, so the next alarm goes on with the others)
      if (e instanceof BoxSlow && s.up && box.running && s.back && s.back.path !== far) return;
      console.error("computer boot", String((e as Error)?.message || e).slice(0, 300));
      await this.destroy();
      // (what fails after the start isn't the snapshot's fault)
      if (snapshot && !s.up) await (await this.registry(s)).snapshot(null);
      if (s.tries >= 2) return fail(RETRY);
      return this.set(s, { tries: s.tries + 1, up: undefined, back: undefined });
    }
    const lost = s.back?.lost ?? [];
    const now = Date.now();
    this.sql.exec(`INSERT INTO runs (ready, seen) VALUES (?, ?)`, now, now);
    const setup = await boxSh(box, `[ -f ${WORK}/setup.sh ] && echo y || true`).catch(() => "");
    if (setup) this.sql.exec(`INSERT INTO jobs (id, kind, name, arg, state, at, most) VALUES (?, 'run', 'setup.sh', ?, 'queued', ?, ?)`, `setup${now.toString(36)}`, JSON.stringify({ cmd: `bash ${WORK}/setup.sh` }), now, 10 * 60_000);
    await this.set(s, { phase: "ready", since: now, tries: 0, up: undefined, back: undefined, hung: 0, touched: now, savedAt: now, renewAt: now + 5 * 60_000, note: lost.length ? `Not there any more (we lost what was kept): ${lost.slice(0, 5).join(", ")}${lost.length > 5 ? ` and ${lost.length - 5} more` : ""}.` : undefined, unkept: s.unkept && (s.unkept.startsWith(BEFORE) ? s.unkept : `${BEFORE}${s.unkept}`) });
    await this.startJobs();
  }

  private async tick(s: State): Promise<void> {
    const box = this.box;
    const now = Date.now();
    if (!box?.running) return this.gone(s, now);
    // (the last minute: the next block, if the company has room for it)
    if (!s.want) await this.topUp();
    const left = this.charge();
    if (left <= 0) return this.close(s, "credit");
    if (s.want) return this.close(s, s.want);
    if (allStopped(this.bindings)) return this.close(s, "halt");
    if (now - s.since > L.upMs) return this.close(s, "long");
    if (this.month(now, "used") >= L.monthMs) return this.close(s, "month");
    let hung = 0;
    await this.poll().catch((e) => {
      hung = s.hung || Date.now();
      if (box.running) console.error("computer poll", String((e as Error)?.message || e).slice(0, 200));
    });
    // No answer again and again, or each command fails (no process or memory
    // left): no job's time can be watched, so it is given up and its time given back
    if ((hung && Date.now() - hung >= WAIT.short) || !box.running) return this.gone(s, Date.now());
    if (hung !== (s.hung ?? 0)) await this.set(s, { hung });
    let save = !this.saving && now - (s.savedAt ?? now) > 10 * 60_000;
    if (save || now >= (s.askAt ?? 0)) {
      // (not read: asked again at the next tick, and nothing is saved now)
      const where = await this.company(s).catch(() => null);
      if (where === "gone") return this.forget(s);
      if (where && where !== "here") return this.close(s, where);
      if (where) await this.set(s, { askAt: now + MIN });
      else save = false;
    }
    if (now >= (s.renewAt ?? 0)) {
      // (no answer: asked again; what is below still ends it)
      const place = await this.registry(s)
        .then((r) => r.enter(this.ctx.id.toString()))
        .catch(() => null);
      if (place && !place.ok) return this.close(s, "busy");
      if (place) await this.set(s, { renewAt: now + 5 * 60_000 });
    }
    const isBusy = () => this.rows(`SELECT 1 FROM jobs WHERE state IN ('queued', 'running') LIMIT 1`).length > 0;
    const last = isBusy() ? null : this.lastOff(s);
    if (last) await this.see(last);
    const touched = (await this.state())!.touched;
    const busy = isBusy();
    if (last && !busy && !this.looking && Date.now() - Math.max(last.ended!, touched) >= WAIT.off) return this.close(s, "asked");
    if (!busy && !this.saving && Date.now() - touched > L.idleMs) return this.close(s, "idle");
    // Between two jobs, now and then: less is lost when the computer goes away
    if (!busy && save && !this.saving) {
      const stop = (this.stopSaving = new AbortController());
      // (ended for a job: not a failure, it comes back)
      this.saving = this.save(s, WAIT.save, stop.signal)
        .catch((e) => {
          if (stop.signal.aborted) return;
          console.error("computer save", String((e as Error)?.message || e).slice(0, 200));
          return this.set(s, { unkept: UNKEPT });
        })
        .finally(() => (this.saving = null));
      this.ctx.waitUntil(this.saving);
    }
  }

  /** The job that ended last, when it was done well and its computer should go off then */
  private lastOff(s: State): Job | null {
    const j = this.rows<Job>(`SELECT * FROM jobs WHERE ended >= ? AND id NOT LIKE 'setup%' ORDER BY ended DESC, rowid DESC LIMIT 1`, s.since)[0];
    return j?.state === "done" && argOf(j).off ? j : null;
  }
  /** The look asked with it, until there is a picture */
  private async see(j: Job): Promise<void> {
    const cmd = argOf(j).look;
    if (!cmd || ((await this.store.get("seen")) as Seen | undefined)?.id === j.id) return;
    const answer = await this.peek({ cmd }).catch(() => no("failed", "looking took too long"));
    // (only a picture: what went wrong now may work for whoever looks later)
    if ((answer.bytes as Uint8Array | undefined)?.byteLength) await this.store.put("seen", { id: j.id, cmd, answer } satisfies Seen);
  }

  /** It went away by itself, or gives no answer */
  private async gone(s: State, now: number): Promise<void> {
    for (const j of this.rows<{ id: string }>(`SELECT id FROM jobs WHERE state = 'running'`)) {
      this.end(j.id, "failed", OUT.gone);
      this.live.get(j.id)?.abort(new Said(OUT.gone));
    }
    this.endRun("gone", now);
    this.told(s, "gone");
    await this.goOff(s, OUT.gone);
  }

  private async close(s: State, why: string): Promise<void> {
    const box = this.box!;
    // The time stops here: saving isn't counted
    if (s.phase === "ready") {
      this.charge();
      this.endRun(why, Date.now());
      this.told(s, why);
      // What waits would start it again. (After "off" that is what was asked since: off ended the rest)
      if (why !== "asked") this.endAll("queued", this.why(why) ?? OUT.asked);
      await this.set(s, { phase: "closing", since: Date.now(), want: why });
    } else if (allStopped(this.bindings) && why !== "halt") await this.set(s, { since: Date.now(), want: (why = "halt") });
    const running = this.endAll("running", this.why(why) ?? OUT.asked);
    const ids = running.filter((j) => j.kind === "run").map((j) => j.id);
    if (ids.length) await boxSh(box, jobKill(ids)).catch(() => {});
    await this.endSaving();
    // What fails (not: hangs) is tried again, for a while
    const again = Date.now() - s.since < (why === "halt" ? WAIT.short : 3 * MIN);
    const where = await this.company(s).catch(() => null);
    if (where === "gone") return this.forget(s);
    // (not known: stored all the same after that; a deleted company's files go within a week)
    if (!where && again && box.running) return this.set(s, { tries: s.tries + 1 });
    try {
      // (all stopped: off within 5 minutes, so what isn't stored by then is lost)
      const ms = why === "halt" ? s.since + WAIT.halt - Date.now() : WAIT.save;
      if (ms <= 0) throw new BoxSlow("no time left to save");
      await this.save(s, ms);
    } catch (e) {
      console.error("computer save", String((e as Error)?.message || e).slice(0, 200));
      // (it hangs, or its list is no list: the same again)
      if (!(e instanceof BoxSlow || e instanceof Said) && (again || s.tries < 2) && box.running) return this.set(s, { tries: s.tries + 1 });
      await this.set(s, { unkept: UNKEPT });
    }
    await this.goOff(s, this.why(why) ?? OUT.asked);
  }

  // ---------- The registry: one object per region, named "registry" ----------

  /** A place for five more minutes, and the tools' snapshot to start from */
  async enter(id: string): Promise<{ ok: boolean; snapshot: string | null }> {
    const now = Date.now();
    const r = ((await this.store.get("r")) as { on: Record<string, number>; day: string; minutes: number; snap?: { id: string; at: number; v: string } } | undefined) ?? { on: {}, day: "", minutes: 0 };
    const day = new Date(now).toISOString().slice(0, 10);
    if (r.day !== day) Object.assign(r, { day, minutes: 0 });
    for (const [k, until] of Object.entries(r.on)) if (until < now) delete r.on[k];
    const ok = !allStopped(this.bindings) && (id in r.on || Object.keys(r.on).length < L.atOnce) && r.minutes + 5 <= L.dayMinutes;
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
/** How far a transfer was, when it was anywhere */
const after = (at: number) => (at ? ` after ${sizeText(at)}` : "");
const sizeText = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1e6))} MB`);
