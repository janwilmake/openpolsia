// The network of the AI's bash (justBash, see bash-sandbox.ts): every curl
// request goes through the fetch made here. Pure and injectable (no
// bindings), so scripts/bash-test.ts can run it in Node; bash-routes.ts
// wires it to the real world (DNS-over-HTTPS, the company's own apps, the
// images API, D1 caps, the company DO's request log).
//
// Per request (and again for every redirect hop, at most 5, followed here):
// - https on the default port, no user name or password in the URL
// - internal targets first (route): the company's own apps and the images
//   API are answered in-process; other OpenPolsia addresses are blocked or
//   answered as for any visitor (other companies' apps)
// - otherwise a public host name: no IP literals, no private or special
//   names (localhost, *.internal, metadata hosts, ...), no workers.dev, and
//   its DNS answers must all be public addresses (no private, loopback,
//   link-local, CGNAT, multicast or reserved ranges)
// - the company's daily cap (one place per hop)
// - secrets: $NAME in bash is a placeholder; it is replaced with the real
//   value in a request to any public host this guard allows (URL, headers,
//   Basic auth, body), never in one to an internal target (own apps get
//   secrets in their env instead, see apps.ts). A redirect to another host
//   drops the headers that carry a secret (like curl drops Authorization),
//   and isn't followed when the URL or the re-sent body still carries one.
//   Every host a secret went to is reported (onSecretUse) for the founder.
//   A pinned secret (OpenPolsia's own $STRIPE_KEY) is the other way round:
//   only for its one internal route (stripe.openpolsia.com), never public,
//   and made on first use (preparePinned).
// - 15 seconds in total, request body at most 10 MB, response at most 15 MB
// Responses are handed to bash as text (UTF-8) or, for binary types, as a
// "binary string" (one char per byte) that bash-sandbox.ts writes back as
// bytes. Real secret values are masked in everything handed back.

import { onPlatformDomain, onSitesDomain } from "./hosts";

export const NET_LIMITS = {
  timeoutMs: 15_000,
  maxRequestBytes: 10 * 1024 * 1024,
  maxResponseBytes: 15 * 1024 * 1024,
  maxRedirects: 5,
  /** curl calls per bash command */
  perCommand: 25,
  /** Response bytes bash may hold in memory: per command, per run */
  commandResponseBytes: 40 * 1024 * 1024,
  sandboxResponseBytes: 100 * 1024 * 1024
} as const;

/** Requests (hops) per company per UTC day, all bash commands together. */
export const BASH_DAILY_REQUESTS = { free: 50, paid: 500 } as const;

export const PLACEHOLDER_PREFIX = "OPSECRET_";

const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const PRIVATE_TLDS = new Set(["localhost", "local", "internal", "intranet", "lan", "home", "corp", "arpa", "test", "invalid", "onion", "example", "localdomain", "svc", "cluster", "kube", "private"]);
/** Cloud metadata and similar names that are public-looking or bare. */
const METADATA_HOSTS = new Set([
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "instance-data.ec2.internal",
  "metadata.azure.internal",
  "metadata.packet.net",
  "metadata.platformequinix.com",
  "kubernetes.default",
  "kubernetes.default.svc"
]);

// ---------- Addresses ----------

function v4Parts(ip: string): number[] | null {
  const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const p = m.slice(1).map(Number);
  return p.every((n) => n <= 255) ? p : null;
}

function privateV4(p: number[]): boolean {
  const [a, b, c] = p;
  return (
    a === 0 || // "this" network
    a === 10 ||
    (a === 100 && b >= 64 && b <= 127) || // CGNAT
    a === 127 ||
    (a === 169 && b === 254) || // link-local (cloud metadata)
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) || // IETF, TEST-NET-1
    (a === 192 && b === 88 && c === 99) || // 6to4 relay
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224 // multicast, reserved, broadcast
  );
}

/** Expand an IPv6 address into 8 groups, or null. */
function v6Groups(ip: string): number[] | null {
  let s = ip.toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  let tail: number[] = [];
  if (s.includes(".")) {
    const at = s.lastIndexOf(":");
    const p = v4Parts(s.slice(at + 1));
    if (at < 0 || !p) return null;
    tail = [(p[0] << 8) | p[1], (p[2] << 8) | p[3]];
    s = s.slice(0, at + 1);
    if (!s.endsWith("::")) s = s.slice(0, -1);
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const parse = (h: string) => (h ? h.split(":") : []);
  const head = parse(halves[0]);
  const rest = halves.length === 2 ? parse(halves[1]) : [];
  if ([...head, ...rest].some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  const nums = (a: string[]) => a.map((g) => parseInt(g, 16));
  const want = 8 - tail.length;
  let groups: number[];
  if (halves.length === 2) {
    const fill = want - head.length - rest.length;
    if (fill < 1) return null;
    groups = [...nums(head), ...new Array(fill).fill(0), ...nums(rest)];
  } else {
    if (head.length !== want) return null;
    groups = nums(head);
  }
  return [...groups, ...tail];
}

/** True for any address that isn't a normal public unicast address. */
export function isPrivateIp(ip: string): boolean {
  const p4 = v4Parts(ip);
  if (p4) return privateV4(p4);
  const g = v6Groups(ip);
  if (!g) return true; // unparseable: treat as unsafe
  const embedded = (hi: number, lo: number) => privateV4([hi >> 8, hi & 255, lo >> 8, lo & 255]);
  if (g.every((x) => x === 0)) return true; // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return embedded(g[6], g[7]); // ::ffff:a.b.c.d
  // Only global unicast (2000::/3) is public; everything else (::/8 with
  // its compatible forms, NAT64, unique local, link-local, site-local,
  // multicast, discard, ...) is not
  if ((g[0] & 0xe000) !== 0x2000) return true;
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
  if (g[0] === 0x2001 && g[1] < 0x200) return true; // Teredo, benchmarking, ORCHID and other IETF ranges
  if (g[0] === 0x2002) return embedded(g[1], g[2]); // 6to4
  return false;
}

/** Why bash may not fetch this host name (lexically), or null when it may.
 *  OpenPolsia's own addresses are decided by the route first. */
export function hostBlockReason(hostname: string): string | null {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return "no host name";
  if (host.includes(":") || host.startsWith("[")) return "IP addresses aren't allowed";
  if (v4Parts(host)) return "IP addresses aren't allowed";
  const labels = host.split(".");
  if (labels.length < 2) return "use a public host name";
  if (labels.some((l) => !/^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/.test(l) && !/^xn--[a-z0-9-]+$/.test(l))) return "invalid host name";
  const tld = labels[labels.length - 1];
  // The URL parser turns every numeric host (127.1, 0x7f.1, ...) into a dotted IPv4 address
  if (!/^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/.test(tld)) return "IP addresses aren't allowed";
  if (PRIVATE_TLDS.has(tld)) return "private host names aren't allowed";
  if (METADATA_HOSTS.has(host)) return "metadata addresses aren't allowed";
  // Hosts that are made to resolve to any IP address in their name
  if (/(^|\.)(nip\.io|sslip\.io|xip\.io|localtest\.me|lvh\.me)$/.test(host)) return "this host name points to private addresses";
  if (host === "workers.dev" || host.endsWith(".workers.dev")) return "workers.dev addresses aren't allowed";
  if (onPlatformDomain(host) || onSitesDomain(host)) return "this OpenPolsia address isn't reachable from bash";
  return null;
}

// ---------- Binary strings ----------

/** Bodies that are binary, held as strings with one char per byte (what
 *  bash passes around). Remembered by value so the sandbox's file system
 *  writes them back as bytes and the fetch sends them as bytes. */
export class BinaryStrings {
  private items = new Set<string>();
  add(s: string) {
    if (!s) return;
    this.items.add(s);
    // Bounded: the oldest go first
    while (this.items.size > 64) this.items.delete(this.items.values().next().value as string);
  }
  has(s: string): boolean {
    return this.items.has(s);
  }
  /** A multipart body that contains a binary file. */
  containedIn(s: string): boolean {
    for (const b of this.items) if (b.length >= 8 && s.includes(b)) return true;
    return false;
  }
}

export function latin1ToBytes(s: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}
export function bytesToLatin1(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return s;
}
const allLatin1 = (s: string) => !/[^\x00-\xff]/.test(s);

/** Response types handed to bash as text. */
export function isTextType(contentType: string): boolean {
  const t = contentType.toLowerCase().split(";")[0].trim();
  return (
    t.startsWith("text/") ||
    /^application\/(json|.*\+json|xml|.*\+xml|javascript|ecmascript|x-www-form-urlencoded|yaml|x-yaml|toml|graphql|ld\+json|problem\+json|x-ndjson|ndjson)$/.test(t) ||
    t === "image/svg+xml"
  );
}

// ---------- Secrets ----------

export interface SecretRef {
  name: string;
  placeholder: string;
  /** A pinned secret (OpenPolsia's own $STRIPE_KEY): sent only to the
   *  internal route with this label, never to a public host */
  onlyRoute?: string;
  /** Its host, for the error message */
  onlyHost?: string;
}

/** A fresh placeholder for a secret (random per sandbox, so text crafted
 *  elsewhere can't carry it). Only [A-Za-z0-9_]: unchanged by URL, form and
 *  JSON encoding. */
export function makePlaceholder(name: string, suffix: string): string {
  return `${PLACEHOLDER_PREFIX}${name}_${suffix}`;
}

function replaceAll(s: string, find: string, by: string): string {
  return find ? s.split(find).join(by) : s;
}

// ---------- The fetch ----------

/** What bash's curl calls (just-bash's SecureFetch). */
export interface SandboxFetchOptions {
  method?: string;
  headers?: Headers | Record<string, string> | Iterable<[string, string]>;
  body?: string;
  followRedirects?: boolean;
  timeoutMs?: number;
}
export interface SandboxFetchResult {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: string;
  url: string;
}

export type Route =
  | { kind: "public" }
  | { kind: "blocked"; reason: string }
  /** Answered in-process; label for the log: own_app, images, other_app */
  | { kind: "internal"; label: string; handle: (request: Request) => Promise<Response> };

export interface NetLogEntry {
  method: string;
  host: string;
  /** Path without the query; secret placeholders shown as [NAME] */
  path: string;
  status: number | string;
  bytesOut: number;
  bytesIn: number;
  kind: string;
}

/** The secrets as they are now (cheap, read once per curl call): a version
 *  that changes with any change, and the names that still exist. */
export interface SecretState {
  version: string;
  names: string[];
}

/** Which response bodies came from which host, so a saved file can say
 *  where it was downloaded from. Remembered by value, bounded. */
export class ResponseOrigins {
  private items = new Map<string, string>();
  add(body: string, host: string) {
    if (!body) return;
    this.items.delete(body);
    this.items.set(body, host);
    while (this.items.size > 64) this.items.delete(this.items.keys().next().value as string);
  }
  get(body: string): string | undefined {
    return this.items.get(body);
  }
}

export interface GuardDeps {
  /** Decide what a URL is: one of ours (internal), blocked, or public. */
  route: (url: URL) => Promise<Route>;
  /** A public request (redirect: "manual"). */
  publicFetch: (request: Request) => Promise<Response>;
  /** A host name's addresses (A and AAAA); throws when it can't be checked. */
  resolve: (host: string) => Promise<string[]>;
  /** One place of today's cap; false when used up. */
  reserve: () => Promise<boolean>;
  dailyLimit: number;
  log: (entry: NetLogEntry) => void;
  /** The placeholders of this sandbox (made when it started) */
  secrets: SecretRef[];
  /** The secrets now: a deleted secret is refused, a changed value is
   *  loaded again. Without it, `secrets` is taken as is. */
  secretState?: () => SecretState;
  /** The real values (decrypted) of all secrets: loaded before the first
   *  request of a sandbox that has secrets, to fill placeholders and to mask
   *  every answer (an own app may echo a value from its env). */
  secretValues: () => Promise<Record<string, string>>;
  /** What to mask, label -> value, when it is more than the current
   *  values (replaced or deleted ones that may still come back). Loaded
   *  with them. */
  maskValues?: () => Promise<Record<string, string>>;
  /** These secrets are about to be sent to this public host. */
  onSecretUse?: (names: string[], host: string) => void;
  /** Pinned secrets are about to be sent: make sure they exist (made on
   *  first use); the values are loaded again afterwards. */
  preparePinned?: (names: string[]) => Promise<void>;
  binary: BinaryStrings;
  origins?: ResponseOrigins;
  limits?: Partial<typeof NET_LIMITS>;
  now?: () => number;
}

class Blocked extends Error {
  constructor(message: string) {
    super(`Blocked by OpenPolsia: ${message}`);
  }
}

function headerPairs(h: SandboxFetchOptions["headers"]): [string, string][] {
  if (!h) return [];
  if (typeof (h as any)[Symbol.iterator] === "function") return [...(h as Iterable<[string, string]>)].map(([k, v]) => [String(k), String(v)]);
  if (typeof (h as any).forEach === "function") {
    const out: [string, string][] = [];
    (h as Headers).forEach((v, k) => out.push([k, v]));
    return out;
  }
  return Object.entries(h as Record<string, string>).map(([k, v]) => [k, String(v)]);
}

/** Read a body up to max bytes (throws past it). */
export async function readCapped(res: Response | Request, max: number, tooLarge?: () => Error): Promise<Uint8Array<ArrayBuffer>> {
  const fail = tooLarge || (() => new Blocked(`the response is larger than ${Math.round(max / 1024 / 1024)} MB`));
  const declared = Number(res.headers.get("content-length") || 0);
  if (declared > max) {
    res.body?.cancel().catch(() => {});
    throw fail();
  }
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const r = await reader.read();
    if (r.done) break;
    total += r.value.byteLength;
    if (total > max) {
      reader.cancel().catch(() => {});
      throw fail();
    }
    chunks.push(r.value);
  }
  const all = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    all.set(c, off);
    off += c.byteLength;
  }
  return all;
}

function withTimeout<T>(p: Promise<T>, ms: number, onTimeout: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        onTimeout();
        reject(new Error(`no answer within ${Math.round(ms / 1000)} seconds (timeout)`));
      }, Math.max(1, ms));
    })
  ]).finally(() => clearTimeout(timer));
}

// ---------- Masking ----------

const ENTITY: Record<string, string> = { "&": "amp", "<": "lt", ">": "gt", '"': "quot", "'": "apos" };
const reEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");
const hexClass = (h: string) => [...h].map((c) => (/[a-f]/i.test(c) ? `[${c.toLowerCase()}${c.toUpperCase()}]` : c)).join("");

/** One char of a value as it may come back: as is, %-encoded (any case,
 *  "+" for a space), as an HTML entity (decimal, hex, named), or as a JSON
 *  string escape (\u00XX in any case; \/, \" and \\). */
function charPattern(c: string): string {
  const code = c.charCodeAt(0);
  const hex = code.toString(16).padStart(2, "0");
  const alts = [reEscape(c), `%${hexClass(hex)}`, `&#0*${code};`, `&#[xX]0*${hexClass(hex)};`, `\\\\u${hexClass(code.toString(16).padStart(4, "0"))}`];
  if (c === "/" || c === '"' || c === "\\") alts.push(`\\\\${reEscape(c)}`);
  if (c === " ") alts.push("\\+");
  // A "+" that a server decoded as a form space
  if (c === "+") alts.push(" ", "%20");
  if (ENTITY[c]) alts.push(`&${ENTITY[c]};`);
  return `(?:${alts.join("|")})`;
}

/** The parts of a value's base64 (standard and URL alphabet) that don't
 *  depend on what comes before or after it, for each of the 3 alignments. */
function base64Cores(v: string): string[] {
  const out = new Set<string>();
  for (let k = 0; k < 3; k++) {
    const b = btoa("\0".repeat(k) + v).replace(/=+$/, "");
    const start = k === 0 ? 0 : k + 1;
    // The last chars may mix with what follows
    const core = b.slice(start, b.length - 3);
    if (core.length >= 8) {
      out.add(core);
      out.add(core.replace(/\+/g, "-").replace(/\//g, "_"));
    }
  }
  return [...out];
}

/** Replaces a value in all its usual encodings with a label. */
export function makeMasker(values: Record<string, string>): (text: string) => string {
  const rules: { re: RegExp; cores: string[]; label: string }[] = [];
  for (const [name, v] of Object.entries(values)) {
    if (!v || v.length < 4) continue;
    rules.push({ re: new RegExp([...v].map(charPattern).join(""), "g"), cores: base64Cores(v), label: `[secret ${name}]` });
  }
  return (text: string) => {
    if (!text) return text;
    let out = text;
    for (const r of rules) {
      out = out.replace(r.re, r.label);
      for (const c of r.cores) out = replaceAll(out, c, r.label);
    }
    return out;
  };
}

export interface GuardedFetch {
  fetch: (url: string, options?: SandboxFetchOptions) => Promise<SandboxFetchResult>;
  /** Start of a bash command: the per-command counts start again. */
  beginCommand: () => void;
  /** Replace real secret values (once loaded) in text handed to the AI. */
  mask: (text: string) => string;
  requestsThisCommand: () => number;
  /** Answers with a body in this command (their text is untrusted) */
  responsesThisCommand: () => number;
}

export function createGuardedFetch(deps: GuardDeps): GuardedFetch {
  const L = { ...NET_LIMITS, ...(deps.limits || {}) };
  const now = deps.now || Date.now;
  let used = 0;
  let responses = 0;
  let commandBytes = 0;
  let sandboxBytes = 0;
  let values: Record<string, string> | null = null;
  let valuesVersion: string | null = null;
  let masker: (text: string) => string = (t) => t;
  /** Every value ever loaded in this sandbox stays masked */
  const seenValues: Record<string, string> = {};

  const mask = (text: string): string => masker(text);
  const loadValues = async (version: string | null) => {
    if (values && valuesVersion === version) return values;
    values = await deps.secretValues();
    valuesVersion = version;
    let i = 0;
    const toMask = deps.maskValues ? { ...values, ...(await deps.maskValues()) } : values;
    for (const [name, v] of Object.entries(toMask)) {
      if (Object.values(seenValues).includes(v)) continue;
      seenValues[seenValues[name] === undefined ? name : `${name}#${++i}`] = v;
    }
    masker = makeMasker(seenValues);
    return values;
  };
  /** Real values back to placeholders (a redirect that echoes a key). */
  const unmask = (text: string): string => {
    if (!values) return text;
    let out = text;
    for (const s of deps.secrets) {
      const v = values[s.name];
      if (v && v.length >= 4) out = replaceAll(out, v, s.placeholder);
    }
    return out;
  };
  const showPath = (p: string): string => {
    let out = p;
    for (const s of deps.secrets) out = replaceAll(out, s.placeholder, `[${s.name}]`);
    return mask(out).slice(0, 200);
  };

  /** Secrets this text carries; throws on placeholders we don't know. */
  const carried = (texts: string[]): SecretRef[] => {
    const found = new Set<SecretRef>();
    for (const t of texts) {
      if (!t || !t.includes(PLACEHOLDER_PREFIX)) continue;
      let rest = t;
      for (const s of deps.secrets) {
        if (rest.includes(s.placeholder)) {
          found.add(s);
          rest = replaceAll(rest, s.placeholder, "");
        }
      }
      if (rest.includes(PLACEHOLDER_PREFIX)) {
        throw new Blocked(`the request carries an unknown or expired secret placeholder (${PLACEHOLDER_PREFIX}...). Use $NAME of a secret from listSecrets in this command.`);
      }
    }
    return [...found];
  };

  /** Placeholders also hide inside Basic auth (curl -u user:$KEY). */
  const basicDecoded = (v: string): string | null => {
    const m = v.match(/^\s*Basic\s+([A-Za-z0-9+/=]+)\s*$/i);
    if (!m) return null;
    try {
      return atob(m[1]);
    } catch {
      return null;
    }
  };

  /** Does a secret still exist? (Without secretState: yes.) */
  const stillThere = (s: SecretRef, state: SecretState | null): boolean => !state || state.names.includes(s.name);
  /** A header that carries a secret (also inside Basic auth). */
  const carriesSecret = ([k, v]: [string, string]): boolean => (k + ":" + v + ":" + (basicDecoded(v) || "")).includes(PLACEHOLDER_PREFIX);

  const resultOf = (res: Response, text: string, url: string): SandboxFetchResult => {
    const outHeaders: Record<string, string> = Object.create(null);
    res.headers.forEach((v, k) => {
      outHeaders[k.toLowerCase()] = mask(v);
    });
    return { status: res.status, statusText: res.statusText || "", headers: outHeaders, body: text, url: mask(url) };
  };

  async function fetchOnce(rawUrl: string, options: SandboxFetchOptions = {}): Promise<SandboxFetchResult> {
    used++;
    if (used > L.perCommand) throw new Blocked(`at most ${L.perCommand} requests per bash command`);
    let method = String(options.method || "GET").toUpperCase();
    if (!METHODS.has(method)) throw new Blocked(`HTTP method ${method} isn't allowed`);
    const deadline = now() + Math.min(L.timeoutMs, options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : L.timeoutMs);

    let body = options.body;
    if (body !== undefined && body !== null && typeof body !== "string") body = String(body);
    if (method === "GET" || method === "HEAD") body = undefined;
    if (body && /^@[^\s]+$/.test(body)) {
      throw new Blocked(`"${body.slice(0, 80)}" would be sent as text: to upload a file use -T <file> (or -F 'file=@<file>'); -d and --data-binary don't read files here`);
    }
    const binaryBody = !!body && (deps.binary.has(body) || deps.binary.containedIn(body));
    if (body && binaryBody && !allLatin1(body)) throw new Blocked("the request body mixes binary data with non-Latin text");
    let headers = headerPairs(options.headers);
    let current = rawUrl;
    let hops = 0;
    let state: SecretState | null = deps.secretState ? deps.secretState() : null;
    const anySecrets = deps.secrets.length > 0 || !!state?.names.length;

    for (;;) {
      let u: URL;
      try {
        u = new URL(current);
      } catch {
        throw new Blocked(`invalid URL ${JSON.stringify(mask(current).slice(0, 200))}`);
      }
      if (u.protocol !== "https:") throw new Blocked("only https:// URLs are allowed");
      if (u.port && u.port !== "443") throw new Blocked("only the default https port is allowed");
      if (u.username || u.password) throw new Blocked("URLs with a user name or password aren't allowed (use -u, or a header)");
      const host = u.hostname.toLowerCase().replace(/\.$/, "");
      if (host.toUpperCase().includes(PLACEHOLDER_PREFIX)) throw new Blocked("a secret can't be part of a host name");
      const entry: NetLogEntry = { method, host, path: showPath(u.pathname), status: "blocked", bytesOut: 0, bytesIn: 0, kind: "public" };
      const fail = (status: string, e: Error): never => {
        entry.status = status;
        deps.log(entry);
        throw e;
      };

      // Where does it go?
      let route: Route;
      try {
        route = await deps.route(u);
      } catch (e) {
        fail("error", new Blocked(`couldn't check this address (${String((e as Error)?.message || e).slice(0, 120)})`));
        throw e;
      }
      entry.kind = route.kind === "internal" ? route.label : route.kind;
      if (route.kind === "blocked") fail("blocked", new Blocked(route.reason));
      if (route.kind === "public") {
        const why = hostBlockReason(host);
        if (why) fail("blocked", new Blocked(why));
        let ips: string[];
        try {
          ips = await deps.resolve(host);
        } catch (e) {
          fail("blocked", new Blocked(`couldn't resolve ${host} (${String((e as Error)?.message || e).slice(0, 120)})`));
          throw e;
        }
        if (!ips.length) fail("blocked", new Blocked(`${host} has no address`));
        const bad = ips.find(isPrivateIp);
        if (bad) fail("blocked", new Blocked(`${host} points to a private or special address (${bad})`));
      }

      // Secrets: to any public host (the checks above passed), never to
      // internal targets
      const basic = headers.map(([, v]) => basicDecoded(v)).filter((v): v is string => !!v);
      let sent: SecretRef[] = [];
      try {
        sent = carried([current, ...headers.map(([k, v]) => k + ":" + v), ...basic, body || ""]);
      } catch (e) {
        fail("blocked_secret", e as Error);
      }
      for (const s of sent) {
        if (!stillThere(s, state)) fail("blocked_secret", new Blocked(`the secret ${s.name} was deleted; use listSecrets`));
        if (s.onlyRoute) {
          if (route.kind !== "internal" || route.label !== s.onlyRoute) fail("blocked_secret", new Blocked(`$${s.name} only works with ${s.onlyHost || "its own address"}`));
        } else if (route.kind !== "public") {
          fail(
            "blocked_secret",
            new Blocked(`secrets are only sent to public https hosts, not to ${host}. An app of this company gets a secret in its env when apps/<app>/openpolsia.json lists it`)
          );
        }
      }

      if (!(await deps.reserve())) {
        fail("daily_limit", new Blocked(`the daily limit of ${deps.dailyLimit} bash requests is reached; try again tomorrow`));
      }

      // Pinned secrets are made on first use; then the values are loaded again
      const pinned = sent.filter((s) => s.onlyRoute);
      if (pinned.length && deps.preparePinned) {
        try {
          await deps.preparePinned(pinned.map((s) => s.name));
        } catch (e) {
          fail("blocked_secret", new Blocked(`$${pinned[0].name} isn't available right now (${mask(String((e as Error)?.message || e)).slice(0, 160)})`));
        }
        if (deps.secretState) state = deps.secretState();
      }

      // The values: to fill placeholders, and loaded before any answer comes
      // back so it is masked
      const v = anySecrets ? await loadValues(state ? state.version : null) : {};
      // Put the real values in
      let realUrl = current;
      let realHeaders = headers;
      let realBody = body;
      if (sent.length) {
        const fill = (t: string) => {
          let out = t;
          for (const s of sent) {
            if (v[s.name] === undefined) fail("blocked_secret", new Blocked(`the secret ${s.name} was deleted; use listSecrets`));
            out = replaceAll(out, s.placeholder, v[s.name]);
          }
          return out;
        };
        realUrl = fill(current);
        realHeaders = headers.map(([k, val]) => {
          const dec = basicDecoded(val);
          if (dec && dec.includes(PLACEHOLDER_PREFIX)) return [k, `Basic ${btoa(fill(dec))}`];
          return [k, fill(val)];
        });
        // Values are printable ASCII (secrets.ts), so a binary body stays bytes
        if (realBody) realBody = fill(realBody);
      }
      let bodyBytes: Uint8Array<ArrayBuffer> | undefined;
      if (realBody) {
        bodyBytes = binaryBody ? latin1ToBytes(realBody) : new TextEncoder().encode(realBody);
        if (bodyBytes.byteLength > L.maxRequestBytes) fail("too_large", new Blocked(`the request body is larger than ${L.maxRequestBytes / 1024 / 1024} MB`));
      }
      entry.bytesOut = bodyBytes?.byteLength || 0;

      const h = new Headers();
      for (const [k, val] of realHeaders) {
        try {
          h.append(k, val);
        } catch {
          fail("blocked", new Blocked(`invalid header ${JSON.stringify(k.slice(0, 40))}`));
        }
      }
      if (!h.has("user-agent")) h.set("user-agent", "OpenPolsia-bash/1.0 (+https://openpolsia.com)");
      const publicSent = sent.filter((s) => !s.onlyRoute);
      if (publicSent.length) {
        try {
          deps.onSecretUse?.(publicSent.map((s) => s.name), host);
        } catch {}
      }
      const controller = new AbortController();
      const remaining = deadline - now();
      if (remaining <= 0) fail("timeout", new Blocked("no answer within the time limit (timeout)"));
      let res: Response;
      try {
        const req = new Request(realUrl, { method, headers: h, body: bodyBytes, redirect: "manual", signal: controller.signal });
        res = await withTimeout(route.kind === "internal" ? route.handle(req) : deps.publicFetch(req), remaining, () => controller.abort());
      } catch (e) {
        if (e instanceof Blocked) fail("blocked", e);
        const msg = String((e as Error)?.message || e);
        // Masked whole, then cut (a key across the cut stays masked)
        fail(/timeout/i.test(msg) ? "timeout" : "error", new Error(mask(`request to ${host} failed: ${msg}`).slice(0, 300)));
        throw e;
      }
      entry.status = res.status;
      // Anything that came back (a status, headers, a body) is from outside
      responses++;

      const location = res.headers.get("location");
      if ([301, 302, 303, 307, 308].includes(res.status) && location && options.followRedirects !== false) {
        let next: URL | null = null;
        try {
          // Against the URL with placeholders, and a key the server echoes
          // in the Location goes back to its placeholder
          next = new URL(unmask(location), current);
        } catch {}
        if (!next) throw new Blocked("the redirect points to an invalid URL");
        // What the next hop would send
        let nextMethod = method;
        let nextBody = body;
        let nextHeaders = headers;
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
          nextMethod = method === "HEAD" ? "HEAD" : "GET";
          nextBody = undefined;
          nextHeaders = nextHeaders.filter(([k]) => !/^content-(type|length)$/i.test(k));
        }
        // To another host: like curl, no credentials, and no header that
        // carries a secret. A secret still in the URL (echoed by the server)
        // or in a body sent again (307, 308) stops here: the 3xx comes back
        // unfollowed, masked, without its body
        if (next.host !== u.host) {
          nextHeaders = nextHeaders.filter((p) => !/^(authorization|cookie|proxy-authorization)$/i.test(p[0]) && !carriesSecret(p));
          // (a value in another encoding than unmask knows counts too)
          if (next.href.includes(PLACEHOLDER_PREFIX) || mask(next.href) !== next.href || (nextBody || "").includes(PLACEHOLDER_PREFIX)) {
            res.body?.cancel().catch(() => {});
            entry.status = `${res.status}_not_followed`;
            deps.log(entry);
            const out = resultOf(res, "", current);
            out.headers["x-openpolsia-note"] = "redirect not followed: it leads to another host and the URL or body would carry a secret there";
            return out;
          }
        }
        res.body?.cancel().catch(() => {});
        deps.log(entry);
        hops++;
        if (hops > L.maxRedirects) throw new Blocked(`more than ${L.maxRedirects} redirects`);
        method = nextMethod;
        body = nextBody;
        headers = nextHeaders;
        current = next.href;
        continue;
      }

      let bytes: Uint8Array;
      try {
        const leftCommand = L.commandResponseBytes - commandBytes;
        const leftRun = L.sandboxResponseBytes - sandboxBytes;
        const budget = Math.min(L.maxResponseBytes, leftCommand, leftRun);
        const mb = (n: number) => `${Math.round(n / 1024 / 1024)} MB`;
        const budgetError = () =>
          new Blocked(
            budget === L.maxResponseBytes
              ? `the response is larger than ${mb(L.maxResponseBytes)}`
              : leftRun < leftCommand
                ? `this run's download budget of ${mb(L.sandboxResponseBytes)} is used up`
                : `this command's download budget of ${mb(L.commandResponseBytes)} is used up; save what you have and continue in another command`
          );
        if (budget <= 0) {
          res.body?.cancel().catch(() => {});
          fail("too_large", budgetError());
        }
        bytes = method === "HEAD" ? new Uint8Array(0) : await withTimeout(readCapped(res, budget, budgetError), Math.max(1, deadline - now()), () => controller.abort());
      } catch (e) {
        entry.status = e instanceof Blocked ? "too_large" : "error";
        deps.log(entry);
        throw e instanceof Blocked ? e : new Error(mask(`reading the answer of ${host} failed: ${String((e as Error)?.message || e)}`).slice(0, 300));
      }
      commandBytes += bytes.byteLength;
      sandboxBytes += bytes.byteLength;
      entry.bytesIn = bytes.byteLength;
      deps.log(entry);

      const type = res.headers.get("content-type") || "";
      let text: string;
      if (isTextType(type)) text = mask(new TextDecoder().decode(bytes));
      else {
        let decoded: string | null = null;
        if (!type) {
          try {
            decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
          } catch {}
        }
        if (decoded !== null) text = mask(decoded);
        else {
          text = mask(bytesToLatin1(bytes));
          deps.binary.add(text);
        }
      }
      deps.origins?.add(text, host);
      return resultOf(res, text, current);
    }
  }

  return {
    fetch: fetchOnce,
    beginCommand: () => {
      used = 0;
      responses = 0;
      commandBytes = 0;
    },
    mask,
    requestsThisCommand: () => used,
    responsesThisCommand: () => responses
  };
}

// ---------- DNS over HTTPS ----------

/** A and AAAA answers for a host from a DNS-over-HTTPS resolver (JSON API).
 *  Throws when the host doesn't exist or the resolver can't be reached. */
export async function resolveDoh(host: string, fetchFn: typeof fetch = fetch): Promise<string[]> {
  const ask = async (type: "A" | "AAAA") => {
    const res = await fetchFn(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`, {
      headers: { accept: "application/dns-json" },
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) throw new Error(`DNS check failed (${res.status})`);
    const j = (await res.json()) as { Status?: number; Answer?: { type: number; data: string }[] };
    if (j.Status === 3) throw new Error("host not found");
    if (j.Status && j.Status !== 0) throw new Error(`DNS check failed (status ${j.Status})`);
    return (j.Answer || []).filter((a) => a.type === (type === "A" ? 1 : 28)).map((a) => String(a.data));
  };
  const [a, aaaa] = await Promise.all([ask("A"), ask("AAAA").catch(() => [] as string[])]);
  const all = [...a, ...aaaa];
  if (!all.length) throw new Error("host not found");
  return all;
}

// ---------- Requests to apps ----------

/** Headers a bash request may not set when it goes to an app: the network
 *  facts (client address, Cloudflare's own) that apps and analytics trust,
 *  and OpenPolsia's internal ones. */
const SPOOFABLE = /^(cf-|x-forwarded-|x-real-ip$|true-client-ip$|forwarded$|x-client-ip$|x-cluster-client-ip$|fastly-client-ip$|x-app-|x-openpolsia-)/i;

/** A fixed address per company for its bash requests to apps: in the IPv6
 *  documentation range (2001:db8::/32, never a real visitor), with the
 *  company in the /64 (visitor hashes and per-IP limits use the /64). */
export async function bashClientIp(companyId: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`openpolsia-bash|${companyId}`)));
  const g = (i: number) => ((d[i] << 8) | d[i + 1]).toString(16);
  return `2001:db8:${g(0)}:${g(2)}::b`;
}

/** A bash request as an app sees it: no spoofed network headers, and the
 *  company's fixed address as cf-connecting-ip. */
export function forAppRequest(req: Request, clientIp: string): Request {
  const headers = new Headers();
  req.headers.forEach((v, k) => {
    if (!SPOOFABLE.test(k)) headers.append(k, v);
  });
  headers.set("cf-connecting-ip", clientIp);
  // duplex: needed for a streamed body outside workerd (Node, the tests)
  return new Request(req.url, { method: req.method, headers, body: req.body, redirect: "manual", signal: req.signal, ...(req.body ? { duplex: "half" } : {}) } as RequestInit);
}

