// Company secrets: API keys the founder adds on the dashboard (Secrets
// card, or the "Add key" card the AI asks for with requestSecret), e.g.
// RESEND_KEY. Stored in the company DO, AES-GCM encrypted with a key derived
// (HKDF) from BETTER_AUTH_SECRET, the same pattern as the Cloudflare token in
// domain-cloudflare.ts; the company id and the name are bound to the
// ciphertext (additional data), so a value can't be moved to another company
// or name.
//
// Nobody reads a value back: not the browser (it sees "set on <date>" and
// where the key was sent lately), not the AI (listSecrets gives names; in
// bash $NAME is a placeholder that net-guard.ts fills in only inside a curl
// request to a public https host, and masks wherever the value comes back),
// not the admin API. The value is decrypted only by the bash fetch (when a
// request needs it, and to mask answers) and for a worker app that lists the
// name in apps/<app>/openpolsia.json (its env, see apps.ts).
//
// Secrets have no host list. The hosts the company AI's bash sent a secret
// to were remembered (company_secret_use, the last MAX_SECRET_USES per
// secret); nothing adds to it since the AI is gone.

import { b64url, fromB64url } from "./encode";
import { APP_SETTINGS_FILE } from "../capabilities/hosting/app-runtime";

export const SECRET_TABLE_SQL = `CREATE TABLE IF NOT EXISTS company_secret (
  name TEXT PRIMARY KEY,
  value_enc TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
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
  retired_at TEXT NOT NULL
)`;

/** Not a plan limit: a bound so one company's secret table stays small
 *  (each value at most MAX_SECRET_VALUE). */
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

export interface SecretInfo {
  name: string;
  setAt: string;
  /** Hosts bash sent it to lately, newest first */
  usedWith: SecretUse[];
  /** Apps whose preview or live version gets it (openpolsia.json) */
  apps: string[];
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

// ---------- Storage (the company DO's SQLite) ----------


/** Which apps get which secret: the apps' current versions (preview and
 *  live) with a settings file. Without app tables (tests): none. */
function appsBySecret(sql: any): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let rows: any[] = [];
  try {
    rows = [...sql.exec(
      `SELECT a.name AS app, f.content AS content FROM app a
       JOIN app_version v ON v.id IN (a.preview_version, a.production_version)
       JOIN app_file f ON f.version_id = COALESCE(v.source_version, v.id) AND f.path = ?`,
      APP_SETTINGS_FILE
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
    for (const n of names) {
      const list = out.get(String(n)) || [];
      if (!list.includes(String(r.app))) list.push(String(r.app));
      out.set(String(n), list);
    }
  }
  return out;
}

export function listSecrets(sql: any): SecretInfo[] {
  const uses = new Map<string, SecretUse[]>();
  for (const u of [...sql.exec("SELECT name, host, at FROM company_secret_use ORDER BY at DESC")] as any[]) {
    const list = uses.get(String(u.name)) || [];
    list.push({ host: String(u.host), at: String(u.at) });
    uses.set(String(u.name), list);
  }
  const apps = appsBySecret(sql);
  return ([...sql.exec("SELECT name, updated_at FROM company_secret ORDER BY name")] as any[]).map((r) => ({
    name: String(r.name),
    setAt: String(r.updated_at),
    usedWith: (uses.get(String(r.name)) || []).slice(0, MAX_SECRET_USES),
    apps: apps.get(String(r.name)) || []
  }));
}

/** The names of the secrets that exist now. */
export function secretNames(sql: any): string[] {
  return ([...sql.exec("SELECT name FROM company_secret ORDER BY name")] as any[]).map((r) => String(r.name));
}

/** A string that changes whenever one of these secrets (all, without
 *  names) is added, replaced or deleted. Cheap: no decryption. */
export function secretsVersion(sql: any, names?: string[]): string {
  const rows = ([...sql.exec("SELECT name, updated_at FROM company_secret ORDER BY name")] as any[]).filter(
    (r) => !names || names.includes(String(r.name))
  );
  return rows.map((r) => `${r.name}@${r.updated_at}`).join(",");
}

/** Why this (trimmed) value can't be a secret, or null. Never repeats the
 *  value. */
export function secretValueError(value: string): string | null {
  if (!value) return "Paste the key's value.";
  if (value.length > MAX_SECRET_VALUE) return `A value can be at most ${MAX_SECRET_VALUE} characters.`;
  if (!/^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(value)) return "The value can only have printable ASCII characters (letters, digits, symbols), no line breaks.";
  if (value.length < 4) return "That value is too short to be a key.";
  return null;
}

export async function saveSecret(
  sql: any,
  authSecret: string,
  companyId: string,
  input: { name?: unknown; value?: unknown }
): Promise<{ secret: { name: string; setAt: string } } | { error: string }> {
  const name = String(input.name ?? "").trim().toUpperCase();
  const bad = [...sql.exec("SELECT 1 FROM company_secret WHERE name = ?", name)][0] ? secretNameError(name) : newSecretNameError(name);
  if (bad) return { error: bad };
  const value = typeof input.value === "string" ? input.value.trim() : "";
  const badValue = secretValueError(value);
  if (badValue) return { error: badValue };
  if (!authSecret) return { error: "Secrets aren't available right now." };
  // Sealed first: from the count check to the INSERT nothing awaits, so
  // two saves at once can't pass MAX_SECRETS
  const sealed = await seal(authSecret, companyId, name, value);
  const exists = [...sql.exec("SELECT 1 FROM company_secret WHERE name = ?", name)][0];
  if (!exists) {
    const n = ([...sql.exec("SELECT COUNT(*) AS n FROM company_secret")][0] as any).n as number;
    if (n >= MAX_SECRETS) return { error: `At most ${MAX_SECRETS} secrets per company. Delete one first.` };
  }
  const now = new Date().toISOString();
  if (exists) retire(sql, name, now);
  sql.exec(
    `INSERT INTO company_secret (name, value_enc, created_at, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET value_enc = excluded.value_enc, updated_at = excluded.updated_at`,
    name,
    sealed,
    now,
    now
  );
  // A new key: where the old one went is no longer about this one
  sql.exec("DELETE FROM company_secret_use WHERE name = ?", name);
  return { secret: { name, setAt: now } };
}

/** Keep the current (encrypted) value of a secret that is replaced or
 *  deleted, so it stays masked for RETIRED_MASK_DAYS; old ones go. */
function retire(sql: any, name: string, now: string) {
  sql.exec("INSERT INTO company_secret_retired (name, value_enc, retired_at) SELECT name, value_enc, ? FROM company_secret WHERE name = ?", now, name);
  sql.exec("DELETE FROM company_secret_retired WHERE retired_at < ?", new Date(Date.parse(now) - RETIRED_MASK_DAYS * 86400000).toISOString());
  sql.exec(
    "DELETE FROM company_secret_retired WHERE name = ? AND rowid NOT IN (SELECT rowid FROM company_secret_retired WHERE name = ? ORDER BY retired_at DESC, rowid DESC LIMIT ?)",
    name,
    name,
    RETIRED_PER_NAME
  );
}

export function deleteSecret(sql: any, name: string): boolean {
  const had = !![...sql.exec("SELECT 1 FROM company_secret WHERE name = ?", name)][0];
  if (had) retire(sql, name, new Date().toISOString());
  sql.exec("DELETE FROM company_secret WHERE name = ?", name);
  sql.exec("DELETE FROM company_secret_use WHERE name = ?", name);
  return had;
}

/** The real values (for the bash fetch and worker apps only), all or the
 *  given names. A value that can't be decrypted (the worker secret changed)
 *  is left out. */
export async function secretValues(sql: any, authSecret: string, companyId: string, names?: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const r of [...sql.exec("SELECT name, value_enc FROM company_secret")] as any[]) {
    if (names && !names.includes(String(r.name))) continue;
    const v = await open(authSecret, companyId, String(r.name), String(r.value_enc));
    if (v !== null) out[String(r.name)] = v;
  }
  return out;
}

/** What to mask (label -> value): the current values under their names,
 *  and the values replaced or deleted in the last RETIRED_MASK_DAYS as
 *  "NAME (old)", "NAME (old 2)", ... (makeMasker labels them so). */
export async function maskValues(sql: any, authSecret: string, companyId: string): Promise<Record<string, string>> {
  const out = await secretValues(sql, authSecret, companyId);
  const since = new Date(Date.now() - RETIRED_MASK_DAYS * 86400000).toISOString();
  let rows: any[] = [];
  try {
    rows = [...sql.exec("SELECT name, value_enc FROM company_secret_retired WHERE retired_at >= ? ORDER BY retired_at DESC, rowid DESC", since)];
  } catch {
    return out;
  }
  const have = new Set(Object.values(out));
  const count = new Map<string, number>();
  for (const r of rows) {
    const v = await open(authSecret, companyId, String(r.name), String(r.value_enc));
    if (v === null || have.has(v)) continue;
    have.add(v);
    const n = (count.get(String(r.name)) || 0) + 1;
    count.set(String(r.name), n);
    out[`${r.name} (old${n > 1 ? " " + n : ""})`] = v;
  }
  return out;
}

/** A string that changes when a secret or a retired value changes (for
 *  masker caches). */
export function maskVersion(sql: any): string {
  let retired = "";
  try {
    retired = String(([...sql.exec("SELECT COUNT(*) AS n, MAX(retired_at) AS at FROM company_secret_retired")][0] as any)?.at || "");
  } catch {}
  return `${secretsVersion(sql)}|${retired}`;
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
