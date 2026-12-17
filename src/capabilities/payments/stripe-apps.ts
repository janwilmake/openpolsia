// Payments in a company's apps and the AI's bash (the company DO's side of
// stripe-connect.ts).
//
// An app asks for payments in apps/<app>/openpolsia.json:
//   "stripe": true
//   "stripe": {"webhook": "/stripe/webhook", "events": ["checkout.session.completed"]}
// and gets, as plain strings in its env (worker apps only):
//   env.STRIPE_KEY             its own key: test mode in the preview; live in
//                              production once the founder onboarded, or at
//                              once on the founder's own account for a
//                              company only they are in (stripe-owner.ts;
//                              until then LIVE_OFF_KEY, which the API answers
//                              with a clear error)
//   env.STRIPE_API_HOST        "stripe.openpolsia.com" (new Stripe(key, {host}))
//   env.STRIPE_WEBHOOK_SECRET  with "webhook": the whsec_... its events are
//                              signed with (stripe.webhooks.constructEvent)
// The AI's bash has $STRIPE_KEY, a test key, filled in only for requests to
// stripe.openpolsia.com (net-guard.ts) and masked in everything it sees.
//
// Keys and accounts are made on first use (a deploy or a request of an app
// that asks, the AI's first request with $STRIPE_KEY), one at a time per
// holder. The values are kept here, encrypted like company secrets
// (stripe_local_key); D1 has only their hash (stripe_key), for the API.

import type { Env } from "../../platform/types";
import { seal, open } from "../../platform/secrets";
import {
  STRIPE_API_HOST,
  LIVE_OFF_KEY,
  platformKey,
  getAccount,
  ensureTestAccount,
  ensureConnectWebhook,
  newApiKey,
  newWebhookSecret,
  registerKey,
  revokeKeys,
  stripeSignatureHeader,
  platformCall,
  randomAlnum,
  revokeAppRules,
  STRIPE_API_VERSION,
  type StripeMode
} from "./stripe-connect";
import { onlyItsOwner, sharedRoute } from "./stripe-owner";

export const STRIPE_LOCAL_SQL = `CREATE TABLE IF NOT EXISTS stripe_local_key (
  holder TEXT PRIMARY KEY,
  key_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  key_enc TEXT NOT NULL,
  whsec_enc TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS stripe_sent_request (
  ref TEXT PRIMARY KEY,
  at TEXT NOT NULL
)`;

export const AI_HOLDER = "ai";
/** The AI's live key ($STRIPE_LIVE_KEY): only while live payments are on
 *  and the company has a live account (its own, or the founder's:
 *  stripe-owner.ts); its money-moving calls wait for the founder's approval
 *  (stripe-tools.ts). */
export const AI_LIVE_HOLDER = "ai_live";
export const appHolder = (app: string, env: "preview" | "production") => `app:${app}:${env}`;
/** Preview and the AI test; production is live. */
export const modeOfEnv = (env: "preview" | "production"): StripeMode => (env === "preview" ? "test" : "live");

// ---------- openpolsia.json "stripe" ----------

export interface StripeAppSettings {
  /** Path of the app that takes Stripe's events, or null */
  webhook: string | null;
  /** Event types ("checkout.session.completed", "invoice.*", "*") */
  events: string[];
}

const EVENT_RE = /^(\*|[a-z0-9_]+(\.[a-z0-9_]+)*(\.\*)?)$/;
const MAX_EVENTS = 50;

/** "stripe" of openpolsia.json, checked strictly (deployApp). */
export function parseStripeSettings(v: unknown, file: string): StripeAppSettings | { error: string } {
  const example = `"stripe": {"webhook": "/stripe/webhook", "events": ["checkout.session.completed"]}`;
  if (v === true) return { webhook: null, events: [] };
  if (!v || typeof v !== "object" || Array.isArray(v)) return { error: `"stripe" in ${file} must be true, or like ${example}.` };
  const extra = Object.keys(v).filter((k) => k !== "webhook" && k !== "events");
  if (extra.length) return { error: `"stripe" in ${file} has unknown keys (${extra.slice(0, 5).join(", ")}); only "webhook" and "events", like ${example}.` };
  const o = v as { webhook?: unknown; events?: unknown };
  if (o.webhook === undefined) {
    if (o.events !== undefined) return { error: `"stripe" in ${file} lists events but no "webhook" path to send them to, like ${example}.` };
    return { webhook: null, events: [] };
  }
  if (typeof o.webhook !== "string" || !/^\/[A-Za-z0-9._~\/-]{0,199}$/.test(o.webhook) || o.webhook.includes("//") || /(^|\/)\.\.?(\/|$)/.test(o.webhook)) {
    return { error: `"webhook" in ${file} must be a path of the app, like "/stripe/webhook" (no query).` };
  }
  if (!Array.isArray(o.events) || !o.events.length || o.events.some((e) => typeof e !== "string" || !EVENT_RE.test(e))) {
    return { error: `"events" in ${file} must list Stripe event types, like ["checkout.session.completed", "invoice.paid"].` };
  }
  if (o.events.length > MAX_EVENTS) return { error: `"events" in ${file} lists ${o.events.length} types; at most ${MAX_EVENTS}.` };
  return { webhook: o.webhook, events: [...new Set(o.events as string[])] };
}

/** The same, read leniently from a deployed version: null when absent or
 *  no longer valid. */
export function lenientStripeSettings(v: unknown): StripeAppSettings | null {
  if (v === undefined) return null;
  const s = parseStripeSettings(v, "openpolsia.json");
  return "error" in s ? null : s;
}

export function eventMatches(events: string[], type: string): boolean {
  return events.some((e) => e === "*" || e === type || (e.endsWith(".*") && type.startsWith(e.slice(0, -1))));
}

/** Test events that can be made on request (CompanyApps.stripeTestEvent):
 *  a test object on the company's test account, whose event Stripe then
 *  sends like any other. A checkout can't be completed by API. */
const TEST_PAYMENT = {
  path: "/v1/payment_intents",
  params: {
    amount: 1000,
    currency: "eur",
    payment_method: "pm_card_visa",
    confirm: true,
    automatic_payment_methods: { enabled: true, allow_redirects: "never" },
    description: "OpenPolsia test event"
  }
};
export const STRIPE_TEST_TRIGGERS: Record<string, { path: string; params: Record<string, unknown> }> = {
  "payment_intent.created": TEST_PAYMENT,
  "payment_intent.succeeded": TEST_PAYMENT,
  "charge.succeeded": TEST_PAYMENT,
  "customer.created": { path: "/v1/customers", params: { name: "Test customer", email: "test@example.com", description: "OpenPolsia test event" } },
  "product.created": { path: "/v1/products", params: { name: "Test product (OpenPolsia test event)" } }
};

/** Test events that can be built here (stripeTestEvent): Stripe can't make
 *  them happen through the API (a checkout is paid in a browser), so the
 *  event is put together from the company's latest real test object of
 *  that kind (retrieved from Stripe, so ids and amounts are real), marked
 *  metadata.openpolsia_test_event, livemode false. Test mode only. */
export const SYNTHETIC_TEST_EVENTS = [
  "checkout.session.completed",
  "invoice.paid",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "charge.refunded"
];

/** A synthetic test event (see SYNTHETIC_TEST_EVENTS) on this test
 *  account, as Stripe would send it. */
export async function syntheticTestEvent(env: Env, account: string, type: string): Promise<{ id: string; payload: string; from: string } | { error: string }> {
  const latest = async (path: string, params: Record<string, unknown> = {}) =>
    ((await platformCall(env, "test", "GET", path, { limit: 1, ...params }, { account }))?.data || [])[0] || null;
  const now = Math.floor(Date.now() / 1000);
  let obj: any = null;
  let from = "";
  let previous: Record<string, unknown> | undefined;
  if (type === "checkout.session.completed") {
    obj = await latest("/v1/checkout/sessions");
    from = obj ? `the latest test Checkout Session (${obj.id})` : "";
    if (!obj) {
      obj = await platformCall(env, "test", "POST", "/v1/checkout/sessions", {
        mode: "payment",
        success_url: "https://example.com/paid",
        cancel_url: "https://example.com/cancelled",
        line_items: [{ quantity: 1, price_data: { currency: "eur", unit_amount: 1000, product_data: { name: "OpenPolsia test" } } }]
      }, { account });
      from = `a new test Checkout Session (${obj.id}, EUR 10.00)`;
    }
    obj = {
      ...obj,
      status: "complete",
      payment_status: obj.mode === "setup" ? "no_payment_required" : "paid",
      customer_details: obj.customer_details || { email: obj.customer_email || "test@example.com", name: "Test Customer" }
    };
  } else if (type === "invoice.paid") {
    obj = await latest("/v1/invoices");
    if (!obj) return { error: "There is no test invoice yet: make one first (POST /v1/invoices with $STRIPE_KEY), then send invoice.paid again." };
    from = `the latest test invoice (${obj.id})`;
    obj = { ...obj, status: "paid", paid: true, amount_paid: obj.amount_due ?? obj.total ?? 0, amount_remaining: 0 };
  } else if (type.startsWith("customer.subscription.")) {
    obj = await latest("/v1/subscriptions", { status: "all" });
    if (!obj) return { error: "There is no test subscription yet: make one first (a subscription Checkout, or POST /v1/subscriptions with $STRIPE_KEY), then send it again." };
    from = `the latest test subscription (${obj.id})`;
    if (type.endsWith(".deleted")) obj = { ...obj, status: "canceled", canceled_at: now, ended_at: now };
    if (type.endsWith(".updated")) previous = { status: obj.status };
  } else if (type === "charge.refunded") {
    obj = await latest("/v1/charges");
    if (!obj) return { error: "There is no test payment yet: make one first (testAppWrite with type payment_intent.succeeded), then send charge.refunded again." };
    from = `the latest test payment (${obj.id})`;
    const paid = Number(obj.amount_captured ?? obj.amount) || 0;
    previous = { amount_refunded: Number(obj.amount_refunded) || 0, refunded: false };
    obj = { ...obj, refunded: true, amount_refunded: paid };
  } else {
    return { error: `${type} can't be built here.` };
  }
  obj = { ...obj, metadata: { ...(obj.metadata || {}), openpolsia_test_event: "true" } };
  const id = `evt_test_openpolsia_${randomAlnum(16)}`;
  const event = {
    id,
    object: "event",
    api_version: STRIPE_API_VERSION,
    created: now,
    type,
    livemode: false,
    account,
    pending_webhooks: 1,
    request: { id: null, idempotency_key: null },
    data: { object: obj, ...(previous ? { previous_attributes: previous } : {}) }
  };
  return { id, payload: JSON.stringify(event), from };
}

// ---------- Keys of this company ----------

interface LocalKeyRow {
  holder: string;
  key_id: string;
  mode: StripeMode;
  key_enc: string;
  whsec_enc: string | null;
  created_at: string;
}

const RETRY_AFTER_FAILURE_MS = 60_000;
const NO_LIVE_ACCOUNT_MEMO_MS = 60_000;

export class CompanyStripe {
  /** One setup at a time for the whole company (the AI and an app asking at
   *  once share one account creation) */
  private queue: Promise<void> = Promise.resolve();
  /** Live payments on but the company not onboarded: not looked up again
   *  in D1 before this time (every production request asks) */
  private noLiveAccountUntil = 0;
  /** A holder whose setup failed is tried again only after a minute */
  private failedAt = new Map<string, number>();
  /** Modes whose Connect webhook endpoint was checked by this instance */
  private webhookReady = new Set<StripeMode>();

  /** onChange: a key or signing secret was added or removed (an app's
   *  sandbox id and the edge's record depend on it, see apps.ts). */
  constructor(private o: { sql: any; env: Env; companyId: () => Promise<string>; onChange?: () => void }) {}

  /** Payments can work here (OpenPolsia's test key and D1 are set). */
  available(): boolean {
    return !!(this.o.env && platformKey(this.o.env, "test") && this.o.env.DB);
  }

  private row(holder: string): LocalKeyRow | undefined {
    try {
      return [...this.o.sql.exec("SELECT * FROM stripe_local_key WHERE holder = ?", holder)][0] as LocalKeyRow | undefined;
    } catch {
      return undefined;
    }
  }

  /** Changes when a holder's key changes (part of an app's sandbox id, so
   *  a new or revoked key applies on the next request). Synchronous. */
  tag(holder: string): string {
    const r = this.row(holder);
    return r ? `${r.key_id}${r.whsec_enc ? "w" : ""}` : "";
  }

  /** Changes when any key changes (for maskers). */
  version(): string {
    try {
      return ([...this.o.sql.exec("SELECT holder, key_id FROM stripe_local_key ORDER BY holder")] as any[]).map((r) => `${r.holder}@${r.key_id}`).join(",");
    } catch {
      return "";
    }
  }

  private async values(r: LocalKeyRow): Promise<{ key: string | null; whsec: string | null }> {
    const companyId = await this.o.companyId();
    const secret = this.o.env.BETTER_AUTH_SECRET;
    return {
      key: await open(secret, companyId, `stripe:${r.holder}:key`, r.key_enc),
      whsec: r.whsec_enc ? await open(secret, companyId, `stripe:${r.holder}:whsec`, r.whsec_enc) : null
    };
  }

  /** Every key and signing secret of this company, to mask them wherever
   *  they could come back (app logs, errors, bash output). */
  async maskValues(): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    let rows: LocalKeyRow[] = [];
    try {
      rows = [...this.o.sql.exec("SELECT * FROM stripe_local_key")] as LocalKeyRow[];
    } catch {
      return out;
    }
    for (const r of rows) {
      const v = await this.values(r);
      const name = r.holder === AI_HOLDER ? "STRIPE_KEY" : r.holder === AI_LIVE_HOLDER ? "STRIPE_LIVE_KEY" : `STRIPE_KEY of ${r.holder.split(":").slice(1).join(" ")}`;
      if (v.key) out[name] = v.key;
      if (v.whsec) out[name.replace("STRIPE_KEY", "STRIPE_WEBHOOK_SECRET")] = v.whsec;
    }
    return out;
  }

  /** A key (and, with `whsec`, a signing secret) for this holder exists:
   *  made with the company's account in that mode (the test account is
   *  made here too; a live one only by the founder's onboarding). */
  async ensure(holder: string, mode: StripeMode, whsec: boolean): Promise<void> {
    const have = this.row(holder);
    if (have && (!whsec || have.whsec_enc)) return;
    if (mode === "live" && Date.now() < this.noLiveAccountUntil) return;
    const p = this.queue.then(() => this.make(holder, mode, whsec));
    this.queue = p.catch(() => {});
    return p;
  }

  private async make(holder: string, mode: StripeMode, whsec: boolean): Promise<void> {
    const have = this.row(holder);
    if (have && (!whsec || have.whsec_enc)) return;
    const companyId = await this.o.companyId();
    const secret = this.o.env.BETTER_AUTH_SECRET;
    if (have) {
      // The key stays; a signing secret is added (the app now takes webhooks)
      this.o.sql.exec(
        "UPDATE stripe_local_key SET whsec_enc = ? WHERE holder = ?",
        await seal(secret, companyId, `stripe:${holder}:whsec`, newWebhookSecret()),
        holder
      );
      this.o.onChange?.();
      return;
    }
    // Live: the company's own account, or the founder's for a company only
    // they are in (stripe-owner.ts; the proxy decides on each request)
    const account =
      mode === "test"
        ? await ensureTestAccount(this.o.env, companyId)
        : (await getAccount(this.o.env.DB, companyId, "live")) || (await sharedRoute(this.o.env, companyId, () => onlyItsOwner(this.o.env.DB, this.o.sql, companyId)));
    if (!account) {
      this.noLiveAccountUntil = Date.now() + NO_LIVE_ACCOUNT_MEMO_MS;
      return;
    }
    const key = newApiKey(mode);
    const id = crypto.randomUUID();
    const keyEnc = await seal(secret, companyId, `stripe:${holder}:key`, key);
    const whsecEnc = whsec ? await seal(secret, companyId, `stripe:${holder}:whsec`, newWebhookSecret()) : null;
    await registerKey(this.o.env.DB, { id, key, companyId, mode, holder });
    try {
      this.o.sql.exec(
        "INSERT INTO stripe_local_key (holder, key_id, mode, key_enc, whsec_enc, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        holder,
        id,
        mode,
        keyEnc,
        whsecEnc,
        new Date().toISOString()
      );
      this.o.onChange?.();
    } catch (e) {
      // Not kept here: the key must not work either
      await revokeKeys(this.o.env.DB, companyId, { id });
      throw e;
    }
  }

  /** An app environment that asks for payments has what it needs (its key,
   *  its signing secret, the platform's Connect webhook). Errors are
   *  returned, and the next try waits a minute. */
  async ensureApp(app: string, env: "preview" | "production", settings: StripeAppSettings): Promise<{ error?: string }> {
    if (!this.available()) return { error: "Payments aren't available on this server." };
    const holder = appHolder(app, env);
    const mode = modeOfEnv(env);
    const have = this.row(holder);
    if (have && (!settings.webhook || (have.whsec_enc && this.webhookReady.has(mode)))) return {};
    const failed = this.failedAt.get(holder);
    if (failed && Date.now() - failed < RETRY_AFTER_FAILURE_MS) return { error: "Setting up payments failed a moment ago; it is tried again in a minute." };
    try {
      await this.ensure(holder, mode, !!settings.webhook);
      // The platform's endpoint for that mode, once there is a key to send to
      if (settings.webhook && this.row(holder)) {
        await ensureConnectWebhook(this.o.env, mode);
        this.webhookReady.add(mode);
      }
      this.failedAt.delete(holder);
      return {};
    } catch (e) {
      this.failedAt.set(holder, Date.now());
      console.error("stripe: app setup failed", String((e as Error)?.message || e).slice(0, 200));
      return { error: `Setting up payments failed: ${String((e as Error)?.message || e).slice(0, 200)}` };
    }
  }

  /** The env an app environment gets for payments. live false: a live
   *  version a member put there (apps.ts trusted) gets LIVE_OFF_KEY and no
   *  signing secret, never the live key. */
  async appEnv(app: string, env: "preview" | "production", settings: StripeAppSettings, o: { live?: boolean } = {}): Promise<Record<string, string>> {
    const out: Record<string, string> = { STRIPE_API_HOST };
    if (env === "production" && o.live === false) return { ...out, STRIPE_KEY: LIVE_OFF_KEY };
    const r = this.row(appHolder(app, env));
    const v = r ? await this.values(r) : null;
    if (v?.key) out.STRIPE_KEY = v.key;
    else if (env === "production") out.STRIPE_KEY = LIVE_OFF_KEY;
    if (settings.webhook && v?.whsec) out.STRIPE_WEBHOOK_SECRET = v.whsec;
    return out;
  }

  /** Stripe-Signature for an event sent to this app environment, or null
   *  without a signing secret. */
  async signature(app: string, env: "preview" | "production", payload: string): Promise<string | null> {
    const r = this.row(appHolder(app, env));
    const v = r ? await this.values(r) : null;
    return v?.whsec ? stripeSignatureHeader(payload, v.whsec) : null;
  }

  /** The AI's test key, made on first use when `make` (its first request
   *  with $STRIPE_KEY), else only when it exists. */
  async aiKey(make: boolean): Promise<string | null> {
    if (make && this.available()) await this.ensure(AI_HOLDER, "test", false);
    const r = this.row(AI_HOLDER);
    return r ? (await this.values(r)).key : null;
  }

  /** A holder's key as it is now (an approved request is sent with the key
   *  of whoever asked), or null. */
  async keyOf(holder: string): Promise<string | null> {
    const r = this.row(holder);
    return r ? (await this.values(r)).key : null;
  }

  /** The AI's live key: made on first use once the founder has a live
   *  account; none otherwise. */
  async aiLiveKey(make: boolean): Promise<string | null> {
    if (make && this.available()) {
      this.noLiveAccountUntil = 0;
      await this.ensure(AI_LIVE_HOLDER, "live", false);
    }
    const r = this.row(AI_LIVE_HOLDER);
    return r ? (await this.values(r)).key : null;
  }

  /** Revoke keys and forget them (a deleted app: both environments). */
  async revoke(holders: string[]): Promise<void> {
    const companyId = await this.o.companyId();
    for (const holder of holders) {
      if (this.o.env?.DB) await revokeKeys(this.o.env.DB, companyId, { holder });
      try {
        this.o.sql.exec("DELETE FROM stripe_local_key WHERE holder = ?", holder);
      } catch {}
    }
    if (holders.length) this.o.onChange?.();
  }

  /** The company's account in these modes went to another company (the
   *  move tool's withPayments, stripe-move.ts): every key of those modes
   *  here goes (revoked, forgotten); the next use makes one on what the
   *  company has then. */
  async forgetModes(modes: StripeMode[]): Promise<string[]> {
    let rows: LocalKeyRow[] = [];
    try {
      rows = [...this.o.sql.exec("SELECT * FROM stripe_local_key")] as LocalKeyRow[];
    } catch {}
    const holders = rows.filter((r) => modes.includes(r.mode)).map((r) => r.holder);
    await this.revoke(holders);
    this.fresh();
    return holders;
  }

  /** An account came here (or went): asked again from the next request on,
   *  not after the memo of "no live account" or a failure. */
  fresh(): void {
    this.noLiveAccountUntil = 0;
    this.failedAt.clear();
  }

  /** A deleted app: its keys and the kinds of live requests allowed for it. */
  async revokeApp(app: string): Promise<void> {
    await this.revoke([appHolder(app, "preview"), appHolder(app, "production")]);
    if (this.o.env?.DB) await revokeAppRules(this.o.env.DB, await this.o.companyId(), { app }).catch(() => 0);
  }
}
