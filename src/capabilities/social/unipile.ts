// Unipile: a founder connects their OWN LinkedIn, Instagram, WhatsApp or
// Telegram account through Unipile (unipile.com), for DMs, comments and
// (LinkedIn) posts where our official connection is missing or still in
// review. Unipile signs in with the founder's own session, which the
// networks don't allow officially: they may limit or block the account. So
// it is opt-in per account, and the official connection stays preferred.
//
// - Connect: connectUnipile (unipile-app.ts, an MCP app): a panel in the
//   chat shows the risk warning (UNIPILE_WARNING) and the price; the
//   founder ticks it (who, when, which text and where are stored: ack_*),
//   then goes on to Unipile's Hosted Auth Wizard: their password and 2FA go
//   to Unipile, never through us, and there is no page of ours. The hosted
//   link names the account "fk-<account_key>" and sends Unipile's result to
//   our notify URL (signed with UNIPILE_WEBHOOK_SECRET); we then read the
//   account Unipile reports back (its type must be the network asked for),
//   claim it and charge its first month.
// - Accounts live in unipile_account (migration 0145), apart from the
//   official ones (social_account): listSocialAccounts shows them with
//   via "unipile", account "<network>:<key>". A LinkedIn one is a post
//   card channel (only when named: a bare "linkedin" stays the official
//   account); the inbox knows each as account_key "unipile:<key>".
// - Webhooks (unipile-connect.ts): Unipile sends Unipile-Auth:
//   UNIPILE_WEBHOOK_SECRET (set on the webhooks Jan creates). New messages
//   go to the social inbox (inbox.ts ingestSocialMessages); account status:
//   a stopped login is marked to connect again, a deleted one disconnected.
//   Comments on the account's own posts (LinkedIn, Instagram) have no
//   webhook: the inbox polls them (inbox-unipile.ts), at most every 2 hours.
// - Sending (inbox-unipile.ts providers, post cards): only answers to people
//   who wrote or commented first, and the founder's own posts, each after
//   the founder's approval; daily caps per account (caps.ts
//   UNIPILE_ACCOUNT_DAY), far below what the networks tolerate. No
//   connection invites, no bulk or cold outreach.
// - Money: Unipile charges us per connected account and month (its $55
//   monthly minimum covers 10 accounts: ours, not the founder's). The
//   company's wallet pays UNIPILE.accountMonthUsd + 10% per account a month,
//   prepaid from connecting (ledger kind "social"); the daily cron charges
//   the next month; short after UNIPILE.graceDays, it is disconnected.
//   Disconnecting deletes the account at Unipile: nothing more is charged.
// - Off ("Not available yet") until UNIPILE_DSN, UNIPILE_API_KEY and
//   UNIPILE_WEBHOOK_SECRET are set and migration 0145 is applied. Messenger
//   and X are listed but off: Unipile's v1 API no longer offers them.
// - What comes from Unipile (names, messages) is outside text; our errors
//   are our own words and an HTTP status, never Unipile's text. The API key
//   and the webhook secret are never logged or shown.
import { requireDpa } from "../../platform/subprocessors";
import type { Env } from "../../platform/types";
import { UNIPILE_ACCOUNT_DAY, reserveDailyCap, reserveDailyLimit } from "../../platform/caps";
import { CARD_GATE, LIFECYCLE } from "../../platform/pricing";
import { getPlan, passesGate } from "../../platform/plan";
import { b64url } from "../../platform/encode";
import { alertOwner } from "../../platform/owner-alert";
import { MICROS, chargeWallet, money } from "../payments/wallet";
import { rechargeNow } from "../payments/wallet-stripe";
// Functions only from social.ts (it imports this file: no constants at load)
import { connectLinkHash, postTooLong, type Posted } from "./social";

import { UNIPILE_LABEL, UNIPILE_MONTH_MICROS, UNIPILE_NETWORKS, UNIPILE_PRICE, type UnipileNetwork } from "./unipile-price";
import { forgetSocialAccountData } from "./social-retention";
import { companyDo } from "../../platform/company-region";
export { UNIPILE_LABEL, UNIPILE_MONTH_MICROS, UNIPILE_NETWORKS, type UnipileNetwork };
export const isUnipileNetwork = (v: unknown): v is UnipileNetwork => UNIPILE_NETWORKS.includes(v as UnipileNetwork);
/** Unipile's name for each (its account type and hosted sign-in provider) */
const PROVIDER: Record<UnipileNetwork, string> = { linkedin: "LINKEDIN", instagram: "INSTAGRAM", whatsapp: "WHATSAPP", telegram: "TELEGRAM", messenger: "MESSENGER", x: "TWITTER" };
/** What Unipile's v1 API offers now (developer.unipile.com, 14 Dec 2026:
 *  Messenger moved to its v2 API, X is "coming soon" there) */
export const UNIPILE_OFFERED: readonly UnipileNetwork[] = ["linkedin", "instagram", "whatsapp", "telegram"];
/** What an account does here, per network */
export const UNIPILE_DOES: Record<UnipileNetwork, string> = {
  linkedin: "DMs and comments on its own posts (the inbox); posts (a post card naming its account)",
  instagram: "DMs and comments on its own posts (the inbox)",
  whatsapp: "chats (the inbox)",
  telegram: "chats of the founder's own Telegram (the inbox)",
  messenger: "",
  x: ""
};

export const UNIPILE = {
  /** Unipile's price and our mark-up (unipile-price.ts) */
  ...UNIPILE_PRICE,
  /** Accounts through Unipile a company may have at once */
  maxPerCompany: 5,
  /** Unipile's hosted sign-in link works this long */
  hostedLinkMs: 60 * 60_000,
  /** A sign-in that never came back is given up after this */
  pendingMs: 24 * 3600_000,
  /** Comments on an account's own posts read at most this often, from its newest posts */
  pollEveryMs: 2 * 3600_000,
  postsPerPoll: 3,
  /** Unpaid this long (the wallet short): disconnected */
  graceDays: LIFECYCLE.graceDays,
  /** The longest DM or comment sent */
  maxText: 4000
} as const;
export const unipileMonthly = () => money(UNIPILE_MONTH_MICROS / MICROS);

/** The warning the founder accepts before connecting (its version is stored with the acceptance) */
export const UNIPILE_WARNING =
  "This connects through Unipile using your own login. LinkedIn/Meta don't allow this officially and may limit or block your account. Use it at your own risk; we recommend the official connection where it exists. All chats of this account (1:1 messages; not group chats) become visible to the company's team and its AI agents.";
export const UNIPILE_WARNING_VERSION = "2026-12-15";

/** How long connectUnipile's code works */
export const CODE_MS = 15 * 60_000;

/** The same day of the next month (the last day when shorter), UTC */
function addMonth(ms: number): number {
  const d = new Date(ms);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 2, 0)).getUTCDate();
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, Math.min(d.getUTCDate(), last), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds());
}

// ---------- Which networks are on ----------

/** Unipile's API from UNIPILE_DSN ("apiN.unipile.com:PORT", with or without https://), or null */
export function unipileBase(env: Partial<Env> | undefined): { api: string; apiUrl: string } | null {
  const raw = String(env?.UNIPILE_DSN || "")
    .trim()
    .replace(/^https:\/\//i, "")
    .replace(/\/+$/, "")
    .toLowerCase();
  if (!/^[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})*\.unipile\.com(:\d{2,5})?$/.test(raw)) return null;
  return { api: `https://${raw}/api/v1`, apiUrl: `https://${raw}` };
}
export const unipileConfigured = (env: Partial<Env> | undefined): boolean => !!(env?.BETTER_AUTH_SECRET && env.UNIPILE_API_KEY && env.UNIPILE_WEBHOOK_SECRET && unipileBase(env));
/** Whether founders can connect a new account through Unipile (types.ts
 *  UNIPILE_CONNECT). Off: no tool, no panel, no offer, no code, no sign-in
 *  link; what is connected keeps working. Before it goes on again: the texts
 *  of connectSocial, socialInbox, replySocial and changePost say every
 *  account goes through its network's official API, and Anthropic's directory
 *  refuses an app that acts through a personal session (18 Dec 2026). */
export const unipileConnectOn = (env: Partial<Env> | undefined): boolean => env?.UNIPILE_CONNECT === "on" && unipileConfigured(env);
export const UNIPILE_OFF = "Not available: accounts can't be connected with their own login. connectSocial connects the networks officially.";
/** A login that stopped, in words for the AI: it can only be made again while
 *  the switch is on (off: the account goes after the grace, uncharged) */
export const unipileAgain = (env: Partial<Env> | undefined, then = ""): string =>
  unipileConnectOn(env) ? `the founder connects it again (connectUnipile)${then}` : "it can't be connected again here; connectSocial shows the networks it connects officially";
export const unipileAvailable = (env: Partial<Env> | undefined, n: UnipileNetwork): boolean => unipileConfigured(env) && UNIPILE_OFFERED.includes(n);
export function unipileNotAvailable(env: Partial<Env> | undefined, n: UnipileNetwork): string {
  return unipileConfigured(env) ? `Not available yet: Unipile doesn't offer ${UNIPILE_LABEL[n]} now.` : `Not available yet: connecting ${UNIPILE_LABEL[n]} through Unipile isn't set up.`;
}

// ---------- Unipile's API ----------

const FETCH_MS = 15_000;
export interface UAnswer {
  status: number;
  json: any;
}

/** One call to Unipile's API (X-API-KEY). status 0: no answer. JSON bodies,
 *  or FormData (multipart: messages, posts, comments). */
export async function unipileApi(env: Partial<Env>, method: "GET" | "POST" | "DELETE", path: string, body?: FormData | Record<string, unknown>, query: Record<string, string> = {}): Promise<UAnswer> {
  const base = unipileBase(env);
  if (!base || !env.UNIPILE_API_KEY) return { status: 0, json: null };
  const url = new URL(base.api + path);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  const headers: Record<string, string> = { "X-API-KEY": env.UNIPILE_API_KEY, Accept: "application/json" };
  let payload: BodyInit | undefined;
  if (body instanceof FormData) payload = body;
  else if (body) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  try {
    const r = await fetch(url.toString(), { method, headers, body: payload, signal: AbortSignal.timeout(FETCH_MS) });
    const text = await r.text().catch(() => "");
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {}
    return { status: r.status, json };
  } catch {
    return { status: 0, json: null };
  }
}

const formOf = (o: Record<string, string | undefined | null>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null) f.append(k, v);
  return f;
};
/** Unipile's ids: letters, digits and a few marks (urns, @s.whatsapp.net) */
export const UNIPILE_ID = /^[A-Za-z0-9_.:@=+-]{1,200}$/;
const idOf = (v: unknown): string | null => (typeof v === "string" && UNIPILE_ID.test(v) ? v : typeof v === "number" && Number.isSafeInteger(v) ? String(v) : null);

// ---------- The accounts ----------

export interface UnipileRow {
  account_key: string;
  company_id: string;
  network: UnipileNetwork;
  unipile_id: string | null;
  status: "pending" | "activating" | "connected" | "reconnect" | "unpaid" | "disconnected" | "failed";
  handle: string | null;
  provider_user_id: string | null;
  grant_id: string;
  ack_user_id: string;
  ack_at: string;
  ack_version: string;
  /** Where the founder accepted: the panel's tick, or their yes in the chat */
  ack_via: string | null;
  /** Who first connected it (a member leaving takes theirs along) */
  connector_user_id: string | null;
  created_at: string;
  connected_at: string | null;
  updated_at: string;
  paid_until: string | null;
  unpaid_since: string | null;
  /** Since when it waits to be connected again */
  reconnect_since: string | null;
  polled_at: string | null;
  disconnected_at: string | null;
  last_error: string | null;
}
/** Connected, or kept while it waits for the founder (reconnect, unpaid) */
export const UNIPILE_LIVE = `('connected', 'reconnect', 'unpaid')`;
export const UNIPILE_KEY = /^[a-f0-9]{10}$/;
/** Unipile's name for one of ours */
export const unipileName = (key: string) => `fk-${key}`;
export const keyOfName = (name: unknown): string | null => (typeof name === "string" && /^fk-[a-f0-9]{10}$/.test(name) ? name.slice(3) : null);
/** Its post card channel / account id in listSocialAccounts */
export const unipileChannel = (row: Pick<UnipileRow, "network" | "account_key">) => `${row.network}:${row.account_key}`;
/** Its account_key in the social inbox */
export const unipileInboxKey = (row: Pick<UnipileRow, "account_key">) => `unipile:${row.account_key}`;
const iso = (ms: number) => new Date(ms).toISOString();

/** The company's live accounts through Unipile ([] before migration 0145). */
export async function unipileAccounts(db: D1Database, companyId: string): Promise<UnipileRow[]> {
  try {
    const { results } = await db.prepare(`SELECT * FROM unipile_account WHERE company_id = ? AND status IN ${UNIPILE_LIVE} ORDER BY network, created_at`).bind(companyId).all<UnipileRow>();
    return results || [];
  } catch {
    return [];
  }
}

/** One live account of the company by its key, or null. */
export async function unipileAccount(db: D1Database, companyId: string, key: string): Promise<UnipileRow | null> {
  if (!UNIPILE_KEY.test(key)) return null;
  return db
    .prepare(`SELECT * FROM unipile_account WHERE company_id = ? AND account_key = ? AND status IN ${UNIPILE_LIVE}`)
    .bind(companyId, key)
    .first<UnipileRow>()
    .catch(() => null);
}

/** The account a channel names: "<network>:<key>" of that network, or
 *  "unipile:<key>"; null: none (or not one through Unipile). */
export async function unipileByChannel(db: D1Database, companyId: string, channel: string): Promise<UnipileRow | null> {
  const m = /^([a-z_]{1,20}):([a-f0-9]{10})$/.exec(String(channel || "").trim().toLowerCase());
  if (!m) return null;
  const row = await unipileAccount(db, companyId, m[2]);
  return row && (m[1] === "unipile" || m[1] === row.network) ? row : null;
}

/** A fresh account key: never one an official account (social_account) has */
async function newKey(db: D1Database): Promise<string> {
  for (let i = 0; i < 5; i++) {
    const key = [...crypto.getRandomValues(new Uint8Array(5))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const taken = await db.prepare(`SELECT 1 AS x FROM social_account WHERE account_key = ? UNION ALL SELECT 1 FROM unipile_account WHERE account_key = ?`).bind(key, key).first();
    if (!taken) return key;
  }
  throw new Error("no free account key");
}

/** A note in the company's chat (as the other connects do); never fails the caller */
async function companyNote(env: Env, companyId: string, what: string): Promise<void> {
  try {
    const stub = companyDo(env, companyId) as unknown as { mcpAccountNote(what: string): Promise<void> };
    await stub.mcpAccountNote(what);
  } catch (e) {
    console.error("unipile note failed", String((e as Error)?.name || "error").slice(0, 60));
  }
}

// ---------- Connecting ----------

/** connectUnipile's first call: a one-time code (social_connect_link,
 *  network "unipile:<network>", only its hash stored, for this connection
 *  and company, CODE_MS) that the panel's tick (or, without a panel, the
 *  founder's own yes in the chat) hands back. Or why not. */
export async function unipileOfferCode(
  env: Env,
  o: { grantId: string; companyId: string; network: UnipileNetwork }
): Promise<{ code: string; expiresAt: string; reconnects: boolean } | { error: string }> {
  if (env.UNIPILE_CONNECT !== "on") return { error: UNIPILE_OFF };
  if (!unipileAvailable(env, o.network)) return { error: unipileNotAvailable(env, o.network) };
  const db = env.DB;
  const company = await db.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(o.companyId).first<{ user_id: string }>();
  if (!company) return { error: "No such company." };
  if (!passesGate(await getPlan(env, company.user_id))) return { error: `An account through Unipile costs ${unipileMonthly()} a month from the usage wallet: that needs ${CARD_GATE}.` };
  const room = await roomFor(db, o.companyId, o.network);
  if ("error" in room) return room;
  const code = "opsc_" + b64url(crypto.getRandomValues(new Uint8Array(32)));
  const expires = Date.now() + CODE_MS;
  await db
    .prepare(`INSERT INTO social_connect_link (token_hash, grant_id, company_id, network, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .bind(await connectLinkHash(code), o.grantId, o.companyId, `unipile:${o.network}`, iso(Date.now()), expires)
    .run();
  return { code, expiresAt: iso(expires), reconnects: room.reconnects };
}

/** Whether the company may connect another account on this network now (a
 *  network waiting to be connected again reconnects that one instead), or
 *  why not; also before the migration. Sign-ins started in the last hour count. */
async function roomFor(db: D1Database, companyId: string, network: UnipileNetwork): Promise<{ reconnects: boolean } | { error: string }> {
  let rows: Pick<UnipileRow, "network" | "status">[];
  try {
    rows =
      (
        await db
          .prepare(`SELECT network, status FROM unipile_account WHERE company_id = ? AND (status IN ${UNIPILE_LIVE} OR (status IN ('pending', 'activating') AND created_at > ?))`)
          .bind(companyId, iso(Date.now() - UNIPILE.hostedLinkMs))
          .all<Pick<UnipileRow, "network" | "status">>()
      ).results || [];
  } catch {
    return { error: unipileNotAvailable(undefined, network) };
  }
  const reconnects = rows.some((r) => r.network === network && r.status === "reconnect");
  if (!reconnects && rows.length >= UNIPILE.maxPerCompany) return { error: `The company has ${UNIPILE.maxPerCompany} accounts through Unipile, the most: disconnect one first (connectSocial disconnect).` };
  return { reconnects };
}

/** The tick (connectUnipile's second call): the code checked and spent
 *  (this connection, this company, this network, in time, once), the
 *  founder's acceptance stored, then Unipile's hosted sign-in link. */
export async function acceptUnipile(
  env: Env,
  o: { code: string; grantId: string; companyId: string; network: UnipileNetwork; userId: string; origin: string; via: "panel" | "chat" }
): Promise<{ url: string; key: string } | { error: string }> {
  if (env.UNIPILE_CONNECT !== "on") return { error: UNIPILE_OFF };
  if (!unipileAvailable(env, o.network)) return { error: unipileNotAvailable(env, o.network) };
  // A company that holds customer data: only processors with a DPA (subprocessors.ts)
  const noDpa = await requireDpa(env.DB, o.companyId, "unipile");
  if (noDpa) return { error: noDpa };
  const again = "Call connectUnipile again without code for a new one.";
  if (!/^opsc_[A-Za-z0-9_-]{43}$/.test(o.code)) return { error: `That isn't this connection's code. ${again}` };
  const now = Date.now();
  // Spent here, once: only for the connection, company and network it was made for
  const taken = await env.DB.prepare(
    `UPDATE social_connect_link SET used_at = ? WHERE token_hash = ? AND grant_id = ? AND company_id = ? AND network = ? AND used_at IS NULL AND expires_at > ? RETURNING token_hash`
  )
    .bind(now, await connectLinkHash(o.code), o.grantId, o.companyId, `unipile:${o.network}`, now)
    .first<{ token_hash: string }>();
  if (!taken) return { error: `That code is used, expired, or for another connection, company or network. ${again}` };
  const started = await startHostedAuth(env, o).catch((e) => {
    console.error("unipile start failed", String((e as Error)?.name || "error").slice(0, 60));
    return { error: "Something went wrong on our side. Try again in a minute." };
  });
  // Unipile refused: the code works again
  if ("error" in started) await env.DB.prepare(`UPDATE social_connect_link SET used_at = NULL WHERE token_hash = ? AND used_at = ?`).bind(taken.token_hash, now).run().catch(() => {});
  return started;
}

/** The notify URL's signature for one account key (HMAC with UNIPILE_WEBHOOK_SECRET) */
export async function notifySignature(env: Pick<Env, "UNIPILE_WEBHOOK_SECRET">, key: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(String(env.UNIPILE_WEBHOOK_SECRET || "")), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(`unipile-notify:${key}`))));
}
export const UNIPILE_HOOK_PATH = "/webhooks/unipile";
export const UNIPILE_NOTIFY_PATH = "/webhooks/unipile/notify/";

/** After the founder accepted: the account (pending, with their acceptance:
 *  who, when, which text, where; the person who first connected it), and
 *  Unipile's hosted sign-in link for it. A network whose account here waits
 *  to be connected again: that account is reconnected (Unipile's
 *  "reconnect" link) instead of a new one. No redirect back: Unipile's own
 *  page says when it is done, and the founder goes back to the chat. */
async function startHostedAuth(
  env: Env,
  o: { companyId: string; grantId: string; network: UnipileNetwork; userId: string; origin: string; via: "panel" | "chat" }
): Promise<{ url: string; key: string } | { error: string }> {
  const base = unipileBase(env);
  if (!base) return { error: unipileNotAvailable(env, o.network) };
  const db = env.DB;
  const now = Date.now();
  // The limit again, now (another sign-in may have started since the code)
  const room = await roomFor(db, o.companyId, o.network);
  if ("error" in room) return room;
  const again = await db
    .prepare(`SELECT * FROM unipile_account WHERE company_id = ? AND network = ? AND status = 'reconnect' ORDER BY created_at LIMIT 1`)
    .bind(o.companyId, o.network)
    .first<UnipileRow>();
  let key: string;
  if (again?.unipile_id) {
    key = again.account_key;
    await db
      .prepare(`UPDATE unipile_account SET ack_user_id = ?, ack_at = ?, ack_version = ?, ack_via = ?, grant_id = ?, updated_at = ? WHERE account_key = ?`)
      .bind(o.userId, iso(now), UNIPILE_WARNING_VERSION, o.via, o.grantId, iso(now), key)
      .run();
  } else {
    key = await newKey(db);
    await db
      .prepare(
        `INSERT INTO unipile_account (account_key, company_id, network, status, grant_id, ack_user_id, ack_at, ack_version, ack_via, connector_user_id, created_at, updated_at) VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(key, o.companyId, o.network, o.grantId, o.userId, iso(now), UNIPILE_WARNING_VERSION, o.via, o.userId, iso(now), iso(now))
      .run();
  }
  const r = await unipileApi(env, "POST", "/hosted/accounts/link", {
    type: again?.unipile_id ? "reconnect" : "create",
    ...(again?.unipile_id ? { reconnect_account: again.unipile_id } : {}),
    providers: [PROVIDER[o.network]],
    api_url: base.apiUrl,
    expiresOn: iso(now + UNIPILE.hostedLinkMs),
    name: unipileName(key),
    notify_url: `${o.origin}${UNIPILE_NOTIFY_PATH}${key}/${await notifySignature(env, key)}`
  });
  const url = typeof r.json?.url === "string" ? r.json.url : "";
  let ok = false;
  try {
    const u = new URL(url);
    ok = u.protocol === "https:" && (u.hostname === "unipile.com" || u.hostname.endsWith(".unipile.com"));
  } catch {}
  if ((r.status !== 200 && r.status !== 201) || !ok) {
    console.log("unipile hosted link failed", r.status);
    if (!again) await db.prepare(`DELETE FROM unipile_account WHERE account_key = ? AND status = 'pending'`).bind(key).run();
    return { error: r.status ? `Unipile refused the sign-in link (HTTP ${r.status}). Try again in a minute.` : "Unipile didn't answer. Try again in a minute." };
  }
  return { url, key };
}

/** What Unipile says of an account: its type, the network's id and handle
 *  for it; null: unknown there (or no answer). Its name isn't used: Unipile
 *  may show the person's own name there instead of ours. */
async function unipileAccountInfo(env: Env, unipileId: string): Promise<{ type: string; name: unknown; providerUserId: string | null; handle: string | null } | null> {
  if (!UNIPILE_ID.test(unipileId)) return null;
  const r = await unipileApi(env, "GET", `/accounts/${encodeURIComponent(unipileId)}`);
  if (r.status !== 200 || !r.json || typeof r.json !== "object") return null;
  const im = r.json.connection_params?.im || {};
  const handleRaw = im.publicIdentifier || im.username || im.phone_number || null;
  const handle = typeof handleRaw === "string" && /^[A-Za-z0-9_.@+-]{1,100}$/.test(handleRaw) ? handleRaw : null;
  return { type: String(r.json.type || ""), name: r.json.name, providerUserId: idOf(im.id ?? im.user_id), handle };
}

/** Unipile's sign-in ended: its signed notify URL (key and account id), or
 *  the cleanup finding our name on an account. The account is the one that
 *  notify names, of the network asked for (read back from Unipile: a read
 *  that fails deletes it there rather than leave it unpaid). A new account:
 *  claimed first (activating, with its id), then its first month charged,
 *  then connected; a short wallet deletes it at Unipile. A reconnect: just
 *  connected again. */
export async function activateUnipile(env: Env, key: string, unipileId: string, now = Date.now()): Promise<{ row: UnipileRow } | { error: string }> {
  const db = env.DB;
  if (!UNIPILE_ID.test(unipileId)) return { error: "bad id" };
  const row = await db.prepare(`SELECT * FROM unipile_account WHERE account_key = ?`).bind(key).first<UnipileRow>();
  if (!row) return { error: "unknown account" };
  if (row.status === "connected" && row.unipile_id === unipileId) return { row };
  if (row.status === "reconnect" || row.status === "unpaid" || row.status === "connected") {
    if (row.unipile_id !== unipileId) return { error: "another account" };
    const back = await db
      .prepare(`UPDATE unipile_account SET status = CASE status WHEN 'reconnect' THEN 'connected' ELSE status END, reconnect_since = NULL, last_error = NULL, updated_at = ? WHERE account_key = ? RETURNING *`)
      .bind(iso(now), key)
      .first<UnipileRow>();
    if (back && row.status === "reconnect") await companyNote(env, row.company_id, `connected the ${UNIPILE_LABEL[row.network]} account through Unipile again (${unipileChannel(row)})`);
    return back ? { row: back } : { error: "gone" };
  }
  if (row.status !== "pending") return { error: "not waiting" };
  // Another row of ours has this account: never touched from here
  if (await db.prepare(`SELECT 1 AS x FROM unipile_account WHERE unipile_id = ? AND account_key != ?`).bind(unipileId, key).first()) return { error: "taken" };
  const info = await unipileAccountInfo(env, unipileId);
  // Named by us for another sign-in: that one's, never this one's (and not deleted from here)
  const named = info ? keyOfName(info.name) : null;
  if (named && named !== key) return { error: "another sign-in" };
  if (!info || info.type !== PROVIDER[row.network]) {
    // Unipile made it for our signed sign-in, but it can't be checked (or is
    // another network): never kept unpaid at Unipile
    await deleteAtUnipile(env, unipileId);
    await db.prepare(`UPDATE unipile_account SET status = 'failed', last_error = ?, updated_at = ? WHERE account_key = ? AND status = 'pending'`).bind(info ? "network" : "unchecked", iso(now), key).run();
    return { error: info ? "another network" : "not at Unipile" };
  }
  // The limit at the moment it connects
  const live = await db.prepare(`SELECT COUNT(*) AS n FROM unipile_account WHERE company_id = ? AND status IN ${UNIPILE_LIVE}`).bind(row.company_id).first<{ n: number }>();
  if (Number(live?.n) >= UNIPILE.maxPerCompany) {
    await deleteAtUnipile(env, unipileId);
    await db.prepare(`UPDATE unipile_account SET status = 'failed', last_error = 'limit', updated_at = ? WHERE account_key = ? AND status = 'pending'`).bind(iso(now), key).run();
    return { error: "limit" };
  }
  // Claimed before any money moves: only one notify (or the cleanup) goes on
  let claimed: UnipileRow | null = null;
  try {
    claimed = await db
      .prepare(`UPDATE unipile_account SET status = 'activating', unipile_id = ?, updated_at = ? WHERE account_key = ? AND status = 'pending' RETURNING *`)
      .bind(unipileId, iso(now), key)
      .first<UnipileRow>();
  } catch {
    // Its id on another row of ours (UNIQUE): that row has it
    return { error: "taken" };
  }
  if (!claimed) return { error: "not waiting" };
  const charged = await chargeMonth(env, claimed, now, now);
  if (charged === "short" || charged === "gone") {
    await deleteAtUnipile(env, unipileId);
    await db.prepare(`UPDATE unipile_account SET status = 'failed', last_error = ?, updated_at = ? WHERE account_key = ? AND status = 'activating'`).bind(charged === "gone" ? "company" : "wallet", iso(now), key).run();
    if (charged === "short") await companyNote(env, row.company_id, `${UNIPILE_LABEL[row.network]} through Unipile was not connected: the usage wallet couldn't pay its first month (${unipileMonthly()}). Add credit (walletSettings topUp), then connect again.`);
    return { error: charged === "short" ? "wallet" : "company" };
  }
  const done = await db
    .prepare(
      `UPDATE unipile_account SET status = 'connected', handle = ?, provider_user_id = ?, connected_at = ?, paid_until = ?, last_error = NULL, updated_at = ?
        WHERE account_key = ? AND status = 'activating' RETURNING *`
    )
    .bind(info.handle, info.providerUserId, iso(now), iso(addMonth(now)), iso(now), key)
    .first<UnipileRow>();
  if (!done) {
    // Disconnected meanwhile: the month given back, nothing kept at Unipile
    if (charged === "charged") await creditMonth(env, claimed, now, now);
    await deleteAtUnipile(env, unipileId);
    return { error: "gone" };
  }
  await companyNote(env, row.company_id, `connected the company's ${UNIPILE_LABEL[row.network]} account through Unipile (${unipileChannel(row)}; unofficial, the founder accepted the risk; ${unipileMonthly()} a month)`);
  return { row: done };
}

// ---------- Money ----------

const monthRef = (row: Pick<UnipileRow, "account_key">, from: number) => `unipile:${row.account_key}:${iso(from).slice(0, 10)}`;

/** One month of an account from `from` (prepaid, once per month: the
 *  ledger's ref), paid by the company's owner. A short wallet is topped up
 *  once from the saved card (auto-recharge), then charged again. */
async function chargeMonth(env: Env, row: UnipileRow, from: number, now: number): Promise<"charged" | "dup" | "short" | "gone"> {
  const owner = await env.DB.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(row.company_id).first<{ user_id: string }>();
  if (!owner) return "gone";
  const day = iso(from).slice(0, 10);
  const charge = () =>
    chargeWallet(env.DB, {
      userId: owner.user_id,
      companyId: row.company_id,
      kind: "social",
      micros: UNIPILE_MONTH_MICROS,
      ref: monthRef(row, from),
      note: `${UNIPILE_LABEL[row.network]} account through Unipile, month from ${day}`,
      prepaid: true,
      now
    });
  let r = await charge();
  if (r === "short") {
    const rc = await rechargeNow(env, owner.user_id, now, { needCents: Math.ceil(UNIPILE_MONTH_MICROS / 10_000) }).catch(() => "failed" as const);
    if (rc === "charged") r = await charge();
  }
  return r;
}

/** That month given back (once: its own ref), to whoever paid it */
async function creditMonth(env: Env, row: UnipileRow, from: number, now: number): Promise<void> {
  const paid = await env.DB.prepare(`SELECT user_id FROM wallet_ledger WHERE ref = ?`).bind(monthRef(row, from)).first<{ user_id: string }>();
  if (!paid) return;
  await chargeWallet(env.DB, { userId: paid.user_id, companyId: row.company_id, kind: "social", micros: -UNIPILE_MONTH_MICROS, ref: `${monthRef(row, from)}:back`, note: `${UNIPILE_LABEL[row.network]} account through Unipile not connected: given back`, prepaid: false, now });
}

/** Every month charged for an account that never connected, given back
 *  (each once: its own ref) */
async function creditAll(env: Env, row: UnipileRow, now: number): Promise<void> {
  const { results } = await env.DB.prepare(`SELECT ref FROM wallet_ledger WHERE ref LIKE ? AND kind = 'social' AND amount_micros < 0`)
    .bind(`unipile:${row.account_key}:%`)
    .all<{ ref: string }>();
  for (const r of results || []) {
    const day = /:(\d{4}-\d{2}-\d{2})$/.exec(r.ref)?.[1];
    if (day) await creditMonth(env, row, Date.parse(day + "T00:00:00Z"), now);
  }
}

/** Delete an account at Unipile (it stops counting there); true: gone. */
async function deleteAtUnipile(env: Env, unipileId: string): Promise<boolean> {
  if (!UNIPILE_ID.test(unipileId)) return true;
  const r = await unipileApi(env, "DELETE", `/accounts/${encodeURIComponent(unipileId)}`);
  return r.status === 200 || r.status === 404;
}

/** Disconnect one account: disconnected here (nothing more is charged),
 *  deleted at Unipile (retried by the cron when Unipile doesn't answer, or
 *  isn't set up). stoppedBy: only while its login is still stopped since
 *  then (it may work again by now). false: it was gone already, or works. */
export async function disconnectUnipile(env: Env, row: Pick<UnipileRow, "account_key">, now = Date.now(), stoppedBy: string | null = null): Promise<boolean> {
  const gone = await env.DB.prepare(
    `UPDATE unipile_account SET status = 'disconnected', disconnected_at = ?, updated_at = ?, last_error = NULL WHERE account_key = ? AND status IN ('pending', 'connected', 'reconnect', 'unpaid') AND (? IS NULL OR reconnect_since <= ?) RETURNING *`
  )
    .bind(iso(now), iso(now), row.account_key, stoppedBy, stoppedBy)
    .first<UnipileRow>()
    .catch(() => null);
  if (!gone) return false;
  // Its messages leave the inbox, as an official account's do: within 24
  // hours, the cron finishing it when the company's DO doesn't answer (social-retention.ts)
  await forgetSocialAccountData(env, gone.company_id, { accountKey: gone.account_key, network: `unipile_${gone.network}` });
  if (gone.unipile_id && !(await deleteAtUnipile(env, gone.unipile_id))) {
    await env.DB.prepare(`UPDATE unipile_account SET last_error = 'delete' WHERE account_key = ?`).bind(gone.account_key).run();
  }
  return true;
}

/** A company deleted, or a person leaving it: those accounts disconnected
 *  (userId: only the ones that person first connected). */
export async function disconnectCompanyUnipile(env: Env, companyId: string, userId?: string): Promise<number> {
  let n = 0;
  for (const row of await unipileAccounts(env.DB, companyId)) {
    if (userId && row.connector_user_id !== userId) continue;
    if (await disconnectUnipile(env, row)) n++;
  }
  return n;
}

const DAY_MS = 86400_000;

/**
 * Daily (worker.ts). Without Unipile set up, the money still runs and the
 * admins are alerted (accounts may still count at Unipile). Then:
 * months that are up charged (short: the account stops sending; still short
 * after the grace: disconnected); accounts waiting to be connected again
 * for the grace: disconnected (Unipile still bills them); sign-ins that
 * never came back given up; deletes Unipile didn't take retried; Unipile's
 * own list read against ours (reconcileUnipile).
 */
export async function unipileTick(env: Env, now = Date.now()): Promise<{ charged: number; unpaid: number; disconnected: number; deleted: number }> {
  const out = { charged: 0, unpaid: 0, disconnected: 0, deleted: 0 };
  const db = env.DB;
  let due: UnipileRow[];
  try {
    due = (await db.prepare(`SELECT * FROM unipile_account WHERE status IN ${UNIPILE_LIVE} AND paid_until <= ? ORDER BY paid_until LIMIT 200`).bind(iso(now)).all<UnipileRow>()).results || [];
  } catch {
    return out;
  }
  if (!unipileConfigured(env)) {
    const held = await db.prepare(`SELECT COUNT(*) AS n FROM unipile_account WHERE unipile_id IS NOT NULL AND (status IN ${UNIPILE_LIVE} OR last_error = 'delete')`).first<{ n: number }>();
    if (Number(held?.n)) {
      console.error("unipile: accounts held but Unipile isn't set up", Number(held?.n));
      await alertOwner(env, "unipile-unset", "Unipile isn't set up, but accounts are connected", `<p>${Number(held?.n)} accounts through Unipile are connected or wait to be deleted there, and UNIPILE_DSN, UNIPILE_API_KEY or UNIPILE_WEBHOOK_SECRET is missing: nothing reaches Unipile (sends, deletes). Set them again, or delete the accounts in Unipile's dashboard.</p>`, DAY_MS).catch(() => false);
    }
  }
  for (const row of due) {
    // Its login stopped and the founder can't make it again (the switch is
    // off): no month charged. Unipile says it works again: the next run
    // charges it; still stopped after the grace: disconnected, below
    if (row.reconnect_since && env.UNIPILE_CONNECT !== "on") continue;
    const from = Date.parse(String(row.paid_until));
    const r = await chargeMonth(env, row, from, now);
    if (r === "gone") {
      if (await disconnectUnipile(env, row, now)) out.disconnected++;
    } else if (r === "short") {
      if (row.status !== "unpaid") {
        await db.prepare(`UPDATE unipile_account SET status = 'unpaid', unpaid_since = ?, updated_at = ? WHERE account_key = ? AND status IN ('connected', 'reconnect')`).bind(iso(now), iso(now), row.account_key).run();
        await companyNote(env, row.company_id, `the ${UNIPILE_LABEL[row.network]} account through Unipile (${unipileChannel(row)}) stopped sending: the usage wallet couldn't pay its next month (${unipileMonthly()}). Add credit (walletSettings topUp) within ${UNIPILE.graceDays} days, or it is disconnected.`);
        out.unpaid++;
      } else if (Date.parse(String(row.unpaid_since)) + UNIPILE.graceDays * DAY_MS <= now) {
        if (await disconnectUnipile(env, row, now)) {
          await companyNote(env, row.company_id, `disconnected the ${UNIPILE_LABEL[row.network]} account through Unipile (${unipileChannel(row)}): its month stayed unpaid for ${UNIPILE.graceDays} days`);
          out.disconnected++;
        }
      }
    } else {
      // Charged now (or before: the same month's ref): the month moves on
      await db
        .prepare(`UPDATE unipile_account SET paid_until = ?, status = CASE WHEN status <> 'unpaid' THEN status WHEN reconnect_since IS NULL THEN 'connected' ELSE 'reconnect' END, unpaid_since = NULL, updated_at = ? WHERE account_key = ? AND paid_until = ?`)
        .bind(iso(addMonth(from)), iso(now), row.account_key, row.paid_until)
        .run();
      out.charged++;
    }
  }
  // Waiting to be connected again for the grace: disconnected (nothing more charged)
  const stoppedBy = iso(now - UNIPILE.graceDays * DAY_MS);
  const { results: stuck } = await db
    .prepare(`SELECT * FROM unipile_account WHERE status IN ('reconnect', 'unpaid') AND reconnect_since <= ? LIMIT 200`)
    .bind(stoppedBy)
    .all<UnipileRow>();
  for (const row of stuck || []) {
    if (await disconnectUnipile(env, row, now, stoppedBy)) {
      await companyNote(env, row.company_id, `disconnected the ${UNIPILE_LABEL[row.network]} account through Unipile (${unipileChannel(row)}): its login stayed stopped for ${UNIPILE.graceDays} days`);
      out.disconnected++;
    }
  }
  // Sign-ins that never came back; and ones that stopped half-way
  // (activating: the month may be charged, the account made at Unipile):
  // the month given back, the account deleted there (by the cleanup below)
  await db.prepare(`UPDATE unipile_account SET status = 'failed', last_error = 'no sign-in', updated_at = ? WHERE status = 'pending' AND updated_at < ?`).bind(iso(now), iso(now - UNIPILE.pendingMs)).run();
  const { results: halfway } = await db
    .prepare(`UPDATE unipile_account SET status = 'failed', last_error = 'stuck', updated_at = ? WHERE status = 'activating' AND updated_at < ? RETURNING *`)
    .bind(iso(now), iso(now - UNIPILE.pendingMs))
    .all<UnipileRow>();
  for (const row of halfway || []) await creditAll(env, row, now);
  if (!unipileConfigured(env)) return out;
  // Deletes Unipile didn't take
  const { results: undeleted } = await db.prepare(`SELECT * FROM unipile_account WHERE status IN ('disconnected', 'failed') AND last_error = 'delete' LIMIT 50`).all<UnipileRow>();
  for (const row of undeleted || []) {
    if (row.unipile_id && (await deleteAtUnipile(env, row.unipile_id))) {
      await db.prepare(`UPDATE unipile_account SET last_error = NULL WHERE account_key = ?`).bind(row.account_key).run();
      out.deleted++;
    }
  }
  out.deleted += await reconcileUnipile(env, now);
  return out;
}

/**
 * Unipile's accounts against ours. Ours are known by our own rows (their
 * unipile_id), and by our name (fk-<key>) when a sign-in's notify never
 * came (then its id isn't stored yet). An account a row of ours has, no
 * longer connected here: deleted there. One named by us with no row that
 * has it: a sign-in still waiting is connected (it is checked like a
 * notify), else deleted an hour after it was made. Accounts neither in our
 * rows nor named by us (another product's) are never touched.
 */
async function reconcileUnipile(env: Env, now: number): Promise<number> {
  let cursor: string | null = null;
  let deleted = 0;
  let strangers = 0;
  for (let page = 0; page < 20; page++) {
    const r = await unipileApi(env, "GET", "/accounts", undefined, { limit: "100", ...(cursor ? { cursor } : {}) });
    if (r.status !== 200 || !Array.isArray(r.json?.items)) break;
    for (const a of r.json.items) {
      const id = idOf(a?.id);
      if (!id) continue;
      const mine = await env.DB.prepare(`SELECT * FROM unipile_account WHERE unipile_id = ?`).bind(id).first<UnipileRow>();
      if (mine) {
        if ((mine.status === "disconnected" || mine.status === "failed") && (await deleteAtUnipile(env, id))) deleted++;
        continue;
      }
      const key = keyOfName(a?.name);
      if (!key) {
        strangers++;
        continue;
      }
      const row = await env.DB.prepare(`SELECT * FROM unipile_account WHERE account_key = ?`).bind(key).first<UnipileRow>();
      if (row?.status === "pending") {
        await activateUnipile(env, key, id, now);
        continue;
      }
      const made = Date.parse(String(a?.created_at || ""));
      if (Number.isFinite(made) && made > now - 3600_000) continue;
      if (await deleteAtUnipile(env, id)) deleted++;
    }
    cursor = typeof r.json.cursor === "string" && r.json.cursor ? r.json.cursor : null;
    if (!cursor) break;
  }
  // The workspace is ours only: an account none of our rows knows (made in
  // Unipile's dashboard, another product's) costs money and is left alone
  if (strangers) {
    console.error("unipile: accounts in the workspace no row knows", strangers);
    await alertOwner(env, "unipile-strangers", "Accounts in Unipile that Firmkit doesn't know", `<p>${strangers} account${strangers === 1 ? "" : "s"} in the Unipile workspace belong to no company here (not made by a sign-in of ours). Unipile bills each one. Delete them in Unipile's dashboard, or keep this workspace for Firmkit only.</p>`, 86400_000).catch(() => false);
  }
  return deleted;
}

// ---------- Sending ----------

export type Sent = { ref: string; url?: string } | { error: string };

/** The account if it may send now, or why not. */
export async function usableUnipile(env: Env, companyId: string, key: string): Promise<UnipileRow | { error: string }> {
  if (!unipileConfigured(env)) return { error: "Not available yet: connecting through Unipile isn't set up." };
  const noDpa = await requireDpa(env.DB, companyId, "unipile");
  if (noDpa) return { error: noDpa };
  const row = await unipileAccount(env.DB, companyId, key);
  if (!row || !row.unipile_id) return { error: "No such account through Unipile here (socialMedia accounts)." };
  const label = UNIPILE_LABEL[row.network];
  if (row.status === "reconnect") return { error: `The ${label} login through Unipile stopped: ${unipileAgain(env, ", then approves again")}.` };
  if (row.status === "unpaid") return { error: `This month of the ${label} account through Unipile isn't paid (the usage wallet was short): add credit (walletSettings topUp); it is charged again within a day.` };
  return row;
}

/** Take one of today's places for this kind of send, or why not. */
async function reserveSend(env: Env, row: UnipileRow, kind: "dm" | "reply" | "post"): Promise<string | null> {
  const limit = UNIPILE_ACCOUNT_DAY[kind];
  const what = kind === "dm" ? "messages" : kind === "reply" ? "comments" : "posts";
  if (!(await reserveDailyLimit(env.DB, `unipile_${kind}:${row.account_key}`, limit))) {
    return `${limit} ${what} from this ${UNIPILE_LABEL[row.network]} account through Unipile today, the most a day (UTC): it keeps the account from standing out. Try again tomorrow.`;
  }
  if (!(await reserveDailyCap(env.DB, "unipile_send"))) return "Sending through Unipile is paused for today on our side. Try again tomorrow.";
  return null;
}

/** Unipile refused: our words, never its text. A stopped login: marked to connect again. */
async function refused(env: Env, row: UnipileRow, r: UAnswer, what: string): Promise<{ error: string }> {
  const label = UNIPILE_LABEL[row.network];
  console.log("unipile send failed", row.network, what, r.status);
  const type = String(r.json?.type || "");
  if (r.status === 0) return { error: "Unipile didn't answer. Try again in a few minutes." };
  if (/disconnected|credentials|no_client_session/.test(type) || r.status === 401) {
    await env.DB.prepare(`UPDATE unipile_account SET status = 'reconnect', reconnect_since = ?, updated_at = ? WHERE account_key = ? AND status = 'connected'`).bind(iso(Date.now()), iso(Date.now()), row.account_key).run();
    return { error: `The ${label} login through Unipile stopped: ${unipileAgain(env, ", then approves again")}.` };
  }
  if (r.status === 429) return { error: `${label} is limiting this account right now: wait a day before sending more.` };
  if (r.status === 422 || r.status === 403) return { error: `${label} didn't take the ${what} (on LinkedIn, a message reaches only the account's connections).` };
  return { error: `${label} didn't take the ${what} through Unipile (HTTP ${r.status}).` };
}

const tooLong = (text: string) => (text.length > UNIPILE.maxText ? `Too long: ${text.length} of ${UNIPILE.maxText} characters.` : !text.trim() ? "Nothing to send." : null);

/** A message: in an existing chat (chatId), or a new chat with one person
 *  (to: their id on the network, e.g. a commenter's). */
export async function unipileSendDm(env: Env, companyId: string, key: string, to: { chatId?: string | null; to?: string | null }, text: string): Promise<Sent> {
  const row = await usableUnipile(env, companyId, key);
  if ("error" in row) return row;
  const long = tooLong(text);
  if (long) return { error: long };
  const chat = idOf(to.chatId);
  const person = idOf(to.to);
  if (!chat && !person) return { error: "Who to write to isn't known." };
  const why = await reserveSend(env, row, "dm");
  if (why) return { error: why };
  if (chat) {
    const r = await unipileApi(env, "POST", `/chats/${encodeURIComponent(chat)}/messages`, formOf({ text, account_id: row.unipile_id }));
    if (r.status !== 200 && r.status !== 201) return refused(env, row, r, "message");
    return { ref: idOf(r.json?.message_id) || `chat:${chat}` };
  }
  const r = await unipileApi(env, "POST", "/chats", formOf({ account_id: row.unipile_id, attendees_ids: person, text }));
  if (r.status !== 200 && r.status !== 201) return refused(env, row, r, "message");
  return { ref: idOf(r.json?.message_id) || `chat:${idOf(r.json?.chat_id) || ""}` };
}

/** A comment on a post (postRef: LinkedIn's social id, Instagram's
 *  provider id), as a reply to commentId when given. */
export async function unipileComment(env: Env, companyId: string, key: string, postRef: string, text: string, commentId?: string | null): Promise<Sent> {
  const row = await usableUnipile(env, companyId, key);
  if ("error" in row) return row;
  const long = tooLong(text);
  if (long) return { error: long };
  const post = idOf(postRef);
  if (!post) return { error: "The post to comment on isn't known." };
  // LinkedIn's comments: 1,250 characters (social-linkedin.ts LINKEDIN_COMMENT_MAX)
  if (row.network === "linkedin" && text.length > 1250) return { error: `Too long for a LinkedIn comment: ${text.length} of 1,250 characters.` };
  const why = await reserveSend(env, row, "reply");
  if (why) return { error: why };
  const r = await unipileApi(env, "POST", `/posts/${encodeURIComponent(post)}/comments`, formOf({ account_id: row.unipile_id, text, comment_id: idOf(commentId) }));
  if (r.status !== 200 && r.status !== 201) return refused(env, row, r, "comment");
  return { ref: `comment:${idOf(r.json?.comment_id) || post}` };
}

/** A post card's post on LinkedIn through Unipile (text; its link from
 *  Unipile's post): url, and the ref its first comment and the inbox use
 *  (LinkedIn's social id, urn:li:activity:...). */
export async function unipilePublish(env: Env, companyId: string, row: UnipileRow, text: string, media: string[]): Promise<Posted> {
  if (row.network !== "linkedin") return { error: `${UNIPILE_LABEL[row.network]} through Unipile takes no posts here.` };
  const ok = await usableUnipile(env, companyId, row.account_key);
  if ("error" in ok) return ok;
  if (media.length) return { error: "Images and videos don't go through Unipile yet: post it without them, or from the official LinkedIn connection." };
  const long = postTooLong("linkedin", text);
  if (long) return { error: long };
  const why = await reserveSend(env, ok, "post");
  if (why) return { error: why };
  const r = await unipileApi(env, "POST", "/posts", formOf({ account_id: ok.unipile_id, text }));
  if (r.status !== 200 && r.status !== 201 && r.status !== 202) return refused(env, ok, r, "post");
  const id = idOf(r.json?.post_id);
  if (!id) return { url: "https://www.linkedin.com/in/me/recent-activity/all/", note: "LinkedIn is still publishing it (Unipile gave no link yet)." };
  const p = await unipileApi(env, "GET", `/posts/${encodeURIComponent(id)}`, undefined, { account_id: String(ok.unipile_id) });
  const social = idOf(p.json?.social_id) || (/^urn:li:/.test(id) ? id : `urn:li:activity:${id}`);
  const share = typeof p.json?.share_url === "string" && /^https:\/\/(www\.)?linkedin\.com\//.test(p.json.share_url) ? p.json.share_url : `https://www.linkedin.com/feed/update/${social}/`;
  return { url: share, id, ref: social };
}

// ---------- What listSocialAccounts shows ----------

/** The company's accounts through Unipile, as listSocialAccounts lists them. */
export async function unipileAccountsView(env: Env | undefined, db: D1Database, companyId: string): Promise<Record<string, unknown>[]> {
  if (!env || !unipileConfigured(env)) return [];
  const day = iso(Date.now()).slice(0, 10);
  const used = async (key: string) => Number((await db.prepare(`SELECT n FROM daily_cap WHERE day = ? AND kind = ?`).bind(day, key).first<{ n: number }>().catch(() => null))?.n) || 0;
  const out: Record<string, unknown>[] = [];
  for (const r of await unipileAccounts(db, companyId)) {
    const label = UNIPILE_LABEL[r.network];
    out.push({
      network: r.network,
      account: unipileChannel(r),
      via: "unipile",
      owner: "founder",
      status:
        r.status === "connected"
          ? "connected"
          : r.status === "reconnect"
            ? unipileConnectOn(env)
              ? `connect again (connectUnipile) within ${UNIPILE.graceDays} days, or it is disconnected`
              : `its login stopped: ${unipileAgain(env)}. Disconnected within ${UNIPILE.graceDays} days`
            : `unpaid: the usage wallet couldn't pay this month (walletSettings topUp); disconnected after ${UNIPILE.graceDays} days`,
      handle: r.handle,
      connectedAt: r.connected_at,
      does: UNIPILE_DOES[r.network],
      costs: `${unipileMonthly()} a month (paid until ${String(r.paid_until || "").slice(0, 10)})`,
      risk: `Unofficial: ${label} may limit or block the account. The founder accepted this on ${r.ack_at.slice(0, 10)}.`,
      today: {
        messages: `${await used(`unipile_dm:${r.account_key}`)}/${UNIPILE_ACCOUNT_DAY.dm}`,
        comments: `${await used(`unipile_reply:${r.account_key}`)}/${UNIPILE_ACCOUNT_DAY.reply}`,
        ...(r.network === "linkedin" ? { posts: `${await used(`unipile_post:${r.account_key}`)}/${UNIPILE_ACCOUNT_DAY.post}` } : {})
      }
    });
  }
  return out;
}

/** listSocialAccounts' line on the route itself (when it is set up) */
export function unipileOffer(env: Partial<Env> | undefined): Record<string, unknown> | null {
  if (!unipileConnectOn(env)) return null;
  return {
    networks: [...UNIPILE_OFFERED],
    price: `${unipileMonthly()} a month per account, from the usage wallet`,
    note: "Only when the founder asks for it, where the official connection is missing or still in review: it uses their own login, which the networks don't allow officially (they may limit or block the account), and its chats become visible to the team and agents. connectUnipile shows the founder the risk to accept."
  };
}
