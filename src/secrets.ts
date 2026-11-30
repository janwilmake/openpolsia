// Company secrets: API keys the founder adds on the dashboard (Secrets
// card) so the AI can use an outside service from bash, e.g. REMOVEBG_KEY
// for api.remove.bg. Stored in the company DO, AES-GCM encrypted with a key
// derived (HKDF) from BETTER_AUTH_SECRET, the same pattern as the Cloudflare
// token in domain-cloudflare.ts; the company id and the name are bound to
// the ciphertext (additional data), so a value can't be moved to another
// company or name.
//
// Nobody reads a value back: not the browser (it sees "set on <date>"), not
// the AI (listSecrets gives names and hosts; in bash $NAME is a placeholder
// that net-guard.ts replaces only in requests to the secret's hosts), not
// the admin API. Only the bash fetch decrypts, at the moment a request needs
// the value.

import { hostBlockReason } from "./net-guard";

export const SECRET_TABLE_SQL = `CREATE TABLE IF NOT EXISTS company_secret (
  name TEXT PRIMARY KEY,
  value_enc TEXT NOT NULL,
  hosts TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`;

export const MAX_SECRETS = 20;
export const MAX_SECRET_VALUE = 4096;
export const MAX_SECRET_HOSTS = 5;

/** Shell variables a secret can't replace. */
const RESERVED = new Set([
  "HOME", "PATH", "PWD", "OLDPWD", "IFS", "SHELL", "USER", "LOGNAME", "HOSTNAME", "HOSTTYPE", "OSTYPE", "MACHTYPE",
  "SHELLOPTS", "BASHOPTS", "OPTIND", "OPTARG", "OPTERR", "PS1", "PS2", "PS3", "PS4", "UID", "EUID", "PPID", "RANDOM",
  "LINENO", "SECONDS", "TERM", "LANG", "TMPDIR", "TZ", "PIPESTATUS", "FUNCNAME", "GROUPS", "REPLY", "COLUMNS", "LINES"
]);

export interface SecretInfo {
  name: string;
  hosts: string[];
  setAt: string;
}

export function secretNameError(name: string): string | null {
  if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(name)) return "Use 2-64 capital letters, digits and underscores, starting with a letter, e.g. REMOVEBG_KEY.";
  if (RESERVED.has(name) || name.startsWith("BASH") || name.startsWith("OPSECRET")) return `${name} is a name the shell uses itself; pick another name.`;
  return null;
}

/** "https://api.remove.bg/v1, api.example.com" -> ["api.remove.bg", "api.example.com"]. */
export function parseSecretHosts(input: unknown): { hosts: string[] } | { error: string } {
  const raw = Array.isArray(input) ? input.map(String) : String(input ?? "").split(/[\s,;]+/);
  const hosts: string[] = [];
  for (const item of raw) {
    let h = item.trim().toLowerCase();
    if (!h) continue;
    h = h.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/[/?#].*$/, "").replace(/:443$/, "").replace(/\.$/, "");
    if (h.includes(":")) return { error: `${item.trim()}: give a host name without a port, e.g. api.remove.bg` };
    if (h.startsWith("*.")) return { error: `${item.trim()}: wildcards aren't allowed; list each host, e.g. api.remove.bg` };
    const why = hostBlockReason(h);
    if (why) return { error: `${item.trim()}: ${why}.` };
    if (!hosts.includes(h)) hosts.push(h);
  }
  if (!hosts.length) return { error: "Give the host the key may be sent to, e.g. api.remove.bg." };
  if (hosts.length > MAX_SECRET_HOSTS) return { error: `At most ${MAX_SECRET_HOSTS} hosts per secret.` };
  return { hosts };
}

// ---------- Encryption ----------

const enc = new TextEncoder();
function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function fromB64url(s: string): Uint8Array<ArrayBuffer> {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}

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

async function seal(authSecret: string, companyId: string, name: string, value: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad(companyId, name) }, await secretKey(authSecret), enc.encode(value))
  );
  return "v1." + b64url(iv) + "." + b64url(ct);
}
async function open(authSecret: string, companyId: string, name: string, sealed: string): Promise<string | null> {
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

export function listSecrets(sql: any): SecretInfo[] {
  return ([...sql.exec("SELECT name, hosts, updated_at FROM company_secret ORDER BY name")] as any[]).map((r) => ({
    name: String(r.name),
    hosts: (() => {
      try {
        return JSON.parse(r.hosts) as string[];
      } catch {
        return [];
      }
    })(),
    setAt: String(r.updated_at)
  }));
}

export async function saveSecret(
  sql: any,
  authSecret: string,
  companyId: string,
  input: { name?: unknown; value?: unknown; hosts?: unknown }
): Promise<{ secret: SecretInfo } | { error: string }> {
  const name = String(input.name ?? "").trim().toUpperCase();
  const bad = secretNameError(name);
  if (bad) return { error: bad };
  const value = typeof input.value === "string" ? input.value.trim() : "";
  if (!value) return { error: "Paste the key's value." };
  if (value.length > MAX_SECRET_VALUE) return { error: `A value can be at most ${MAX_SECRET_VALUE} characters.` };
  if (!/^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(value)) return { error: "The value can only have printable ASCII characters (letters, digits, symbols), no line breaks." };
  if (value.length < 4) return { error: "That value is too short to be a key." };
  const hosts = parseSecretHosts(input.hosts);
  if ("error" in hosts) return hosts;
  if (!authSecret) return { error: "Secrets aren't available right now." };
  const exists = [...sql.exec("SELECT 1 FROM company_secret WHERE name = ?", name)][0];
  if (!exists) {
    const n = ([...sql.exec("SELECT COUNT(*) AS n FROM company_secret")][0] as any).n as number;
    if (n >= MAX_SECRETS) return { error: `At most ${MAX_SECRETS} secrets per company. Delete one first.` };
  }
  const now = new Date().toISOString();
  const sealed = await seal(authSecret, companyId, name, value);
  sql.exec(
    `INSERT INTO company_secret (name, value_enc, hosts, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET value_enc = excluded.value_enc, hosts = excluded.hosts, updated_at = excluded.updated_at`,
    name,
    sealed,
    JSON.stringify(hosts.hosts),
    now,
    now
  );
  return { secret: { name, hosts: hosts.hosts, setAt: now } };
}

export function deleteSecret(sql: any, name: string): boolean {
  const had = !![...sql.exec("SELECT 1 FROM company_secret WHERE name = ?", name)][0];
  sql.exec("DELETE FROM company_secret WHERE name = ?", name);
  return had;
}

/** The real values (for the bash fetch only). A value that can't be
 *  decrypted (the worker secret changed) is left out. */
export async function secretValues(sql: any, authSecret: string, companyId: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const r of [...sql.exec("SELECT name, value_enc FROM company_secret")] as any[]) {
    const v = await open(authSecret, companyId, String(r.name), String(r.value_enc));
    if (v !== null) out[String(r.name)] = v;
  }
  return out;
}
