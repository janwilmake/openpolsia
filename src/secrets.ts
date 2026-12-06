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
// Secrets have no host list: instead every
// host a secret was sent to from bash is remembered (company_secret_use, the
// last MAX_SECRET_USES per secret) and shown on the Secrets card, so the
// founder can notice odd use.

import { chatAt } from "./chat-at";
import { b64url, fromB64url } from "./encode";
import { formatCard, pendingCardCount, MAX_PENDING_CARDS, type Card } from "./cards";
import { APP_SETTINGS_FILE } from "./app-runtime";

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

export const MAX_SECRETS = 20;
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
  if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(name)) return "Use 2-64 capital letters, digits and underscores, starting with a letter, e.g. RESEND_KEY.";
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

/** Bash sent these secrets to this host: remember it (newest
 *  MAX_SECRET_USES hosts per secret). Never the value or the path. */
export function recordSecretUse(sql: any, names: string[], host: string, at = new Date().toISOString()) {
  for (const name of new Set(names)) {
    try {
      sql.exec(
        "INSERT INTO company_secret_use (name, host, at) VALUES (?, ?, ?) ON CONFLICT(name, host) DO UPDATE SET at = excluded.at",
        name,
        host.slice(0, 253),
        at
      );
      sql.exec(
        "DELETE FROM company_secret_use WHERE name = ? AND host NOT IN (SELECT host FROM company_secret_use WHERE name = ? ORDER BY at DESC, host LIMIT ?)",
        name,
        name,
        MAX_SECRET_USES
      );
    } catch (e) {
      console.error("secret use not recorded", String(e).slice(0, 200));
    }
  }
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

// ---------- "Add key" cards (requestSecret) ----------
// The AI asks the founder for a key it needs: a "Needs you" card with the
// name, the AI's reason and a password field. The value goes straight from
// the browser to the Secrets endpoint (the same as the Secrets card); it is
// never on the card, in chat, in a task log or in anything the AI gets back.
// Saving the key (from the card or the Secrets card) closes the card.
// payload._action makes it founder-only: the AI can't decide or edit it.

export const SECRET_REQUEST_KIND = "secret_request";
export const SECRET_REQUEST_ACTION = "add_secret";
/** "Add key" cards waiting at once. */
export const MAX_SECRET_REQUESTS = 3;

const OPEN_REQUESTS = `kind = '${SECRET_REQUEST_KIND}' AND status IN ('pending', 'sending')`;

export function requestSecret(
  sql: any,
  slug: string,
  input: { name?: unknown; why?: unknown; replace?: unknown },
  /** The task that asks (it runs again once the key is there); else chat */
  from: { taskId?: string } = {}
): { card: Card; note: string } | { error: string } {
  const name = String(input.name ?? "").trim().toUpperCase();
  const bad = [...sql.exec("SELECT 1 FROM company_secret WHERE name = ?", name)][0] ? secretNameError(name) : newSecretNameError(name);
  if (bad) return { error: bad };
  const why = String(input.why ?? "").trim().slice(0, 300);
  if (!why) return { error: "why is required: one or two lines on what the key is for (which service, what you will do with it)." };
  const exists = !![...sql.exec("SELECT 1 FROM company_secret WHERE name = ?", name)][0];
  if (exists && input.replace !== true) {
    return { error: `${name} already exists: use $${name} in curl, or list it in an app's openpolsia.json. Only if the service rejects it, ask again with replace: true.` };
  }
  if (!exists && ([...sql.exec("SELECT COUNT(*) AS n FROM company_secret")][0] as any).n >= MAX_SECRETS) {
    return { error: `The founder has ${MAX_SECRETS} secrets, the most there can be. Ask them in chat which one to delete first.` };
  }
  const open = [...sql.exec(`SELECT id, payload FROM card WHERE ${OPEN_REQUESTS}`)] as any[];
  const same = open.find((c) => {
    try {
      return JSON.parse(c.payload).name === name;
    } catch {
      return false;
    }
  });
  if (same) return { error: `A card asking for ${name} is already waiting for the founder (${same.id}).` };
  if (open.length >= MAX_SECRET_REQUESTS) return { error: `${MAX_SECRET_REQUESTS} "Add key" cards are already waiting for the founder. Wait until they handle one.` };
  if (pendingCardCount(sql) >= MAX_PENDING_CARDS) {
    return { error: `There are already ${MAX_PENDING_CARDS} cards waiting for the founder. Don't add more until they handle some.` };
  }
  const id = crypto.randomUUID();
  sql.exec(
    "INSERT INTO card (id, kind, title, body, payload, status, origin, created_at) VALUES (?, ?, ?, ?, ?, 'pending', 'operator', ?)",
    id,
    SECRET_REQUEST_KIND,
    `${exists ? "Replace" : "Add"} the key ${name}`,
    why,
    JSON.stringify({ name, ...(exists ? { replace: true } : {}), ...(from.taskId ? { taskId: from.taskId } : {}), _action: SECRET_REQUEST_ACTION }),
    new Date().toISOString()
  );
  return {
    card: formatCard([...sql.exec("SELECT * FROM card WHERE id = ?", id)][0], slug),
    note: `The founder adds the key in their "Needs you" inbox; you never see it. Once listSecrets shows ${name}${exists ? " with a new date" : ""}, $${name} works from the next bash command.${from.taskId ? " This task runs again when the key is added: finish what you can now." : ""} Don't ask for the key in chat.`
  };
}

/** The key was saved: its "Add key" cards are done (no value in them), and
 *  the AI that asked is woken: a task runs again (todo, now; one that is
 *  running now is left alone), a chat gets a short note for its next turn.
 *  Returns what changed, for the DO's live updates and alarm. */
export function closeSecretRequests(sql: any, name: string): { cards: number; tasks: number; chat: boolean } {
  const out = { cards: 0, tasks: 0, chat: false };
  let closed: any[] = [];
  try {
    closed = [...sql.exec(`SELECT id, payload FROM card WHERE ${OPEN_REQUESTS} AND json_extract(payload, '$.name') = ?`, name)];
    if (!closed.length) return out;
    const now = new Date().toISOString();
    for (const c of closed) {
      sql.exec(`UPDATE card SET status = 'done', decided_at = ?, result = ? WHERE id = ? AND ${OPEN_REQUESTS}`, now, `The founder added ${name}.`, c.id);
    }
    out.cards = closed.length;
    for (const c of closed) {
      let taskId = "";
      try {
        taskId = String(JSON.parse(c.payload).taskId || "");
      } catch {}
      if (taskId) {
        const was = [...sql.exec("SELECT status FROM task WHERE id = ?", taskId)][0] as any;
        if (was && was.status !== "in_progress") {
          sql.exec("UPDATE task SET status = 'todo', next_run_at = ?, attempts = 0 WHERE id = ?", now, taskId);
          out.tasks++;
        }
      } else if (!out.chat) {
        sql.exec(
          "INSERT INTO chat_message (id, role, content, created_at) VALUES (?, 'assistant', ?, ?)",
          crypto.randomUUID(),
          `(Note: the founder added the key ${name}. It can be used now as $${name}.)`,
          chatAt(sql)
        );
        out.chat = true;
      }
    }
  } catch (e) {
    console.error("closing key requests failed", String(e).slice(0, 200));
  }
  return out;
}
