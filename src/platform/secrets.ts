// Secrets: API keys the founder adds by a one-time link (uploadSecretLink,
// mcp-secret.ts), e.g. RESEND_KEY, AES-GCM encrypted with a key derived
// (HKDF) from BETTER_AUTH_SECRET, the same pattern as the Cloudflare token in
// domain-cloudflare.ts. A secret lives at one of three levels, and the same
// name may live at several:
//
//   account  the owner's own (D1 account_secret, migration 0100), for every
//            company they own; bound to "user:<id>" and the name
//   company  the company DO's company_secret; bound to the company id and
//            the name (as before levels)
//   app      one app's, the company DO's app_secret; bound to the company
//            id, the app and the name
//
// The binding is the ciphertext's additional data, so a value can't be
// moved to another owner, level or name by copying it: moveSecret decrypts
// and seals it again for the new level, inside the platform.
//
// An app gets only the names its openpolsia.json lists ({"secrets":
// [...]}); the level only decides where each value comes from, the most
// specific first: app > company > account (resolveSecrets: the one
// resolution every path that hands out a value uses). The owner's account
// secrets reach a company's apps only while nobody else can deploy there
// (no admins or members), or when the owner turned them on for that company
// (secret_setting, bound to that owner: a new owner starts with them off).
// Only the current owner's account secrets ever count, never a member's;
// after a handover the old owner's stop reaching it.
//
// Nobody reads a value back: not the browser, not the AI (listSecrets gives
// names and levels), not the admin API. A value is decrypted only for a
// worker app's env (apps.ts sandboxCode), to mask it (maskValues: every
// level, also values replaced or deleted in the last RETIRED_MASK_DAYS), for
// a platform import's token (importAppData), and to move it (moveSecret,
// and an app moving to another company: app-move.ts).
//
// Secrets have no host list. The hosts the company AI's bash sent a secret
// to were remembered (company_secret_use, the last MAX_SECRET_USES per
// secret); nothing adds to it since the AI is gone.

import { b64url, fromB64url } from "./encode";
import { APP_SETTINGS_FILES } from "../capabilities/hosting/runtime-api";
import { membersMissing } from "./members";
import { companyDo } from "./company-region";

export const SECRET_TABLE_SQL = `CREATE TABLE IF NOT EXISTS company_secret (
  name TEXT PRIMARY KEY,
  value_enc TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  open_link INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS company_secret_use (
  name TEXT NOT NULL,
  host TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (name, host)
);
CREATE TABLE IF NOT EXISTS company_secret_retired (
  name TEXT NOT NULL,
  value_enc TEXT NOT NULL,
  retired_at TEXT NOT NULL,
  app TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS app_secret (
  app TEXT NOT NULL,
  name TEXT NOT NULL,
  value_enc TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  open_link INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (app, name)
);
CREATE TABLE IF NOT EXISTS secret_setting (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS account_secret_kept (
  name TEXT NOT NULL,
  value_enc TEXT NOT NULL
)`;

/** Columns added since (company-do.ts adds them to an older DO): a retired
 *  app secret's app ('' for the company's); 1 on a value set through an open
 *  link, without signing in (mcp-secret.ts) */
export const SECRET_COLUMN_MIGRATIONS: [string, string, string][] = [
  ["company_secret_retired", "app", "TEXT NOT NULL DEFAULT ''"],
  ["company_secret", "open_link", "INTEGER NOT NULL DEFAULT 0"],
  ["app_secret", "open_link", "INTEGER NOT NULL DEFAULT 0"]
];

/** Not a plan limit: a bound so each secret table (a company's, its apps',
 *  an account's) stays small (each value at most MAX_SECRET_VALUE). */
export const MAX_SECRETS = 1000;
export const MAX_SECRET_VALUE = 4096;
/** Hosts remembered per secret (the newest). */
export const MAX_SECRET_USES = 5;
/** A replaced or deleted value stays masked this long (it may still sit in
 *  an app's database or a running sandbox), at most RETIRED_PER_NAME per
 *  name. Kept encrypted like the current values. */
export const RETIRED_MASK_DAYS = 30;
const RETIRED_PER_NAME = 5;

/** Shell variables a secret can't replace. */
const RESERVED = new Set([
  "HOME", "PATH", "PWD", "OLDPWD", "IFS", "SHELL", "USER", "LOGNAME", "HOSTNAME", "HOSTTYPE", "OSTYPE", "MACHTYPE",
  "SHELLOPTS", "BASHOPTS", "OPTIND", "OPTARG", "OPTERR", "PS1", "PS2", "PS3", "PS4", "UID", "EUID", "PPID", "RANDOM",
  "LINENO", "SECONDS", "TERM", "LANG", "TMPDIR", "TZ", "PIPESTATUS", "FUNCNAME", "GROUPS", "REPLY", "COLUMNS", "LINES"
]);

export interface SecretUse {
  host: string;
  at: string;
}

/** Where a secret is saved: the owner's account, the company, or one app. */
export type SecretLevel = "account" | "company" | `app:${string}`;

export interface SecretInfo {
  name: string;
  level: SecretLevel;
  setAt: string;
  /** Hosts bash sent it to lately, newest first (company level) */
  usedWith: SecretUse[];
  /** Apps whose preview or live version gets it from this level
   *  (openpolsia.json lists the name, no more specific level has it) */
  apps: string[];
  /** Its value came through an open link, without signing in */
  openLink?: true;
}

/** Names OpenPolsia sets itself for payments (an app's env, $STRIPE_KEY in
 *  bash; see stripe-apps.ts). A new secret can't take one; a secret that
 *  already has one stays the founder's (in bash it then wins). */
export const PAYMENT_ENV_NAMES = ["STRIPE_KEY", "STRIPE_API_HOST", "STRIPE_WEBHOOK_SECRET"];
/** Names OpenPolsia gives the AI's bash itself (not apps): a secret can't take them */
const AI_PAYMENT_NAMES = ["STRIPE_LIVE_KEY"];

/** secretNameError for a secret that doesn't exist yet. */
export function newSecretNameError(name: string): string | null {
  if (PAYMENT_ENV_NAMES.includes(name) || AI_PAYMENT_NAMES.includes(name)) return `${name} is set by OpenPolsia for payments; pick another name.`;
  return secretNameError(name);
}

export function secretNameError(name: string): string | null {
  if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(name)) return "Use 2-64 capital letters, digits and underscores, starting with a letter, e.g. OPENAI_API_KEY.";
  if (RESERVED.has(name) || name.startsWith("BASH") || name.startsWith("OPSECRET")) return `${name} is a name the shell uses itself; pick another name.`;
  if (name === "FILES") return "FILES is the name of an app's files (env.FILES); pick another name.";
  return null;
}

// ---------- Levels ----------

export const appLevel = (app: string): SecretLevel => `app:${app}`;
export const appOfLevel = (level: SecretLevel): string | null => (level.startsWith("app:") ? level.slice(4) : null);
/** apps.ts validAppName (not imported: apps.ts imports this file) */
const isAppName = (n: string) => /^[a-z0-9-]{2,30}$/.test(n) && !n.includes("--") && !n.startsWith("-") && !n.endsWith("-");

/** A level from a tool's or the dashboard's input: "account", "company",
 *  "app" with app, or "app:<name>". None: the company (as before levels),
 *  or the app when only app is given. */
export function parseLevel(level: unknown, app?: unknown): SecretLevel | { error: string } {
  const l = level === undefined || level === null ? "" : String(level).trim().toLowerCase();
  const a = app === undefined || app === null ? "" : String(app).trim().toLowerCase();
  const name = l.startsWith("app:") ? l.slice(4) : l === "app" || (!l && a) ? a : null;
  if (name !== null) {
    if (!name) return { error: 'level "app" needs app (the app\'s name).' };
    if (!isAppName(name)) return { error: `${JSON.stringify(name).slice(0, 40)} isn't an app name.` };
    return appLevel(name);
  }
  if (!l || l === "company") return "company";
  if (l === "account") return "account";
  return { error: 'level is "account", "company" or "app" (with app), or "app:<name>".' };
}

/** "account", "company" or "app <name>", for answers and the page. */
export const levelText = (level: SecretLevel): string => (appOfLevel(level) ? `app ${appOfLevel(level)}` : level);

/** Whose ciphertext a value at this level is (bound to it with the name):
 *  the company id, as before levels; the company and the app; the owner's
 *  account. null: an account level without an owner. */
function levelOwner(level: SecretLevel, companyId: string, userId: string | null): string | null {
  if (level === "company") return companyId;
  if (level === "account") return userId ? `user:${userId}` : null;
  return `${companyId}\u0000app:${appOfLevel(level)}`;
}

// ---------- Encryption ----------

const enc = new TextEncoder();

async function secretKey(authSecret: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", enc.encode(authSecret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: enc.encode("openpolsia-company-secrets"), info: enc.encode("secret-value") },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}
const aad = (companyId: string, name: string) => enc.encode(`${companyId}\u0000${name}`);

/** Encrypt a value for one owner (a company id) and name; both are bound to
 *  the ciphertext. Also used for OpenPolsia's own payment keys and signing
 *  secrets (stripe-apps.ts, stripe-connect.ts), whose names are lowercase
 *  with colons, so they never meet a secret name. */
export async function seal(authSecret: string, companyId: string, name: string, value: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad(companyId, name) }, await secretKey(authSecret), enc.encode(value))
  );
  return "v1." + b64url(iv) + "." + b64url(ct);
}
export async function open(authSecret: string, companyId: string, name: string, sealed: string): Promise<string | null> {
  try {
    const [v, iv, ct] = sealed.split(".");
    if (v !== "v1") return null;
    const pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromB64url(iv), additionalData: aad(companyId, name) },
      await secretKey(authSecret),
      fromB64url(ct)
    );
    return new TextDecoder().decode(pt);
  } catch {
    return null;
  }
}

/** seal and open for a level (levelOwner) */
export async function sealAt(authSecret: string, level: SecretLevel, companyId: string, userId: string | null, name: string, value: string): Promise<string | null> {
  const owner = levelOwner(level, companyId, userId);
  return owner ? seal(authSecret, owner, name, value) : null;
}
export async function openAt(authSecret: string, level: SecretLevel, companyId: string, userId: string | null, name: string, sealed: string): Promise<string | null> {
  const owner = levelOwner(level, companyId, userId);
  return owner ? open(authSecret, owner, name, sealed) : null;
}

// ---------- The owner's account secrets, as one company sees them ----------

export interface SecretRow {
  name: string;
  value_enc: string;
  updated_at: string;
}

export interface AccountSecrets {
  /** The company's owner now (company.user_id); null: unknown */
  ownerId: string | null;
  /** People besides the owner (admins and members): each can deploy */
  others: number;
  /** The owner turned account secrets on for this company */
  enabled: boolean;
  /** Someone besides the owner is or was in it, or it changed owner (a
   *  handover, a claimed trial): their account secrets reach it only when
   *  the owner turned them on here */
  shared: boolean;
  /** D1 couldn't be read: nothing reaches the company (on: false) */
  failed?: boolean;
  /** The owner's account secrets reach this company's apps */
  on: boolean;
  /** The owner's account secrets (encrypted), also when they don't reach
   *  the company: they are masked here all the same */
  rows: SecretRow[];
  /** Their values replaced or deleted in the last RETIRED_MASK_DAYS */
  retired: { name: string; value_enc: string; retired_at: string }[];
  /** Changes whenever any of the above does */
  version: string;
}

export const NO_ACCOUNT_SECRETS: AccountSecrets = { ownerId: null, others: 0, enabled: false, shared: true, on: false, rows: [], retired: [], version: "" };

const ENABLED_KEY = "account_secrets_for";
/** Set for good once someone besides the owner was in the company or it
 *  changed owner */
const SHARED_KEY = "account_secrets_shared";
/** The owner this company last saw (an owner change: the old owner's
 *  account values stay masked, ownerSeen) */
const OWNER_KEY = "account_secrets_owner";
/** company_secret_retired's app for an old owner's account values, sealed
 *  for the company (no app name has a colon) */
const OLD_OWNER_APP = ":account";
/** The version of the account values kept for masking (keepAccountMasks) */
const KEPT_KEY = "account_secrets_kept";

function settingOf(sql: any, key: string): string | null {
  try {
    return String(([...sql.exec("SELECT value FROM secret_setting WHERE key = ?", key)][0] as any)?.value ?? "") || null;
  } catch {
    return null;
  }
}
function putSetting(sql: any, key: string, value: string): void {
  try {
    sql.exec("INSERT INTO secret_setting (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
  } catch (e) {
    console.error("secrets: setting not kept", String((e as Error)?.message || e).slice(0, 200));
  }
}

/** The company changed owner (a handover, a claimed trial): account
 *  secrets reach it only when the new owner turns them on, also after a
 *  round trip back to an earlier owner. */
export function accountOwnerChanged(sql: any): void {
  setAccountSecretsFor(sql, null);
  putSetting(sql, SHARED_KEY, "1");
}

/** Whom the owner turned account secrets on for in this company (the
 *  owner's id then; a later owner isn't them, so it is off for them). */
function enabledFor(sql: any): string | null {
  return settingOf(sql, ENABLED_KEY);
}

/** The owner turns account secrets on (their id) or off (null) for this
 *  company. */
export function setAccountSecretsFor(sql: any, ownerId: string | null): void {
  if (ownerId) sql.exec("INSERT INTO secret_setting (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", ENABLED_KEY, ownerId);
  else sql.exec("DELETE FROM secret_setting WHERE key = ?", ENABLED_KEY);
}

/** The owner's account secrets for this company, from D1 now: who owns it,
 *  whether anyone else is or was in it, the owner's setting here, and the
 *  rows. They reach the company by themselves only in one its owner made
 *  and has had alone all along; else when the owner turned them on here. A
 *  failed read never lets them through (on: false, failed). */
export async function accountSecretsFor(db: D1Database | undefined, sql: any, companyId: string): Promise<AccountSecrets> {
  if (!db || !companyId) return NO_ACCOUNT_SECRETS;
  let ownerId: string | null = null;
  try {
    ownerId = (await db.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(companyId).first<{ user_id: string }>())?.user_id || null;
  } catch (e) {
    console.error("secrets: owner not read", String((e as Error)?.message || e).slice(0, 200));
    return { ...NO_ACCOUNT_SECRETS, failed: true, version: "failed" };
  }
  if (!ownerId) return NO_ACCOUNT_SECRETS;
  let others = 0;
  let known = true;
  try {
    others = Number((await db.prepare(`SELECT COUNT(*) AS n FROM company_member WHERE company_id = ?`).bind(companyId).first<{ n: number }>())?.n) || 0;
  } catch (e) {
    // Before migration 0072 the owner is alone (members.ts); else: unknown, off
    if (!membersMissing(e)) {
      known = false;
      console.error("secrets: members not read", String((e as Error)?.message || e).slice(0, 200));
    }
  }
  // Ever someone else: an accepted invite (a member, an admin, an owner
  // invite) or an agent's trial (a founder claimed it)
  let history = false;
  for (const q of [
    `SELECT 1 AS x FROM company_invite WHERE company_id = ? AND accepted_at IS NOT NULL LIMIT 1`,
    `SELECT 1 AS x FROM agent_trial WHERE company_id = ? LIMIT 1`
  ]) {
    if (history) break;
    try {
      history = !!(await db.prepare(q).bind(companyId).first());
    } catch (e) {
      if (!/no such table/i.test(String((e as Error)?.message ?? e))) {
        known = false;
        console.error("secrets: history not read", String((e as Error)?.message || e).slice(0, 200));
      }
    }
  }
  const seen = settingOf(sql, OWNER_KEY);
  const shared = settingOf(sql, SHARED_KEY) === "1" || others > 0 || history || (!!seen && seen !== ownerId);
  if (shared && known && settingOf(sql, SHARED_KEY) !== "1") putSetting(sql, SHARED_KEY, "1");
  let rows: SecretRow[] = [];
  let retired: AccountSecrets["retired"] = [];
  try {
    rows = (await db.prepare(`SELECT name, value_enc, updated_at FROM account_secret WHERE user_id = ? ORDER BY name`).bind(ownerId).all<SecretRow>()).results || [];
    const since = new Date(Date.now() - RETIRED_MASK_DAYS * 86400000).toISOString();
    retired = (await db.prepare(`SELECT name, value_enc, retired_at FROM account_secret_retired WHERE user_id = ? AND retired_at >= ? ORDER BY retired_at DESC, rowid DESC`).bind(ownerId, since).all<AccountSecrets["retired"][number]>()).results || [];
  } catch (e) {
    // Before migration 0100: no account secrets
    if (!/no such table/i.test(String((e as Error)?.message ?? e))) {
      known = false;
      console.error("secrets: account secrets not read", String((e as Error)?.message || e).slice(0, 200));
    }
  }
  const enabled = enabledFor(sql) === ownerId;
  const on = known && (enabled || !shared);
  const version = [ownerId, on ? 1 : 0, rows.map((r) => `${r.name}@${r.updated_at}`).join(","), retired.length, retired[0]?.retired_at || ""].join("|");
  return { ownerId, others, enabled, shared, on, rows, retired, version, ...(known ? {} : { failed: true }) };
}

/** The owner a read found (CompanyApps after each good read): when it
 *  isn't the one seen before, the switch is off and the company shared
 *  (accountOwnerChanged), and that earlier owner's account values (and
 *  those replaced lately) are copied into company_secret_retired, sealed
 *  for the company, so they stay masked for RETIRED_MASK_DAYS: apps had
 *  them and may have kept or logged them. Recorded before the copy, so it
 *  runs once. */
export async function ownerSeen(db: D1Database | undefined, sql: any, authSecret: string, companyId: string, ownerId: string): Promise<void> {
  const before = settingOf(sql, OWNER_KEY);
  if (before === ownerId) return;
  putSetting(sql, OWNER_KEY, ownerId);
  if (!before) return;
  accountOwnerChanged(sql);
  if (!db || !authSecret) return;
  try {
    const since = new Date(Date.now() - RETIRED_MASK_DAYS * 86400000).toISOString();
    const now = new Date().toISOString();
    const rows = [
      ...((await db.prepare(`SELECT name, value_enc FROM account_secret WHERE user_id = ?`).bind(before).all<{ name: string; value_enc: string }>()).results || []),
      ...((await db.prepare(`SELECT name, value_enc FROM account_secret_retired WHERE user_id = ? AND retired_at >= ?`).bind(before, since).all<{ name: string; value_enc: string }>()).results || [])
    ];
    for (const r of rows) {
      const v = await openAt(authSecret, "account", companyId, before, String(r.name), String(r.value_enc));
      const sealed = v === null ? null : await sealAt(authSecret, "company", companyId, null, String(r.name), v);
      if (sealed) sql.exec("INSERT INTO company_secret_retired (name, value_enc, retired_at, app) VALUES (?, ?, ?, ?)", String(r.name), sealed, now, OLD_OWNER_APP);
    }
    sql.exec("DELETE FROM company_secret_retired WHERE retired_at < ?", since);
  } catch (e) {
    if (!/no such table/i.test(String((e as Error)?.message ?? e))) console.error("secrets: the old owner's values not kept for masking", String((e as Error)?.message || e).slice(0, 200));
  }
}

/** The owner's account values (and those replaced lately) as the last
 *  good read had them, sealed for the company in the DO: what the masker
 *  uses when D1 can't be read, also in a DO that just started. Sealed
 *  again only when they changed (the read's version). */
export async function keepAccountMasks(sql: any, authSecret: string, companyId: string, account: AccountSecrets): Promise<void> {
  if (!account.ownerId || !authSecret || settingOf(sql, KEPT_KEY) === account.version) return;
  const kept: { name: string; sealed: string }[] = [];
  for (const r of [...account.rows, ...account.retired]) {
    const v = await openAt(authSecret, "account", companyId, account.ownerId, r.name, r.value_enc);
    const sealed = v === null ? null : await sealAt(authSecret, "company", companyId, null, r.name, v);
    if (sealed) kept.push({ name: r.name, sealed });
  }
  try {
    sql.exec("DELETE FROM account_secret_kept");
    for (const k of kept) sql.exec("INSERT INTO account_secret_kept (name, value_enc) VALUES (?, ?)", k.name, k.sealed);
    putSetting(sql, KEPT_KEY, account.version);
  } catch (e) {
    console.error("secrets: account masks not kept", String((e as Error)?.message || e).slice(0, 200));
  }
}

/** An app is gone for good (purged, or moved to another company): its own
 *  secrets go, kept masked (company_secret_retired) for RETIRED_MASK_DAYS,
 *  so a later app of that name never gets them. Only those changed until
 *  `before`, or made exactly at `madeAt` (a move's, app-move.ts): the
 *  others aren't this app's. */
export function forgetAppSecrets(sql: any, app: string, o: { before?: string; madeAt?: string } = {}): void {
  const now = new Date().toISOString();
  const which = `app = ? AND updated_at <= ?${o.madeAt ? " AND created_at = ?" : ""}`;
  const args = [app, o.before ?? "9", ...(o.madeAt ? [o.madeAt] : [])];
  for (const r of rowsOf(sql, `SELECT name FROM app_secret WHERE ${which}`, ...args)) retire(sql, String(r.name), now, app);
  try {
    sql.exec(`DELETE FROM app_secret WHERE ${which}`, ...args);
  } catch {}
}

/** A member adds new secrets only: never one that would change what an app
 *  gets. Refused: a name an app that lists it gets already, from any level
 *  (a new one at a more specific level would shadow it), the owner's
 *  account secret of that name while it reaches the company, a name the
 *  app gets already (level app), and an app that doesn't exist. An open
 *  link (who) follows the same rule, whoever made it (mcp-secret.ts). */
export function memberAddError(sql: any, account: AccountSecrets | null, name: string, level: SecretLevel, who: "A member" | "An open link" = "A member"): string | null {
  if (level === "account") return null;
  // Unknown what reaches the apps now (D1 not read): never guess
  if (account?.failed) return "Couldn't check what this company's apps get right now: try again in a minute.";
  if (level !== "company" && !rowsOf(sql, "SELECT 1 AS x FROM app WHERE name = ?", appOfLevel(level)).length) {
    return `There is no app ${appOfLevel(level)}: ${who === "A member" ? "a member" : "an open link"} adds secrets for an existing app only.`;
  }
  const used = appSecretLevels(sql, account).filter((a) => a.secrets[name]);
  const target = level === "company" ? null : appOfLevel(level);
  if (used.length || resolveSecrets(sql, account, target, [name]).has(name)) {
    return `${name} reaches ${used.length ? "an app (" + used.map((a) => a.app).join(", ") + ")" : "this company"} already: a new value at another level would replace it there, which needs an admin or the owner. ${who} adds new secrets only.`;
  }
  return null;
}

// ---------- The resolution ----------

export interface ResolvedSecret extends SecretRow {
  level: SecretLevel;
}

function rowsOf(sql: any, q: string, ...args: unknown[]): any[] {
  try {
    return [...sql.exec(q, ...args)] as any[];
  } catch {
    // An older DO before its tables (tests that make only some)
    return [];
  }
}

/** Where each secret comes from for one app (null: no app, the company and
 *  account levels only), and only the given names (all when omitted): the
 *  app's own first, then the company's, then the owner's account's (only
 *  when they reach this company: account.on). The one resolution of levels:
 *  every path that hands out a value, checks a name or tells which level
 *  an app uses goes through it. Cheap: no decryption. */
export function resolveSecrets(sql: any, account: AccountSecrets | null, app: string | null, names?: string[]): Map<string, ResolvedSecret> {
  const out = new Map<string, ResolvedSecret>();
  const put = (level: SecretLevel, r: SecretRow) => {
    const name = String(r.name);
    if ((names && !names.includes(name)) || out.has(name)) return;
    out.set(name, { name, value_enc: String(r.value_enc), updated_at: String(r.updated_at), level });
  };
  if (app) for (const r of rowsOf(sql, "SELECT name, value_enc, updated_at FROM app_secret WHERE app = ?", app)) put(appLevel(app), r);
  for (const r of rowsOf(sql, "SELECT name, value_enc, updated_at FROM company_secret")) put("company", r);
  if (account?.on) for (const r of account.rows) put("account", r);
  return out;
}

/** A string that changes whenever what resolveSecrets gave changes (a
 *  value replaced or deleted, another level, another owner). */
export function resolvedVersion(resolved: Map<string, ResolvedSecret>, account: AccountSecrets | null): string {
  return [...resolved.values()]
    .map((r) => `${r.name}@${r.level === "account" ? `account:${account?.ownerId}` : r.level}@${r.updated_at}`)
    .sort()
    .join(",");
}

/** The values of resolved secrets (a value that can't be decrypted, e.g.
 *  after the worker secret changed, is left out). */
export async function openResolved(authSecret: string, companyId: string, account: AccountSecrets | null, resolved: Map<string, ResolvedSecret>): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const r of resolved.values()) {
    const v = await openAt(authSecret, r.level, companyId, account?.ownerId ?? null, r.name, r.value_enc);
    if (v !== null) out[r.name] = v;
  }
  return out;
}

/** The real values one app gets (resolveSecrets, then decrypted): for a
 *  worker app's env and a platform import's token only. */
export async function secretValuesFor(
  sql: any,
  authSecret: string,
  companyId: string,
  account: AccountSecrets | null,
  app: string | null,
  names?: string[]
): Promise<Record<string, string>> {
  return openResolved(authSecret, companyId, account, resolveSecrets(sql, account, app, names));
}

/** The company level's values only, all or the given names. */
export async function secretValues(sql: any, authSecret: string, companyId: string, names?: string[]): Promise<Record<string, string>> {
  return secretValuesFor(sql, authSecret, companyId, null, null, names);
}

// ---------- Listing (names, levels and dates; never a value) ----------

/** Which names each app lists: the apps' current versions (preview and
 *  live) with a settings file. Without app tables (tests): none. */
function listedByApp(sql: any): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let rows: any[] = [];
  try {
    rows = [...sql.exec(
      `SELECT a.name AS app, f.content AS content FROM app a
       JOIN app_version v ON v.id IN (a.preview_version, a.production_version)
       JOIN app_file f ON f.version_id = COALESCE(v.source_version, v.id) AND f.path IN (${APP_SETTINGS_FILES.map(() => "?").join(", ")})`,
      ...APP_SETTINGS_FILES
    )];
  } catch {
    return out;
  }
  for (const r of rows) {
    let names: unknown = [];
    try {
      names = JSON.parse(String(r.content)).secrets;
    } catch {}
    if (!Array.isArray(names)) continue;
    const list = out.get(String(r.app)) || [];
    for (const n of names) if (typeof n === "string" && !list.includes(n.trim())) list.push(n.trim());
    out.set(String(r.app), list);
  }
  return out;
}

/** For each app that lists secrets: the level each listed name comes from
 *  now, or null (missing: no level has it, or only the owner's account and
 *  account secrets don't reach this company). */
export function appSecretLevels(sql: any, account: AccountSecrets | null): { app: string; secrets: Record<string, SecretLevel | null> }[] {
  return [...listedByApp(sql)].map(([app, names]) => {
    const got = resolveSecrets(sql, account, app, names);
    return { app, secrets: Object.fromEntries(names.map((n) => [n, got.get(n)?.level ?? null])) };
  });
}

/** Every secret of the company and its apps, and the owner's account
 *  secrets when they reach this company (or withAccount: for the owner),
 *  each with its level and the apps that get it from there. */
export function listSecrets(sql: any, account: AccountSecrets | null = null, withAccount = false): SecretInfo[] {
  const uses = new Map<string, SecretUse[]>();
  for (const u of rowsOf(sql, "SELECT name, host, at FROM company_secret_use ORDER BY at DESC")) {
    const list = uses.get(String(u.name)) || [];
    list.push({ host: String(u.host), at: String(u.at) });
    uses.set(String(u.name), list);
  }
  const from = new Map<string, string[]>();
  for (const { app, secrets } of appSecretLevels(sql, account)) {
    for (const [name, level] of Object.entries(secrets)) {
      if (!level) continue;
      const k = `${level}\u0000${name}`;
      from.set(k, [...(from.get(k) || []), app]);
    }
  }
  const info = (level: SecretLevel, r: { name: string; updated_at: string; open_link?: number }): SecretInfo => ({
    name: String(r.name),
    level,
    setAt: String(r.updated_at),
    usedWith: level === "company" ? (uses.get(String(r.name)) || []).slice(0, MAX_SECRET_USES) : [],
    apps: from.get(`${level}\u0000${r.name}`) || [],
    ...(r.open_link ? { openLink: true as const } : {})
  });
  return [
    ...rowsOf(sql, "SELECT name, updated_at, open_link FROM company_secret ORDER BY name").map((r) => info("company", r)),
    ...rowsOf(sql, "SELECT app, name, updated_at, open_link FROM app_secret ORDER BY app, name").map((r) => info(appLevel(String(r.app)), r)),
    ...(account && (account.on || withAccount) ? account.rows.map((r) => info("account", r)) : [])
  ].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.level < b.level ? -1 : 1));
}

// ---------- Saving and deleting ----------

/** Why this (trimmed) value can't be a secret, or null. Never repeats the
 *  value. */
export function secretValueError(value: string): string | null {
  if (!value) return "Paste the key's value.";
  if (value.length > MAX_SECRET_VALUE) return `A value can be at most ${MAX_SECRET_VALUE} characters.`;
  if (!/^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(value)) return "The value can only have printable ASCII characters (letters, digits, symbols), no line breaks.";
  if (value.length < 4) return "That value is too short to be a key.";
  return null;
}

/** A level of the company DO: its table and the row's key */
function doLevel(level: SecretLevel): { table: "company_secret" | "app_secret"; app: string; where: string; key: (name: string) => unknown[] } {
  const app = appOfLevel(level);
  return app
    ? { table: "app_secret", app, where: "app = ? AND name = ?", key: (name) => [app, name] }
    : { table: "company_secret", app: "", where: "name = ?", key: (name) => [name] };
}

/** Whether a secret of this name is saved at this level of the company DO
 *  (company or app). */
export function secretExists(sql: any, name: string, level: SecretLevel = "company"): boolean {
  if (level === "account") return false;
  const t = doLevel(level);
  return rowsOf(sql, `SELECT 1 FROM ${t.table} WHERE ${t.where}`, ...t.key(name)).length > 0;
}

/** How many secrets this level of the company DO holds (all apps' for an
 *  app level: one bound for the table). */
export function secretCount(sql: any, level: SecretLevel = "company"): number {
  if (level === "account") return 0;
  return Number(rowsOf(sql, `SELECT COUNT(*) AS n FROM ${doLevel(level).table}`)[0]?.n) || 0;
}

/** Save a secret at the company's level or an app's (the account's:
 *  saveAccountSecret). */
export async function saveSecret(
  sql: any,
  authSecret: string,
  companyId: string,
  input: { name?: unknown; value?: unknown },
  level: SecretLevel = "company",
  /** onlyNew: never replace a value (a member's link, a link's PUT:
   *  mcp-secret.ts); refuse: why it can't be saved, else null: both checked
   *  right before the INSERT. openLink: it came through an open link */
  o: { onlyNew?: boolean; refuse?: () => string | null; openLink?: boolean } = {}
): Promise<{ secret: { name: string; setAt: string; level: SecretLevel } } | { error: string }> {
  if (level === "account") return { error: "Account secrets are saved in the account (saveAccountSecret)." };
  const t = doLevel(level);
  const name = String(input.name ?? "").trim().toUpperCase();
  const bad = secretExists(sql, name, level) ? secretNameError(name) : newSecretNameError(name);
  if (bad) return { error: bad };
  const value = typeof input.value === "string" ? input.value.trim() : "";
  const badValue = secretValueError(value);
  if (badValue) return { error: badValue };
  if (!authSecret) return { error: "Secrets aren't available right now." };
  // Sealed first: from the count check to the INSERT nothing awaits, so
  // two saves at once can't pass MAX_SECRETS
  const sealed = (await sealAt(authSecret, level, companyId, null, name, value))!;
  const exists = secretExists(sql, name, level);
  // (no await from here to the INSERT: a value saved meanwhile is seen)
  if (exists && o.onlyNew) return { error: "This secret exists now: replacing it needs an admin or the owner." };
  const no = o.refuse?.();
  if (no) return { error: no };
  if (!exists && secretCount(sql, level) >= MAX_SECRETS) {
    return { error: t.app ? `At most ${MAX_SECRETS} app secrets per company. Delete one first.` : `At most ${MAX_SECRETS} secrets per company. Delete one first.` };
  }
  const now = new Date().toISOString();
  const open = o.openLink ? 1 : 0;
  if (exists) retire(sql, name, now, t.app);
  if (t.app) {
    sql.exec(
      `INSERT INTO app_secret (app, name, value_enc, created_at, updated_at, open_link) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(app, name) DO UPDATE SET value_enc = excluded.value_enc, updated_at = excluded.updated_at, open_link = excluded.open_link`,
      t.app,
      name,
      sealed,
      now,
      now,
      open
    );
  } else {
    sql.exec(
      `INSERT INTO company_secret (name, value_enc, created_at, updated_at, open_link) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET value_enc = excluded.value_enc, updated_at = excluded.updated_at, open_link = excluded.open_link`,
      name,
      sealed,
      now,
      now,
      open
    );
    // A new key: where the old one went is no longer about this one
    sql.exec("DELETE FROM company_secret_use WHERE name = ?", name);
  }
  return { secret: { name, setAt: now, level } };
}

/** Keep the current (encrypted) value of a secret that is replaced or
 *  deleted, so it stays masked for RETIRED_MASK_DAYS; old ones go. */
function retire(sql: any, name: string, now: string, app = "") {
  if (app) sql.exec("INSERT INTO company_secret_retired (name, value_enc, retired_at, app) SELECT name, value_enc, ?, app FROM app_secret WHERE app = ? AND name = ?", now, app, name);
  else sql.exec("INSERT INTO company_secret_retired (name, value_enc, retired_at, app) SELECT name, value_enc, ?, '' FROM company_secret WHERE name = ?", now, name);
  sql.exec("DELETE FROM company_secret_retired WHERE retired_at < ?", new Date(Date.parse(now) - RETIRED_MASK_DAYS * 86400000).toISOString());
  sql.exec(
    "DELETE FROM company_secret_retired WHERE name = ? AND app = ? AND rowid NOT IN (SELECT rowid FROM company_secret_retired WHERE name = ? AND app = ? ORDER BY retired_at DESC, rowid DESC LIMIT ?)",
    name,
    app,
    name,
    app,
    RETIRED_PER_NAME
  );
}

/** Delete a secret of the company's level or an app's (kept masked). */
export function deleteSecret(sql: any, name: string, level: SecretLevel = "company"): boolean {
  if (level === "account") return false;
  const t = doLevel(level);
  const had = secretExists(sql, name, level);
  if (had) retire(sql, name, new Date().toISOString(), t.app);
  sql.exec(`DELETE FROM ${t.table} WHERE ${t.where}`, ...t.key(name));
  if (!t.app) sql.exec("DELETE FROM company_secret_use WHERE name = ?", name);
  return had;
}

/** Save one of a user's account secrets (D1; migration 0100). */
export async function saveAccountSecret(
  db: D1Database,
  authSecret: string,
  userId: string,
  input: { name?: unknown; value?: unknown }
): Promise<{ secret: { name: string; setAt: string; level: SecretLevel } } | { error: string }> {
  if (!userId) return { error: "Account secrets need the account's owner." };
  const name = String(input.name ?? "").trim().toUpperCase();
  const exists = !!(await db.prepare(`SELECT 1 AS x FROM account_secret WHERE user_id = ? AND name = ?`).bind(userId, name).first());
  const bad = exists ? secretNameError(name) : newSecretNameError(name);
  if (bad) return { error: bad };
  const value = typeof input.value === "string" ? input.value.trim() : "";
  const badValue = secretValueError(value);
  if (badValue) return { error: badValue };
  if (!authSecret) return { error: "Secrets aren't available right now." };
  const sealed = (await sealAt(authSecret, "account", "", userId, name, value))!;
  const now = new Date().toISOString();
  if (exists) await retireAccount(db, userId, name, now);
  // The bound in the INSERT itself: two saves at once can't pass it
  const r = await db
    .prepare(
      `INSERT INTO account_secret (user_id, name, value_enc, created_at, updated_at)
       SELECT ?1, ?2, ?3, ?4, ?4 WHERE ?5 OR (SELECT COUNT(*) FROM account_secret WHERE user_id = ?1) < ?6
       ON CONFLICT(user_id, name) DO UPDATE SET value_enc = excluded.value_enc, updated_at = excluded.updated_at`
    )
    .bind(userId, name, sealed, now, exists ? 1 : 0, MAX_SECRETS)
    .run();
  if (!r.meta?.changes) return { error: `At most ${MAX_SECRETS} account secrets. Delete one first.` };
  return { secret: { name, setAt: now, level: "account" } };
}

async function retireAccount(db: D1Database, userId: string, name: string, now: string) {
  await db.batch([
    db.prepare(`INSERT INTO account_secret_retired (user_id, name, value_enc, retired_at) SELECT user_id, name, value_enc, ? FROM account_secret WHERE user_id = ? AND name = ?`).bind(now, userId, name),
    db.prepare(`DELETE FROM account_secret_retired WHERE user_id = ? AND retired_at < ?`).bind(userId, new Date(Date.parse(now) - RETIRED_MASK_DAYS * 86400000).toISOString()),
    db
      .prepare(
        `DELETE FROM account_secret_retired WHERE user_id = ?1 AND name = ?2 AND rowid NOT IN (SELECT rowid FROM account_secret_retired WHERE user_id = ?1 AND name = ?2 ORDER BY retired_at DESC, rowid DESC LIMIT ?3)`
      )
      .bind(userId, name, RETIRED_PER_NAME)
  ]);
}

/** Delete one of a user's account secrets (kept masked). */
export async function deleteAccountSecret(db: D1Database, userId: string, name: string): Promise<boolean> {
  if (!userId) return false;
  const had = !!(await db.prepare(`SELECT 1 AS x FROM account_secret WHERE user_id = ? AND name = ?`).bind(userId, name).first());
  if (!had) return false;
  await retireAccount(db, userId, name, new Date().toISOString());
  await db.prepare(`DELETE FROM account_secret WHERE user_id = ? AND name = ?`).bind(userId, name).run();
  return true;
}

/** The owner's account secrets changed (saved, deleted, moved): each
 *  company they own builds its apps' records and masks again (else within a
 *  minute: apps.ts ACCOUNT_SECRETS_TTL_MS). Best effort. */
export async function accountSecretsChanged(env: { DB?: D1Database; COMPANY_DO?: DurableObjectNamespace }, userId: string, except?: string): Promise<void> {
  if (!env.DB || !env.COMPANY_DO || !userId) return;
  try {
    const owned = (await env.DB.prepare(`SELECT id FROM "company" WHERE user_id = ?`).bind(userId).all<{ id: string }>()).results || [];
    await Promise.all(
      owned
        .filter((c) => c.id !== except)
        .map((c) => (companyDo({ DB: env.DB!, COMPANY_DO: env.COMPANY_DO! }, c.id) as unknown as { accountSecretsChanged(): Promise<void> }).accountSecretsChanged().catch(() => {}))
    );
  } catch (e) {
    console.error("secrets: companies not told of an account secret", String((e as Error)?.message || e).slice(0, 200));
  }
}

// ---------- Open links that wait ----------

/** Open links (mcp-secret.ts: anyone with one sets a new secret, without an
 *  account) of a company nobody used yet: by name and level, never the link
 *  (we don't have it: only its hash is stored). [] before migration 0216. */
export async function openLinksWaiting(db: D1Database | undefined, companyId: string): Promise<{ name: string; level: string; expiresAt: string }[]> {
  if (!db) return [];
  const { results } = await db
    .prepare(`SELECT name, level, expires_at FROM mcp_secret_link WHERE company_id = ? AND open = 1 AND used_at IS NULL AND expires_at > ? ORDER BY expires_at LIMIT 100`)
    .bind(companyId, Date.now())
    .all<{ name: string; level: string | null; expires_at: number }>()
    .catch(() => ({ results: [] }));
  return (results ?? []).map((r) => ({ name: String(r.name), level: r.level || "company", expiresAt: new Date(Number(r.expires_at)).toISOString() }));
}

/** Cancel a company's open links for this name and level: the rows go, so a
 *  save that hasn't taken its link yet finds none. used: one was used, or a
 *  save has it right now (that save stands; its link can't come back). */
export async function cancelOpenLinks(db: D1Database, companyId: string, name: string, level: SecretLevel): Promise<{ cancelled: number; used: number }> {
  const { results } = await db
    .prepare(`DELETE FROM mcp_secret_link WHERE company_id = ? AND name = ? AND COALESCE(level, 'company') = ? AND open = 1 AND expires_at > ? RETURNING token_hash, used_at`)
    .bind(companyId, name, level, Date.now())
    .all<{ token_hash: string; used_at: number | null }>()
    .catch((e) => (openLinksMissing(e) ? { results: [] } : Promise.reject(e)));
  const rows = results ?? [];
  // Their steps too (else a day after they expire: retention-list.ts)
  for (const r of rows) await db.prepare(`DELETE FROM mcp_secret_link_instructions WHERE token_hash = ?`).bind(r.token_hash).run().catch(() => {});
  const used = rows.filter((r) => r.used_at).length;
  return { cancelled: rows.length - used, used };
}

/** What cancelling says when no link waited */
export const noOpenLink = (name: string, used: number): string =>
  used ? `The open link for ${name} was used already: see listSecrets, and delete the secret if you didn't expect it.` : `No open link waits for ${name}.`;

/** A query on open links before migration 0216 is applied */
export const openLinksMissing = (e: unknown): boolean => /no such column: \S*\bopen\b|no column named open\b/i.test(String((e as Error)?.message ?? e));

// ---------- Moving between levels ----------

export interface MoveSecretInput {
  sql: any;
  db: D1Database;
  authSecret: string;
  companyId: string;
  /** The company's owner: the account level is theirs */
  ownerId: string | null;
  name: string;
  from: SecretLevel;
  to: SecretLevel;
  /** Keep it at from too */
  copy?: boolean;
}

/** Move (or copy) a secret to another level, inside the platform: the value
 *  is decrypted with from's binding and sealed with to's, never shown and
 *  never typed again. A secret of that name at to with another value is
 *  never overwritten. */
export async function moveSecret(m: MoveSecretInput): Promise<{ name: string; from: SecretLevel; to: SecretLevel; copied: boolean; alreadyThere: boolean } | { error: string }> {
  const name = String(m.name ?? "").trim().toUpperCase();
  const bad = secretNameError(name);
  if (bad) return { error: bad };
  if (m.from === m.to) return { error: "from and to are the same level." };
  if ((m.from === "account" || m.to === "account") && !m.ownerId) return { error: "The company's owner isn't known right now: try again." };
  if (!m.authSecret) return { error: "Secrets aren't available right now." };
  const rowAt = (level: SecretLevel) => {
    const t = doLevel(level);
    return rowsOf(m.sql, `SELECT value_enc, open_link FROM ${t.table} WHERE ${t.where}`, ...t.key(name))[0];
  };
  const stored = async (level: SecretLevel): Promise<string | null> => {
    if (level !== "account") return (rowAt(level)?.value_enc as string | undefined) ?? null;
    return (await m.db.prepare(`SELECT value_enc FROM account_secret WHERE user_id = ? AND name = ?`).bind(m.ownerId, name).first<{ value_enc: string }>())?.value_enc ?? null;
  };
  const src = await stored(m.from);
  if (src === null) return { error: `There is no secret ${name} at ${levelText(m.from)} (listSecrets).` };
  const value = await openAt(m.authSecret, m.from, m.companyId, m.ownerId, name, src);
  if (value === null) return { error: `${name} at ${levelText(m.from)} can't be read (it was saved with another key): set it again with uploadSecretLink.` };
  const there = await stored(m.to);
  let alreadyThere = false;
  if (there !== null) {
    if ((await openAt(m.authSecret, m.to, m.companyId, m.ownerId, name, there)) !== value) {
      return { error: `${levelText(m.to)} has a secret ${name} with another value: it is never overwritten. Delete it there first (manageSecret delete), or keep both (the most specific level wins).` };
    }
    alreadyThere = true;
  } else {
    const saved = m.to === "account" ? await saveAccountSecret(m.db, m.authSecret, m.ownerId!, { name, value }) : await saveSecret(m.sql, m.authSecret, m.companyId, { name, value }, m.to, { openLink: m.from !== "account" && !!rowAt(m.from)?.open_link });
    if ("error" in saved) return { error: saved.error };
  }
  if (!m.copy) {
    if (m.from === "account") await deleteAccountSecret(m.db, m.ownerId!, name);
    else deleteSecret(m.sql, name, m.from);
  }
  return { name, from: m.from, to: m.to, copied: !!m.copy, alreadyThere };
}

// ---------- Masking ----------

/** What to mask (label -> value): every level's current values (the
 *  company's under their names, an app's as "NAME (app x)", the owner's
 *  account's as "NAME (account)", also when they don't reach this company),
 *  and the values replaced or deleted in the last RETIRED_MASK_DAYS as
 *  "NAME (old)", "NAME (old 2)", "NAME (app x, old)", ... (makeMasker
 *  labels them so). */
export async function maskValues(sql: any, authSecret: string, companyId: string, account: AccountSecrets | null = null): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const have = new Set<string>();
  const add = (label: string, v: string | null) => {
    if (v === null || have.has(v)) return false;
    have.add(v);
    out[label] = v;
    return true;
  };
  const userId = account?.ownerId ?? null;
  for (const r of rowsOf(sql, "SELECT name, value_enc FROM company_secret")) add(String(r.name), await openAt(authSecret, "company", companyId, null, String(r.name), String(r.value_enc)));
  for (const r of rowsOf(sql, "SELECT app, name, value_enc FROM app_secret")) {
    add(`${r.name} (app ${r.app})`, await openAt(authSecret, appLevel(String(r.app)), companyId, null, String(r.name), String(r.value_enc)));
  }
  for (const r of account?.rows || []) add(`${r.name} (account)`, await openAt(authSecret, "account", companyId, userId, r.name, r.value_enc));
  const since = new Date(Date.now() - RETIRED_MASK_DAYS * 86400000).toISOString();
  const count = new Map<string, number>();
  const old = (base: string, v: string | null) => {
    const n = (count.get(base) || 0) + 1;
    const label = base.endsWith(")") ? `${base.slice(0, -1)}, old${n > 1 ? " " + n : ""})` : `${base} (old${n > 1 ? " " + n : ""})`;
    if (add(label, v)) count.set(base, n);
  };
  for (const r of rowsOf(sql, "SELECT name, value_enc, app FROM company_secret_retired WHERE retired_at >= ? ORDER BY retired_at DESC, rowid DESC", since)) {
    const app = String(r.app || "");
    if (app === OLD_OWNER_APP) {
      old(`${r.name} (account)`, await openAt(authSecret, "company", companyId, null, String(r.name), String(r.value_enc)));
      continue;
    }
    old(app ? `${r.name} (app ${app})` : String(r.name), await openAt(authSecret, app ? appLevel(app) : "company", companyId, null, String(r.name), String(r.value_enc)));
  }
  for (const r of account?.retired || []) old(`${r.name} (account)`, await openAt(authSecret, "account", companyId, userId, r.name, r.value_enc));
  // D1 not read: the account values the last good read had, kept in the DO
  if (account?.failed) for (const r of rowsOf(sql, "SELECT name, value_enc FROM account_secret_kept")) old(`${r.name} (account)`, await openAt(authSecret, "company", companyId, null, String(r.name), String(r.value_enc)));
  return out;
}

/** A string that changes when a secret of any level or a retired value
 *  changes (for masker caches). */
export function maskVersion(sql: any, account: AccountSecrets | null = null): string {
  const list = (q: string) => rowsOf(sql, q).map((r) => `${r.k}@${r.at}`).join(",");
  const retired = rowsOf(sql, "SELECT COUNT(*) AS n, MAX(retired_at) AS at FROM company_secret_retired")[0];
  return [
    list("SELECT name AS k, updated_at AS at FROM company_secret ORDER BY name"),
    list("SELECT app || '/' || name AS k, updated_at AS at FROM app_secret ORDER BY app, name"),
    `${retired?.n || 0}@${retired?.at || ""}`,
    account?.version || ""
  ].join("|");
}

// ---------- "Add key" cards ----------
// The company AI asked the founder for a key it needed with a "Needs you"
// card (name and reason, never the value). The AI is gone; cards it left
// still show in pendingApprovals (mcp-apps.ts), point to uploadSecretLink,
// and close when the key is saved. payload._action makes them founder-only.

export const SECRET_REQUEST_KIND = "secret_request";
export const SECRET_REQUEST_ACTION = "add_secret";

const OPEN_REQUESTS = `kind = '${SECRET_REQUEST_KIND}' AND status IN ('pending', 'sending')`;

/** The key was saved: its "Add key" cards (asked for by the company AI
 *  before it stopped) are done, with no value in them. Returns how many,
 *  for the DO's live update. */
export function closeSecretRequests(sql: any, name: string): number {
  try {
    const closed = [...sql.exec(`SELECT id FROM card WHERE ${OPEN_REQUESTS} AND json_extract(payload, '$.name') = ?`, name)] as { id: string }[];
    const now = new Date().toISOString();
    for (const c of closed) {
      sql.exec(`UPDATE card SET status = 'done', decided_at = ?, result = ? WHERE id = ? AND ${OPEN_REQUESTS}`, now, `The founder added ${name}.`, c.id);
    }
    return closed.length;
  } catch (e) {
    console.error("closing key requests failed", String(e).slice(0, 200));
    return 0;
  }
}
