// AppOpen: one Durable Object per caller identity of an app environment
// with "open" (app-open-gate.ts), and 16 shared counters for callers
// without a key (ip-0 ... ip-15). Every change is one synchronous SQL step,
// so each object is the single writer of its balance.
//
// An identity is named by an opaque id (o_<hmac or random>, openName): its
// object holds its kind, its keys (SHA-256 only), its balance in cents and
// that balance's currency, today's free calls (a counter, no rows), a row per
// PAID call (time, method and path, what was held, what it cost, the app
// version, and where the price came from: the config, the app's X-Price, or
// nothing for a failed answer), its totals per day, and its top-ups (Stripe's
// PaymentIntent ids, credited once each; refunds and disputes as the totals
// Stripe says; kept for good).
//
// The balance never goes below zero by a call: a paid call holds the most it
// may cost (maxPrice) when it starts, and settle gives back what it didn't
// cost, never more than it held. Only a refund or a dispute of credit that
// was spent already takes it below zero (the next top-up pays that first).
//
// The rows are the proof in a dispute and what the caller's statement shows
// (GET /.firmkit/balance); Analytics Engine samples, so it can't be the
// ledger. The daily totals count every call as it happens, so after 90 days
// the alarm rolls a row up by deleting it.
//
// Login by payment: a card object (c_<hash>) names the first anonymous
// identity (a key bought without signing in) that paid with that card. A
// later anonymous identity with no balance that pays with it points there
// (alias): its calls, credit, refunds and disputes go there. An alias is to
// the final identity, never to itself, never in a loop, and at most
// OPEN_MAX_HOPS deep.
//
// A Firmkit company's caller token (app-open-token.ts) is taken once: its
// id is kept here until it expires (a minute), so the app it is passed on
// to can't spend it again.
//
// An IP counter holds a row per hashed IP for today (free calls) and the
// pages' per-IP limits, each deleted 24 hours after it was made (its alarm).
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../../platform/types";
import { regionEnv } from "../../platform/region-files";
import { openStub, type OpenRef, type TakeAnswer } from "./app-open-gate";
import type { CallerKind, OpenConfig } from "./app-open-config";

const SCHEMA = `CREATE TABLE IF NOT EXISTS who (one INTEGER PRIMARY KEY CHECK (one = 1), id TEXT NOT NULL, kind TEXT NOT NULL, alias TEXT, targets INTEGER NOT NULL DEFAULT 0, balance INTEGER NOT NULL DEFAULT 0, currency TEXT, day TEXT, used INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS keys (hash TEXT PRIMARY KEY, at INTEGER NOT NULL, last TEXT);
CREATE TABLE IF NOT EXISTS days (day TEXT PRIMARY KEY, free INTEGER NOT NULL DEFAULT 0, paid INTEGER NOT NULL DEFAULT 0, cents INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS topups (pi TEXT PRIMARY KEY, session TEXT, cents INTEGER NOT NULL DEFAULT 0, currency TEXT, credited INTEGER NOT NULL DEFAULT 0, refunded INTEGER NOT NULL DEFAULT 0, disputed INTEGER NOT NULL DEFAULT 0, auto INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS disputes (id TEXT PRIMARY KEY, pi TEXT NOT NULL, amount INTEGER NOT NULL, applied INTEGER NOT NULL DEFAULT 0, withdrawn INTEGER NOT NULL DEFAULT 0, reinstated INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS gone (one INTEGER PRIMARY KEY CHECK (one = 1), at INTEGER NOT NULL, alias TEXT);
CREATE TABLE IF NOT EXISTS gone_pis (pi TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS sessions (session TEXT PRIMARY KEY, keyed INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS ips (hash TEXT PRIMARY KEY, day TEXT NOT NULL, n INTEGER NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS limits (k TEXT PRIMARY KEY, day TEXT NOT NULL, n INTEGER NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS orders (pi TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS calls (n INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, day TEXT NOT NULL, op TEXT NOT NULL, held INTEGER NOT NULL, cents INTEGER NOT NULL, settled INTEGER NOT NULL DEFAULT 0, version TEXT, source TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS once_ids (jti TEXT PRIMARY KEY, exp INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS calls_at ON calls (at)`;

/** Keys per identity; days of totals kept; how long an IP row and a paid
 *  call's row live; calls a statement shows */
export const OPEN_OBJECT_LIMITS = { keys: 20, days: 400, ipMs: 86_400_000, callMs: 90 * 86_400_000, statementCalls: 100 };
/** The deepest an alias is followed (a backstop: setAlias makes none deeper than 1) */
export const OPEN_MAX_HOPS = 4;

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
  currency: string | null;
  calls: CallRow[];
  days: { day: string; free: number; paid: number; cents: number }[];
  topups: { pi: string; cents: number; currency: string; refunded: number; disputed: number; auto: boolean; at: number }[];
}

type Row = Record<string, any>;
interface Sql {
  exec(q: string, ...a: unknown[]): Iterable<Row> & { toArray(): Row[] };
}

function hop(hops: number | undefined): number {
  const n = (Number(hops) || 0) + 1;
  if (n > OPEN_MAX_HOPS) throw new Error("Open Access: an alias chain is too long");
  return n;
}

/** How long a caller token's jti is kept past its exp (clock skew) */
export const ONCE_SKEW_MS = 60_000;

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
  /** Wiped (wipe): only this mark and the top-ups it had credited are left */
  private gone(): boolean {
    return !!this.one("SELECT 1 AS x FROM gone");
  }
  /** Wiped: where it pointed (refunds and disputes follow it there), or
   *  null; not wiped: undefined */
  private goneAlias(): string | null | undefined {
    const g = this.one("SELECT alias FROM gone");
    return g ? (g.alias ? String(g.alias) : null) : undefined;
  }
  private hasKey(hash: string): boolean {
    return !!this.one("SELECT 1 AS x FROM keys WHERE hash = ?", hash);
  }

  /** One call: a free one while today's are left, else the most it may
   *  cost (hold) off the balance when it covers that. A key must be one of
   *  this identity's. */
  async take(a: { ref: OpenRef; id: string; kind?: CallerKind; keyHash?: string; once?: { jti: string; exp: number }; free: OpenConfig["free"]; price: number; hold?: number; day: string; op?: string; version?: string; /** An order (app-open-gate.ts): the payment this hold spends */ order?: string; hops?: number }): Promise<TakeAnswer> {
    if (a.once) {
      const now = Date.now();
      this.sql.exec("DELETE FROM once_ids WHERE exp <= ?", now);
      if (this.one("SELECT 1 AS x FROM once_ids WHERE jti = ?", a.once.jti)) return { ok: false, why: "used" };
      // Kept a minute past its exp: another isolate's clock may be behind
      this.sql.exec("INSERT INTO once_ids (jti, exp) VALUES (?, ?)", a.once.jti, Math.max(now, Math.floor(a.once.exp)) + ONCE_SKEW_MS);
    }
    let w = this.who();
    let made: { made?: true } = {};
    if (a.keyHash) {
      const k = w ? this.one("SELECT last FROM keys WHERE hash = ?", a.keyHash) : undefined;
      if (!k) return { ok: false, why: "key" };
      if (k.last !== a.day) this.sql.exec("UPDATE keys SET last = ? WHERE hash = ?", a.day, a.keyHash);
    } else if (!w) {
      if (!a.kind || a.hops) return { ok: false, why: "key" };
      w = this.create(a.id, a.kind);
      made = { made: true };
    }
    // Bought without signing in, then paid with a card known here: that identity's balance
    if (w!.alias) return openStub(this.env, a.ref, w!.alias).take({ ...a, id: w!.alias, keyHash: undefined, kind: undefined, hops: hop(a.hops) });
    const kind = w!.kind as CallerKind;
    const free = kind === "key" ? 0 : Number(a.free[kind]) || 0;
    const used = w!.day === a.day ? Number(w!.used) : 0;
    if (used < free) {
      this.sql.exec("UPDATE who SET day = ?, used = ? WHERE one = 1", a.day, used + 1);
      this.count(a.day, "free");
      return { ok: true, how: "free", left: free - used - 1, id: w!.id, kind, balance: Number(w!.balance), ...made };
    }
    const price = Math.max(0, Math.floor(a.price));
    const most = Math.max(price, Math.floor(Number(a.hold) || 0));
    if (price > 0) {
      // The hold, its row and the day's totals: all or nothing. The hold is
      // maxPrice, or what is left when that is less (but at least the
      // price): the last of the credit buys a last call
      const paid = this.ctx.storage.transactionSync(() => {
        const bal = Number(this.one("SELECT balance FROM who WHERE one = 1")?.balance) || 0;
        if (bal < price) return null;
        const held = Math.min(most, bal);
        const r = this.one("UPDATE who SET balance = balance - ?1, day = ?2, used = ?3 WHERE one = 1 AND balance >= ?1 RETURNING balance", held, a.day, used);
        if (!r) return null;
        const row = this.one(
          "INSERT INTO calls (at, day, op, held, cents, version, source) VALUES (?, ?, ?, ?, ?, ?, 'config') RETURNING n",
          Date.now(),
          a.day,
          String(a.op || "").slice(0, 200),
          held,
          held,
          a.version ?? null
        )!;
        this.count(a.day, "paid", held);
        // Its payment is the order's from here: given back at Stripe, it takes no credit (settle at 0 ends this)
        if (a.order) this.sql.exec("INSERT OR IGNORE INTO orders (pi) VALUES (?)", a.order);
        return { balance: Number(r.balance), call: Number(row.n), held };
      });
      if (paid) {
        this.prune(a.day);
        await this.rollupLater();
        return { ok: true, how: "paid", charged: paid.held, call: paid.call, id: w!.id, kind, balance: paid.balance };
      }
    }
    return { ok: false, why: "pay", id: w!.id, kind, balance: Number(w!.balance), ...made };
  }

  /** What the call cost (the config's price, the app's X-Price, 0 for a
   *  failed answer), at most what it held: the rest goes back, once */
  async settle(a: { ref: OpenRef; call: number; cents: number; day: string; source: PriceSource; /** An order's payment: at 0 it is credit again, in the same step */ order?: string; hops?: number }): Promise<{ balance: number; cents: number }> {
    const w = this.who();
    if (!w) return { balance: 0, cents: 0 };
    if (w.alias) return openStub(this.env, a.ref, w.alias).settle({ ...a, hops: hop(a.hops) });
    return this.ctx.storage.transactionSync(() => {
      const c = this.one("SELECT held, cents, settled, day FROM calls WHERE n = ?", a.call);
      if (!c || c.settled) return { balance: Number(w.balance), cents: Number(c?.cents) || 0 };
      const cents = Math.min(Number(c.held), Math.max(0, Math.floor(Number(a.cents) || 0)));
      const back = Number(c.cents) - cents;
      // (an order's payment that went back already isn't credit again)
      const t = a.order && !cents ? this.one("SELECT refunded + disputed AS n FROM topups WHERE pi = ?", a.order) : undefined;
      const r = this.one("UPDATE who SET balance = balance + ? WHERE one = 1 RETURNING balance", Math.max(0, back - (Number(t?.n) || 0)))!;
      this.sql.exec("UPDATE calls SET cents = ?, settled = 1, source = ? WHERE n = ?", cents, a.source, a.call);
      this.sql.exec("UPDATE days SET cents = cents - ? WHERE day = ?", back, c.day);
      if (a.order && !cents) this.sql.exec("DELETE FROM orders WHERE pi = ?", a.order);
      return { balance: Number(r.balance), cents };
    });
  }

  /** Whether a key is this identity's, and the currency of its credit
   *  (the buy page: a key's id is used only after this) */
  async checkKey(keyHash: string): Promise<{ ok: boolean; currency: string | null }> {
    const w = this.who();
    return { ok: !!w && this.hasKey(keyHash), currency: w?.currency || null };
  }

  /** The caller's own statement (GET /.firmkit/balance with its key) */
  async statement(a: { ref: OpenRef; keyHash: string }): Promise<Statement | null> {
    const w = this.who();
    if (!w || !this.hasKey(a.keyHash)) return null;
    if (w.alias) return openStub(this.env, a.ref, w.alias).ledger({ ref: a.ref, hops: 1 });
    return this.ledger();
  }
  /** The statement without a key check: the owner's overview, a delete's
   *  check. Without the orders' payments: they went for the orders, so a
   *  refund of one lowers no credit */
  async ledger(a?: { ref: OpenRef; hops?: number }): Promise<Statement | null> {
    const w = this.who();
    if (!w) return null;
    if (w.alias && a?.ref) return openStub(this.env, a.ref, w.alias).ledger({ ref: a.ref, hops: hop(a.hops) });
    const calls = this.sql.exec("SELECT at, op, cents, version, source FROM calls ORDER BY n DESC LIMIT ?", OPEN_OBJECT_LIMITS.statementCalls).toArray() as CallRow[];
    const days = this.sql.exec("SELECT day, free, paid, cents FROM days ORDER BY day DESC LIMIT 31").toArray() as Statement["days"];
    const topups = this.sql
      .exec("SELECT pi, cents, currency, refunded, disputed, auto, at FROM topups WHERE credited = 1 AND pi NOT IN (SELECT pi FROM orders) ORDER BY at DESC, rowid DESC LIMIT 50")
      .toArray()
      .map((t) => ({ pi: String(t.pi), cents: Number(t.cents), currency: String(t.currency || ""), refunded: Number(t.refunded), disputed: Number(t.disputed), auto: !!t.auto, at: Number(t.at) }));
    return { id: String(w.id), kind: String(w.kind), balance: Number(w.balance), currency: w.currency || null, calls, days, topups };
  }

  /** Paid calls' rows older than 90 days: the alarm, when the oldest is due */
  private async rollupLater(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) !== null) return;
    const first = this.one("SELECT MIN(at) AS at FROM calls");
    if (first?.at) await this.ctx.storage.setAlarm(Number(first.at) + OPEN_OBJECT_LIMITS.callMs);
  }

  /** A key for this identity (its SHA-256; the key itself was shown once) */
  async addKey(a: { ref: OpenRef; id: string; kind: CallerKind; keyHash: string }): Promise<{ ok: true } | { error: string }> {
    const w = this.who() || this.create(a.id, a.kind);
    if (w.id !== a.id || w.kind !== a.kind) return { error: "not this identity" };
    const n = Number(this.one("SELECT COUNT(*) AS n FROM keys")?.n) || 0;
    // The oldest goes when there are too many
    if (n >= OPEN_OBJECT_LIMITS.keys) this.sql.exec("DELETE FROM keys WHERE hash = (SELECT hash FROM keys ORDER BY at LIMIT 1)");
    this.sql.exec("INSERT OR IGNORE INTO keys (hash, at) VALUES (?, ?)", a.keyHash, Date.now());
    return { ok: true };
  }

  /** The buy page made this anonymous identity for a Checkout Session: its
   *  key may be shown once, after that session is paid (keyForSession) */
  async expectSession(a: { id: string; session: string }): Promise<void> {
    this.create(a.id, "key");
    this.sql.exec("INSERT OR IGNORE INTO sessions (session, at) VALUES (?, ?)", a.session, Date.now());
  }
  /** The buy page's key (its SHA-256), once per paid Checkout Session it
   *  made this identity for: the key and the mark in one step, so a page
   *  that fails before it shows the key changes nothing (try again) */
  async keyForSession(a: { session: string; keyHash: string }): Promise<boolean> {
    const w = this.who();
    if (!w || w.kind !== "key") return false;
    return this.ctx.storage.transactionSync(() => {
      if (!this.one("UPDATE sessions SET keyed = 1 WHERE session = ? AND keyed = 0 RETURNING session", a.session)) return false;
      const n = Number(this.one("SELECT COUNT(*) AS n FROM keys")?.n) || 0;
      if (n >= OPEN_OBJECT_LIMITS.keys) this.sql.exec("DELETE FROM keys WHERE hash = (SELECT hash FROM keys ORDER BY at LIMIT 1)");
      this.sql.exec("INSERT OR IGNORE INTO keys (hash, at) VALUES (?, ?)", a.keyHash, Date.now());
      return true;
    });
  }

  /** A paid top-up (Checkout or an agent's charge), once per PaymentIntent
   *  whichever of the webhook and the return page comes first; refunds and
   *  disputes seen before it are taken off then. Another currency than the
   *  balance's: refused (mixed; the payment needs a refund). */
  async credit(a: { ref: OpenRef; id: string; kind: CallerKind; pi: string; session?: string; cents: number; currency: string; auto?: boolean; refunded?: number; hops?: number }): Promise<{ credited: boolean; balance: number; to: string; added: number; mixed?: true; gone?: { seen: boolean } }> {
    // Wiped with its app: never credited here; whether it had this payment already
    if (this.gone()) return { credited: false, balance: 0, to: a.id, added: 0, gone: { seen: !!this.one("SELECT 1 AS x FROM gone_pis WHERE pi = ?", a.pi) } };
    const w = this.who() || this.create(a.id, a.kind);
    if (w.alias) return openStub(this.env, a.ref, w.alias).credit({ ...a, id: w.alias, hops: hop(a.hops) });
    const currency = String(a.currency || "").toLowerCase();
    const t = this.one("SELECT * FROM topups WHERE pi = ?", a.pi);
    if (t?.credited) return { credited: false, balance: Number(w.balance), to: String(w.id), added: 0 };
    if (w.currency && w.currency !== currency) return { credited: false, balance: Number(w.balance), to: String(w.id), added: 0, mixed: true };
    const cents = Math.max(0, Math.floor(a.cents));
    // What Stripe says was refunded or disputed already: by an event seen before, or the charge itself
    const refunded = Math.min(cents, Math.max(Number(t?.refunded) || 0, Math.floor(Number(a.refunded) || 0)));
    const disputed = Math.min(cents - refunded, Number(t?.disputed) || 0);
    return this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        `INSERT INTO topups (pi, session, cents, currency, credited, refunded, disputed, auto, at) VALUES (?1, ?2, ?3, ?4, 1, ?5, ?6, ?7, ?8)
         ON CONFLICT(pi) DO UPDATE SET session = ?2, cents = ?3, currency = ?4, credited = 1, refunded = ?5, disputed = ?6, auto = ?7`,
        a.pi,
        a.session ?? null,
        cents,
        currency,
        refunded,
        disputed,
        a.auto ? 1 : 0,
        Date.now()
      );
      const r = this.one("UPDATE who SET balance = balance + ?, currency = ? WHERE one = 1 RETURNING balance", cents - refunded - disputed, currency)!;
      return { credited: true, balance: Number(r.balance), to: String(w.id), added: cents - refunded - disputed };
    });
  }

  /** Whether this payment is an order's (held for it, or placed): its money
   *  went for the order, so a refund or dispute (a return) takes no credit */
  private placed(pi: string): boolean {
    return !!this.one("SELECT 1 AS x FROM orders WHERE pi = ?", pi);
  }

  /** A refund of a top-up: Stripe's refunded total, so a repeated or late
   *  event changes nothing twice. Before its credit: kept for then. */
  async refund(a: { ref: OpenRef; pi: string; refunded: number; hops?: number }): Promise<{ changed: boolean; balance: number; delta: number }> {
    const g = this.goneAlias();
    if (g !== undefined) return g ? openStub(this.env, a.ref, g).refund({ ...a, hops: hop(a.hops) }) : { changed: false, balance: 0, delta: 0 };
    const w = this.who();
    if (w?.alias) return openStub(this.env, a.ref, w.alias).refund({ ...a, hops: hop(a.hops) });
    const total = Math.max(0, Math.floor(a.refunded));
    const t = this.one("SELECT * FROM topups WHERE pi = ?", a.pi);
    if (!t) {
      this.sql.exec("INSERT INTO topups (pi, refunded, at) VALUES (?, ?, ?)", a.pi, total, Date.now());
      return { changed: false, balance: Number(w?.balance) || 0, delta: 0 };
    }
    const more = Math.min(total, t.credited ? Number(t.cents) - Number(t.disputed) : total) - Number(t.refunded);
    if (more <= 0) return { changed: false, balance: Number(w?.balance) || 0, delta: 0 };
    return this.ctx.storage.transactionSync(() => {
      this.sql.exec("UPDATE topups SET refunded = refunded + ? WHERE pi = ?", more, a.pi);
      if (!t.credited || !w || this.placed(a.pi)) return { changed: false, balance: Number(w?.balance) || 0, delta: 0 };
      const r = this.one("UPDATE who SET balance = balance - ? WHERE one = 1 RETURNING balance", more)!;
      return { changed: true, balance: Number(r.balance), delta: -more };
    });
  }

  /** A dispute of a top-up: its funds withdrawn (the credit goes, as a
   *  refund) or reinstated (it comes back), once each per dispute. What it
   *  takes is at most what is left of that top-up (cents - refunded -
   *  disputed): a refund and a dispute of the same money take it once. A
   *  reinstatement gives back what its withdrawal took. */
  async dispute(a: { ref: OpenRef; id: string; pi: string; amount: number; withdrawn: boolean; hops?: number }): Promise<{ changed: boolean; balance: number; delta: number }> {
    const g = this.goneAlias();
    if (g !== undefined) return g ? openStub(this.env, a.ref, g).dispute({ ...a, hops: hop(a.hops) }) : { changed: false, balance: 0, delta: 0 };
    const w = this.who();
    if (w?.alias) return openStub(this.env, a.ref, w.alias).dispute({ ...a, hops: hop(a.hops) });
    const amount = Math.max(0, Math.floor(a.amount));
    const same = { changed: false, balance: Number(w?.balance) || 0, delta: 0 };
    return this.ctx.storage.transactionSync(() => {
      const d = this.one("SELECT withdrawn, reinstated, applied FROM disputes WHERE id = ?", a.id);
      // Each once; a reinstatement that comes first is remembered, and its withdrawal then takes nothing
      if (a.withdrawn ? Number(d?.withdrawn) : Number(d?.reinstated)) return same;
      if (!d) this.sql.exec("INSERT INTO disputes (id, pi, amount, at) VALUES (?, ?, ?, ?)", a.id, a.pi, amount, Date.now());
      if (!a.withdrawn && !Number(d?.withdrawn)) {
        this.sql.exec("UPDATE disputes SET reinstated = 1 WHERE id = ?", a.id);
        return same;
      }
      if (a.withdrawn && Number(d?.reinstated)) {
        this.sql.exec("UPDATE disputes SET withdrawn = 1 WHERE id = ?", a.id);
        return same;
      }
      let t = this.one("SELECT credited, cents, refunded, disputed FROM topups WHERE pi = ?", a.pi);
      if (!t) {
        this.sql.exec("INSERT INTO topups (pi, at) VALUES (?, ?)", a.pi, Date.now());
        t = { credited: 0, cents: 0, refunded: 0, disputed: 0 };
      }
      // Withdrawn: what is left of the top-up (before its credit: all of it,
      // and the credit takes off at most what it adds); reinstated: what that took
      const take = a.withdrawn ? (t.credited ? Math.min(amount, Math.max(0, Number(t.cents) - Number(t.refunded) - Number(t.disputed))) : amount) : -Math.min(Number(d?.applied) || 0, Number(t.disputed) || 0);
      if (a.withdrawn) this.sql.exec("UPDATE disputes SET withdrawn = 1, applied = ? WHERE id = ?", take, a.id);
      else this.sql.exec("UPDATE disputes SET reinstated = 1, applied = 0 WHERE id = ?", a.id);
      this.sql.exec("UPDATE topups SET disputed = MAX(0, disputed + ?) WHERE pi = ?", take, a.pi);
      if (!t.credited || !w || !take || this.placed(a.pi)) return same;
      const r = this.one("UPDATE who SET balance = balance - ? WHERE one = 1 RETURNING balance", take)!;
      return { changed: true, balance: Number(r.balance), delta: -take };
    });
  }

  /** Whether this identity (or where it points, also once wiped) ever
   *  credited that payment. Read only. */
  async seen(a: { ref: OpenRef; pi: string; hops?: number }): Promise<boolean> {
    const g = this.one("SELECT alias FROM gone");
    let alias: string | null;
    if (g) {
      if (this.one("SELECT 1 AS x FROM gone_pis WHERE pi = ?", a.pi)) return true;
      alias = g.alias ? String(g.alias) : null;
    } else {
      if (this.one("SELECT 1 AS x FROM topups WHERE pi = ? AND credited = 1", a.pi)) return true;
      alias = this.who()?.alias ? String(this.who()!.alias) : null;
    }
    return alias ? openStub(this.env, a.ref, alias).seen({ ...a, hops: hop(a.hops) }) : false;
  }

  /** An identity another is about to point to: only a final one (no
   *  alias of its own); from then on it never gets one (no loops) */
  async aliasTarget(from: string): Promise<boolean> {
    return this.ctx.storage.transactionSync(() => {
      const w = this.who();
      if (!w || w.alias || w.id === from) return false;
      this.sql.exec("UPDATE who SET targets = targets + 1 WHERE one = 1");
      return true;
    });
  }

  /** The identity at the end of this one's alias (itself when none) */
  async final(hops = 0): Promise<string> {
    const w = this.who();
    if (!w) return "";
    if (!w.alias) return String(w.id);
    return openStub(this.env, (await this.ctx.storage.get("ref")) as OpenRef, w.alias).final(hop(hops));
  }

  /** A card object: the anonymous identity that paid with it first */
  async claimCard(owner: string): Promise<string> {
    return String(this.create(owner, "key").id);
  }
  /** An anonymous identity with no balance and no alias, paid with a card
   *  that is another (final) anonymous identity's: its calls and credit go
   *  there. Refused for anything else (a loop, itself, a balance). */
  async setAlias(a: { ref: OpenRef; id: string; to: string }): Promise<boolean> {
    const ok = (w: Row) => w.id === a.id && w.kind === "key" && !w.alias && Number(w.balance) === 0 && Number(w.targets || 0) === 0 && !!a.to && a.to !== a.id;
    if (!ok(this.create(a.id, "key"))) return false;
    // The target's own end: never back here (a loop), never another alias;
    // it notes that something points to it (then it can't point anywhere)
    if (!(await openStub(this.env, a.ref, a.to).aliasTarget(a.id))) return false;
    await this.ctx.storage.put("ref", a.ref);
    // Checked again and set in one step (another request may have come between)
    return this.ctx.storage.transactionSync(() => {
      if (!ok(this.who()!)) return false;
      return !!this.one("UPDATE who SET alias = ? WHERE one = 1 AND alias IS NULL AND balance = 0 RETURNING id", a.to);
    });
  }

  /** An IP counter: today's free calls of one hashed IP */
  async takeIp(a: { hash: string; day: string; free: number }): Promise<{ ok: boolean; left: number }> {
    const r = this.one("SELECT day, n FROM ips WHERE hash = ?", a.hash);
    const n = r && r.day === a.day ? Number(r.n) : 0;
    if (n >= a.free) return { ok: false, left: 0 };
    this.sql.exec("INSERT INTO ips (hash, day, n, at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(hash) DO UPDATE SET day = ?2, n = ?3", a.hash, a.day, n + 1, Date.now());
    if (!r) await this.alarmIn(OPEN_OBJECT_LIMITS.ipMs);
    return { ok: true, left: a.free - n - 1 };
  }
  /** An IP counter: one more of a page's per-IP limit today (false: used up) */
  async limit(a: { key: string; day: string; max: number }): Promise<boolean> {
    const r = this.one("SELECT day, n FROM limits WHERE k = ?", a.key);
    const n = r && r.day === a.day ? Number(r.n) : 0;
    if (n >= a.max) return false;
    this.sql.exec("INSERT INTO limits (k, day, n, at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(k) DO UPDATE SET day = ?2, n = ?3", a.key, a.day, n + 1, Date.now());
    if (!r) await this.alarmIn(OPEN_OBJECT_LIMITS.ipMs);
    return true;
  }
  private async alarmIn(ms: number) {
    const at = await this.ctx.storage.getAlarm();
    if (at === null || at > Date.now() + ms) await this.ctx.storage.setAlarm(Date.now() + ms);
  }

  /** Everything here goes: the app was deleted for good (its credit was refunded first) */
  /** The app is deleted for good: everything goes in one step, except a
   *  mark that it is gone and which payments it had credited (a payment
   *  that comes later is refunded, not credited: credit()). Refused while
   *  a balance is left (credit that came after the delete's check). */
  async wipe(): Promise<boolean> {
    const done = this.ctx.storage.transactionSync(() => {
      const w = this.who();
      if (w && !w.alias && Number(w.balance) > 0) return false;
      const pis = this.sql.exec("SELECT pi FROM topups WHERE credited = 1").toArray();
      for (const t of ["who", "keys", "days", "topups", "disputes", "sessions", "ips", "limits", "calls", "orders", "once_ids"]) this.sql.exec(`DELETE FROM ${t}`);
      // Where it pointed stays: a late payment's check follows it (seen)
      this.sql.exec("INSERT OR IGNORE INTO gone (one, at, alias) VALUES (1, ?, ?)", Date.now(), w?.alias ?? null);
      for (const r of pis) this.sql.exec("INSERT OR IGNORE INTO gone_pis (pi) VALUES (?)", r.pi);
      return true;
    });
    if (done) await this.ctx.storage.deleteAlarm();
    return done;
  }

  /** IP rows and limits go 24 hours after they were made; paid calls'
   *  rows after 90 days (their days' totals hold them already) */
  async alarm(): Promise<void> {
    const now = Date.now();
    this.sql.exec("DELETE FROM ips WHERE at <= ?", now - OPEN_OBJECT_LIMITS.ipMs);
    this.sql.exec("DELETE FROM limits WHERE at <= ?", now - OPEN_OBJECT_LIMITS.ipMs);
    this.sql.exec("DELETE FROM calls WHERE at <= ?", now - OPEN_OBJECT_LIMITS.callMs);
    const ip = Math.min(...[this.one("SELECT MIN(at) AS at FROM ips")?.at, this.one("SELECT MIN(at) AS at FROM limits")?.at].map((t) => Number(t) || Infinity));
    const call = Number(this.one("SELECT MIN(at) AS at FROM calls")?.at) || 0;
    const next = [Number.isFinite(ip) ? ip + OPEN_OBJECT_LIMITS.ipMs : 0, call && call + OPEN_OBJECT_LIMITS.callMs].filter((t) => t > 0);
    if (next.length) await this.ctx.storage.setAlarm(Math.min(...next));
  }

  private prune(day: string) {
    // Once a month at most a row goes: spending older than OPEN_OBJECT_LIMITS.days
    if (!day.endsWith("-01")) return;
    const before = new Date(Date.parse(day) - OPEN_OBJECT_LIMITS.days * 86_400_000).toISOString().slice(0, 10);
    this.sql.exec("DELETE FROM days WHERE day < ?", before);
  }
}
