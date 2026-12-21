// AppOpen: one Durable Object per caller identity of an app environment
// with "open" (app-open-gate.ts), and 16 shared counters for callers
// without a key (ip-0 ... ip-15). Every change is one synchronous SQL step,
// so each object is the single writer of its balance: a call is charged at
// most once, and the balance never goes below zero except by the one call
// whose X-Price was more than what was left (settle).
//
// An identity holds: its kind, its keys (SHA-256 only), its balance in
// cents, today's free calls (a counter, no rows), a row per PAID call (time,
// method and path, cents, the app version, and where the price came from:
// the config, the app's X-Price, or nothing for a failed answer), written
// in the same transaction as the balance change, its totals per day, and its
// top-ups (Stripe's PaymentIntent ids, credited once each, refunds as the
// total Stripe says; kept for good). The per-call rows are the proof in a
// dispute and what the caller's statement shows (GET /.firmkit/balance);
// Analytics Engine samples, so it can't be the ledger. The daily totals
// count every call as it happens, so after CALL_DAYS the alarm rolls a row
// up by deleting it: its day's totals already hold it. A card object (c_<hash>)
// names the identity that paid with that card first: login by payment
// (app-open-pages.ts). An identity whose key was bought without signing in
// may point to that one (alias): its calls go there.
//
// An IP counter holds a row per hashed IP for today, deleted 24 hours
// after it was made (its alarm).
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../../platform/types";
import { regionEnv } from "../../platform/region-files";
import { openStub, type OpenRef, type TakeAnswer } from "./app-open-gate";
import type { CallerKind, OpenConfig } from "./app-open-config";

const SCHEMA = `CREATE TABLE IF NOT EXISTS who (one INTEGER PRIMARY KEY CHECK (one = 1), id TEXT NOT NULL, kind TEXT NOT NULL, alias TEXT, balance INTEGER NOT NULL DEFAULT 0, day TEXT, used INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS keys (hash TEXT PRIMARY KEY, at INTEGER NOT NULL, last TEXT);
CREATE TABLE IF NOT EXISTS days (day TEXT PRIMARY KEY, free INTEGER NOT NULL DEFAULT 0, paid INTEGER NOT NULL DEFAULT 0, cents INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS topups (pi TEXT PRIMARY KEY, session TEXT, cents INTEGER NOT NULL DEFAULT 0, currency TEXT, credited INTEGER NOT NULL DEFAULT 0, refunded INTEGER NOT NULL DEFAULT 0, auto INTEGER NOT NULL DEFAULT 0, keyed INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS ips (hash TEXT PRIMARY KEY, day TEXT NOT NULL, n INTEGER NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS calls (n INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, day TEXT NOT NULL, op TEXT NOT NULL, cents INTEGER NOT NULL, version TEXT, source TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS calls_at ON calls (at)`;

/** Keys per identity; days of totals kept; how long an IP row and a paid
 *  call's row live; calls a statement shows */
export const OPEN_OBJECT_LIMITS = { keys: 20, days: 400, ipMs: 86_400_000, callMs: 90 * 86_400_000, statementCalls: 100 };

/** A paid call's row: where its price came from */
export type PriceSource = "config" | "header" | "failed";
export interface CallRow {
  at: number;
  op: string;
  cents: number;
  version: string | null;
  source: PriceSource;
}
export interface Statement {
  id: string;
  kind: string;
  balance: number;
  calls: CallRow[];
  days: { day: string; free: number; paid: number; cents: number }[];
  topups: { pi: string; cents: number; currency: string; refunded: number; auto: boolean; at: number }[];
}

type Row = Record<string, any>;
interface Sql {
  exec(q: string, ...a: unknown[]): Iterable<Row> & { toArray(): Row[] };
}

export class AppOpen extends DurableObject<Env> {
  private sql: Sql;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, regionEnv(env));
    this.sql = ctx.storage.sql as unknown as Sql;
    this.sql.exec(SCHEMA);
  }

  private one(q: string, ...a: unknown[]): Row | undefined {
    return this.sql.exec(q, ...a).toArray()[0];
  }
  private who(): Row | undefined {
    return this.one("SELECT * FROM who WHERE one = 1");
  }
  private create(id: string, kind: CallerKind): Row {
    this.sql.exec("INSERT OR IGNORE INTO who (one, id, kind, at) VALUES (1, ?, ?, ?)", id, kind, Date.now());
    return this.who()!;
  }
  private count(day: string, col: "free" | "paid", cents = 0) {
    this.sql.exec(`INSERT INTO days (day, ${col}, cents) VALUES (?, 1, ?) ON CONFLICT(day) DO UPDATE SET ${col} = ${col} + 1, cents = cents + excluded.cents`, day, cents);
  }

  /** One call: a free one while today's are left, else the price off the
   *  balance when it covers it. A key must be one of this identity's. */
  async take(a: { ref: OpenRef; id: string; kind?: CallerKind; keyHash?: string; free: OpenConfig["free"]; price: number; day: string; op?: string; version?: string }): Promise<TakeAnswer> {
    let w = this.who();
    if (a.keyHash) {
      const k = w ? this.one("SELECT last FROM keys WHERE hash = ?", a.keyHash) : undefined;
      if (!k) return { ok: false, why: "key" };
      if (k.last !== a.day) this.sql.exec("UPDATE keys SET last = ? WHERE hash = ?", a.day, a.keyHash);
    } else if (!w) {
      if (!a.kind) return { ok: false, why: "key" };
      w = this.create(a.id, a.kind);
    }
    // Bought without signing in, then paid with a card known here: that identity's balance
    if (w!.alias) return openStub(this.env, a.ref, w!.alias).take({ ...a, keyHash: undefined, kind: undefined });
    const kind = w!.kind as CallerKind;
    const free = kind === "key" ? 0 : Number(a.free[kind]) || 0;
    const used = w!.day === a.day ? Number(w!.used) : 0;
    if (used < free) {
      this.sql.exec("UPDATE who SET day = ?, used = ? WHERE one = 1", a.day, used + 1);
      this.count(a.day, "free");
      return { ok: true, how: "free", left: free - used - 1, id: w!.id, kind, balance: Number(w!.balance) };
    }
    const price = Math.max(0, Math.floor(a.price));
    if (price > 0) {
      // The charge, its row and the day's totals: all or nothing
      const paid = this.ctx.storage.transactionSync(() => {
        const r = this.one("UPDATE who SET balance = balance - ?1, day = ?2, used = ?3 WHERE one = 1 AND balance >= ?1 RETURNING balance", price, a.day, used);
        if (!r) return null;
        const row = this.one(
          "INSERT INTO calls (at, day, op, cents, version, source) VALUES (?, ?, ?, ?, ?, 'config') RETURNING n",
          Date.now(),
          a.day,
          String(a.op || "").slice(0, 200),
          price,
          a.version ?? null
        )!;
        this.count(a.day, "paid", price);
        return { balance: Number(r.balance), call: Number(row.n) };
      });
      if (paid) {
        this.prune(a.day);
        await this.rollupLater();
        return { ok: true, how: "paid", charged: price, call: paid.call, id: w!.id, kind, balance: paid.balance };
      }
    }
    return { ok: false, why: "pay", id: w!.id, kind, balance: Number(w!.balance) };
  }

  /** The app's X-Price (or a failed answer) changed what the call cost:
   *  the difference, also below zero (the call that went over) */
  async settle(a: { ref: OpenRef; call: number; diff: number; day: string; source: PriceSource }): Promise<{ balance: number }> {
    const w = this.who();
    if (!w) return { balance: 0 };
    if (w.alias) return openStub(this.env, a.ref, w.alias).settle(a);
    const diff = Math.trunc(a.diff);
    return this.ctx.storage.transactionSync(() => {
      const r = this.one("UPDATE who SET balance = balance - ? WHERE one = 1 RETURNING balance", diff)!;
      this.sql.exec("UPDATE calls SET cents = cents + ?, source = ? WHERE n = ?", diff, a.source, a.call);
      this.sql.exec("INSERT INTO days (day, cents) VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET cents = cents + excluded.cents", a.day, diff);
      return { balance: Number(r.balance) };
    });
  }

  /** The caller's own statement (GET /.firmkit/balance with its key): the
   *  balance, its latest paid calls, its days and its top-ups */
  async statement(a: { ref: OpenRef; keyHash: string }): Promise<Statement | null> {
    const w = this.who();
    if (!w || !this.one("SELECT 1 AS x FROM keys WHERE hash = ?", a.keyHash)) return null;
    if (w.alias) return openStub(this.env, a.ref, w.alias).ledger();
    return this.ledger();
  }
  /** The statement without a key check: the owner's overview, and an alias's own */
  async ledger(): Promise<Statement | null> {
    const w = this.who();
    if (!w) return null;
    const calls = this.sql.exec("SELECT at, op, cents, version, source FROM calls ORDER BY n DESC LIMIT ?", OPEN_OBJECT_LIMITS.statementCalls).toArray() as CallRow[];
    const days = this.sql.exec("SELECT day, free, paid, cents FROM days ORDER BY day DESC LIMIT 31").toArray() as Statement["days"];
    const topups = this.sql
      .exec("SELECT pi, cents, currency, refunded, auto, at FROM topups WHERE credited = 1 ORDER BY at DESC LIMIT 50")
      .toArray()
      .map((t) => ({ pi: String(t.pi), cents: Number(t.cents), currency: String(t.currency || ""), refunded: Number(t.refunded), auto: !!t.auto, at: Number(t.at) }));
    return { id: String(w.id), kind: String(w.kind), balance: Number(w.balance), calls, days, topups };
  }

  /** Paid calls' rows older than CALL_DAYS: the alarm, when the oldest is due */
  private async rollupLater(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) !== null) return;
    const first = this.one("SELECT MIN(at) AS at FROM calls");
    if (first?.at) await this.ctx.storage.setAlarm(Number(first.at) + OPEN_OBJECT_LIMITS.callMs);
  }

  /** A key for this identity (its SHA-256; the key itself was shown once) */
  async addKey(a: { ref: OpenRef; id: string; kind: CallerKind; keyHash: string }): Promise<{ ok: true } | { error: string }> {
    const w = this.who() || this.create(a.id, a.kind);
    if (w.id !== a.id) return { error: "not this identity" };
    const n = Number(this.one("SELECT COUNT(*) AS n FROM keys")?.n) || 0;
    // The oldest goes when there are too many
    if (n >= OPEN_OBJECT_LIMITS.keys) this.sql.exec("DELETE FROM keys WHERE hash = (SELECT hash FROM keys ORDER BY at LIMIT 1)");
    this.sql.exec("INSERT OR IGNORE INTO keys (hash, at) VALUES (?, ?)", a.keyHash, Date.now());
    return { ok: true };
  }

  /** A paid top-up (Checkout or an agent's charge), once per PaymentIntent
   *  whichever of the webhook and the return page comes first; a refund
   *  seen before it is taken off then */
  async credit(a: { ref: OpenRef; id: string; kind: CallerKind; pi: string; session?: string; cents: number; currency: string; auto?: boolean; refunded?: number }): Promise<{ credited: boolean; balance: number }> {
    const w = this.who() || this.create(a.id, a.kind);
    const t = this.one("SELECT * FROM topups WHERE pi = ?", a.pi);
    if (t?.credited) return { credited: false, balance: Number(w.balance) };
    const cents = Math.max(0, Math.floor(a.cents));
    // What Stripe says was refunded already: by an event seen before, or the charge itself
    const refunded = Math.min(cents, Math.max(Number(t?.refunded) || 0, Math.floor(Number(a.refunded) || 0)));
    this.sql.exec(
      `INSERT INTO topups (pi, session, cents, currency, credited, refunded, auto, at) VALUES (?1, ?2, ?3, ?4, 1, ?5, ?6, ?7)
       ON CONFLICT(pi) DO UPDATE SET session = ?2, cents = ?3, currency = ?4, credited = 1, auto = ?6`,
      a.pi,
      a.session ?? null,
      cents,
      String(a.currency || "").toLowerCase(),
      refunded,
      a.auto ? 1 : 0,
      Date.now()
    );
    const r = this.one("UPDATE who SET balance = balance + ? WHERE one = 1 RETURNING balance", cents - refunded)!;
    return { credited: true, balance: Number(r.balance) };
  }

  /** A refund of a top-up: Stripe's refunded total, so a repeated or late
   *  event changes nothing twice. Before its credit: kept for then. */
  async refund(a: { ref?: OpenRef; pi: string; refunded: number }): Promise<{ changed: boolean; balance: number }> {
    const w = this.who();
    const total = Math.max(0, Math.floor(a.refunded));
    const t = this.one("SELECT * FROM topups WHERE pi = ?", a.pi);
    if (!t) {
      this.sql.exec("INSERT INTO topups (pi, refunded, at) VALUES (?, ?, ?)", a.pi, total, Date.now());
      return { changed: false, balance: Number(w?.balance) || 0 };
    }
    const more = Math.min(total, t.credited ? Number(t.cents) : total) - Number(t.refunded);
    if (more <= 0) return { changed: false, balance: Number(w?.balance) || 0 };
    this.sql.exec("UPDATE topups SET refunded = refunded + ? WHERE pi = ?", more, a.pi);
    if (!t.credited || !w) return { changed: false, balance: Number(w?.balance) || 0 };
    const r = this.one("UPDATE who SET balance = balance - ? WHERE one = 1 RETURNING balance", more)!;
    return { changed: true, balance: Number(r.balance) };
  }

  /** The buy page's key, once per paid Checkout Session */
  async keyForSession(session: string): Promise<boolean> {
    return !!this.one("UPDATE topups SET keyed = 1 WHERE session = ? AND credited = 1 AND keyed = 0 RETURNING pi", session);
  }

  /** A card object: the identity that paid with it first (owner the first time) */
  async claimCard(owner: string): Promise<string> {
    return String(this.create(owner, "key").id);
  }
  /** An identity bought without signing in, paid with a card that is
   *  another identity's: its calls and credit go there (made here first
   *  when its key comes after paying) */
  async setAlias(a: { id: string; to: string }): Promise<void> {
    this.create(a.id, "key");
    this.sql.exec("UPDATE who SET alias = ? WHERE one = 1 AND id = ? AND kind = 'key' AND ? != id", a.to, a.id, a.to);
  }

  /** An IP counter: today's free calls of one hashed IP */
  async takeIp(a: { hash: string; day: string; free: number }): Promise<{ ok: boolean; left: number }> {
    const r = this.one("SELECT day, n FROM ips WHERE hash = ?", a.hash);
    const n = r && r.day === a.day ? Number(r.n) : 0;
    if (n >= a.free) return { ok: false, left: 0 };
    this.sql.exec("INSERT INTO ips (hash, day, n, at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(hash) DO UPDATE SET day = ?2, n = ?3", a.hash, a.day, n + 1, Date.now());
    if (!r && (await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + OPEN_OBJECT_LIMITS.ipMs);
    return { ok: true, left: a.free - n - 1 };
  }

  /** IP rows go 24 hours after they were made; paid calls' rows after
   *  CALL_DAYS (their days' totals hold them already) */
  async alarm(): Promise<void> {
    const now = Date.now();
    this.sql.exec("DELETE FROM ips WHERE at <= ?", now - OPEN_OBJECT_LIMITS.ipMs);
    this.sql.exec("DELETE FROM calls WHERE at <= ?", now - OPEN_OBJECT_LIMITS.callMs);
    const ip = Number(this.one("SELECT MIN(at) AS at FROM ips")?.at) || 0;
    const call = Number(this.one("SELECT MIN(at) AS at FROM calls")?.at) || 0;
    const next = [ip && ip + OPEN_OBJECT_LIMITS.ipMs, call && call + OPEN_OBJECT_LIMITS.callMs].filter((t) => t > 0);
    if (next.length) await this.ctx.storage.setAlarm(Math.min(...next));
  }

  private prune(day: string) {
    // Once a month at most a row goes: spending older than OPEN_OBJECT_LIMITS.days
    if (!day.endsWith("-01")) return;
    const before = new Date(Date.parse(day) - OPEN_OBJECT_LIMITS.days * 86_400_000).toISOString().slice(0, 10);
    this.sql.exec("DELETE FROM days WHERE day < ?", before);
  }
}
