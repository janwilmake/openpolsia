// Traffic rules of an app: "block" in its openpolsia.json, set by the
// founder's AI, so bot traffic that costs the founder money stops at our
// edge. Apps are custom hostnames on our zone, so Cloudflare's own WAF rules
// would be one list for every company: the rules run here instead
// (app-edge.ts), right after the app's record is known and before anything
// else: no app code, database or Durable Object of the app runs for a
// blocked request. It gets a 403 with a line of text.
//
//   "block": [
//     {"userAgent": "Go-http-client/2.0", "header": "x-tt-env", "value": "prod"},
//     {"country": "CN", "path": "/mcp"},
//     {"ip": "203.0.113.0/24"}
//   ]
//
// A rule has one or more of: header (its name, any case; present, or with
// "value" exactly that value), userAgent (exactly), userAgentContains (a
// piece of it, any case), country (ISO 3166-1 alpha-2, request.cf.country),
// path (the start of the path, both normalized: normalPath; "/api" also
// blocks "/apidocs": for bots, not access control), ip (an address or a
// CIDR range, IPv4 or IPv6). All of a rule must match; any rule blocks.
// Every field maps to a Cloudflare rule expression, so the same rules can
// later run in our zone's WAF before the Worker (TODO.md). Checked at deploy (parseBlock),
// stored with the version (app-config.ts AppConfig.block) and carried in the
// record (app-serve.ts RecordVersion.block), so the preview and the live
// version each have their own, on every address of the app.
//
// Metering: a blocked request is one Workers request with no app CPU, the
// same as a file or the budget page: requests 1 and EDGE_CPU_MS. It doesn't
// count toward the daily visit limit, makes no analytics hit and no log
// line, and 1 in BLOCKED_VISIT_SAMPLE is noted as a visit (app-visits.ts).
// Its count per rule and day goes to the company DO with the edge's batch
// (EdgeReport.blocked) and shows in appLogs. testApp serves in the company
// DO, without the rules. Rules that can't be read never stop the app: the
// edge logs it and serves the request.

/** At most this many rules per app */
export const MAX_BLOCK_RULES = 50;
/** All rules together, as JSON (UTF-8), at most this many bytes */
export const MAX_BLOCK_BYTES = 8 * 1024;
/** The longest text of a rule (a user agent, a value, a path) */
const MAX_TEXT = 500;
const FIELDS = ["header", "value", "userAgent", "userAgentContains", "country", "path", "ip"] as const;

/** One rule as stored: texts trimmed (a header's value comes trimmed),
 *  header and userAgentContains lowercased, country uppercased, path
 *  normalized (normalPath), ip in its canonical form. */
export interface BlockRule {
  header?: string;
  value?: string;
  userAgent?: string;
  userAgentContains?: string;
  country?: string;
  path?: string;
  ip?: string;
}

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,100}$/;

/** ISO 3166-1 alpha-2, and what Cloudflare adds: XK (Kosovo), T1 (Tor), XX (unknown).
 *  Made when a deploy first checks a rule: an app's door never does. */
let countries: Set<string> | undefined;
const countryCodes = () =>
  (countries ??= new Set(
    (
      "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ " +
      "DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT " +
      "JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG " +
      "NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH " +
      "TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW XK T1 XX"
    ).split(" ")
  ));

/** A path as rules compare it: percent-escapes decoded where they decode
 *  (one that doesn't is kept as it is), runs of / as one; case kept. */
export function normalPath(p: string): string {
  return p.replace(/(%[0-9A-Fa-f]{2})+/g, (m) => {
    try {
      return decodeURIComponent(m);
    } catch {
      return m;
    }
  }).replace(/\/{2,}/g, "/");
}

/** "block" of openpolsia.json, checked. */
export function parseBlock(raw: unknown, file = "openpolsia.json"): { value: BlockRule[] } | { error: string } {
  const example = `"block": [{"userAgent": "Go-http-client/2.0", "header": "x-tt-env"}, {"country": "CN", "path": "/api"}]`;
  if (!Array.isArray(raw)) return { error: `"block" in ${file} is a list of rules, like ${example}.` };
  if (raw.length > MAX_BLOCK_RULES) return { error: `"block" in ${file} has ${raw.length} rules; at most ${MAX_BLOCK_RULES}.` };
  const out: BlockRule[] = [];
  for (let i = 0; i < raw.length; i++) {
    const x = raw[i];
    const which = `Rule ${i + 1} of "block" in ${file}`;
    if (!x || typeof x !== "object" || Array.isArray(x)) return { error: `${which} isn't an object; each rule is like {"header": "x-tt-env", "value": "prod"}.` };
    const keys = Object.keys(x);
    const extra = keys.filter((k) => !(FIELDS as readonly string[]).includes(k));
    if (extra.length) return { error: `${which} has unknown keys (${extra.slice(0, 3).join(", ")}); only ${FIELDS.map((f) => `"${f}"`).join(", ")}.` };
    if (!keys.length) return { error: `${which} is empty: it would block every request. Give it at least one of "header", "userAgent", "userAgentContains", "country", "path" or "ip".` };
    const r: BlockRule = {};
    for (const k of keys) {
      const v = (x as Record<string, unknown>)[k];
      if (typeof v !== "string" || !v.trim()) return { error: `${which}: "${k}" is a text that isn't empty.` };
      if (v.length > MAX_TEXT) return { error: `${which}: "${k}" is over ${MAX_TEXT} characters.` };
    }
    // Trimmed: spaces around a header's value never reach us (Headers trims them)
    const s: Record<string, string> = {};
    for (const k of keys) s[k] = ((x as Record<string, string>)[k]).trim();
    if (s.value !== undefined && s.header === undefined) return { error: `${which} has "value" without "header": name the header, like {"header": "x-tt-env", "value": "prod"}.` };
    if (s.header !== undefined) {
      const name = s.header.trim();
      if (!HEADER_NAME.test(name)) return { error: `${which}: "header" ${JSON.stringify(s.header).slice(0, 60)} isn't a header name, like "x-tt-env".` };
      r.header = name.toLowerCase();
      if (s.value !== undefined) r.value = s.value;
    }
    if (s.userAgent !== undefined) r.userAgent = s.userAgent;
    if (s.userAgentContains !== undefined) r.userAgentContains = s.userAgentContains.toLowerCase();
    if (s.country !== undefined) {
      const c = s.country.toUpperCase();
      if (!countryCodes().has(c)) return { error: `${which}: "country" ${JSON.stringify(s.country).slice(0, 20)} isn't a country code (ISO 3166-1 alpha-2, like "CN"; the United Kingdom is "GB").` };
      r.country = c;
    }
    if (s.path !== undefined) {
      if (!s.path.startsWith("/")) return { error: `${which}: "path" starts with /, like "/api" (it blocks every path that starts with it).` };
      r.path = normalPath(s.path);
    }
    if (s.ip !== undefined) {
      const c = parseCidr(s.ip);
      if (!c) {
        const mapped = /::ffff:[\d.]+\//i.test(s.ip) ? ' An IPv4 range written as IPv6 counts from 96: "::ffff:203.0.113.0/120" is "203.0.113.0/24" (or write that).' : "";
        return { error: `${which}: "ip" ${JSON.stringify(s.ip).slice(0, 60)} isn't an IP address or range, like "203.0.113.7", "203.0.113.0/24" or "2001:db8::/32".${mapped}` };
      }
      r.ip = formatCidr(c);
    }
    out.push(r);
  }
  // Carried in every record of the app at the edge: small
  if (new TextEncoder().encode(JSON.stringify(out)).length > MAX_BLOCK_BYTES) return { error: `"block" in ${file} is over ${MAX_BLOCK_BYTES / 1024} KB: use fewer or shorter rules.` };
  return { value: out };
}

// ---------- IP addresses ----------

interface Cidr {
  v: 4 | 6;
  net: bigint;
  bits: number;
}

function parseV4(s: string): bigint | null {
  const parts = s.split(".");
  if (parts.length !== 4) return null;
  let n = 0n;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p) || Number(p) > 255) return null;
    n = (n << 8n) | BigInt(Number(p));
  }
  return n;
}

function parseV6(s: string): bigint | null {
  if (!/^[0-9a-fA-F:.]+$/.test(s) || s.split("::").length > 2) return null;
  // An IPv4 tail (::ffff:1.2.3.4): two groups
  let tail: number[] = [];
  if (s.includes(".")) {
    const lastColon = s.lastIndexOf(":");
    const v4 = parseV4(s.slice(lastColon + 1));
    if (v4 === null) return null;
    tail = [Number(v4 >> 16n), Number(v4 & 0xffffn)];
    // "::ffff:" → "::ffff", "::" stays
    s = s.slice(0, lastColon + 1);
    if (!s.endsWith("::")) s = s.slice(0, -1);
  }
  const groups = (h: string) => (h === "" ? [] : h.split(":"));
  const [head, rest] = s.split("::");
  const a = groups(head);
  const b = rest === undefined ? [] : groups(rest);
  if ([...a, ...b].some((g) => !/^[0-9a-fA-F]{1,4}$/.test(g))) return null;
  const have = a.length + b.length + tail.length;
  if (rest === undefined ? have !== 8 : have > 7) return null;
  const all = [...a.map((g) => parseInt(g, 16)), ...Array(8 - have).fill(0), ...b.map((g) => parseInt(g, 16)), ...tail];
  return all.reduce((n, g) => (n << 16n) | BigInt(g), 0n);
}

/** An address of either kind; an IPv4 address written as IPv6
 *  (::ffff:1.2.3.4) is the IPv4 one. */
export function parseIp(s: string): { v: 4 | 6; n: bigint } | null {
  const t = s.trim();
  if (!t.includes(":")) {
    const n = parseV4(t);
    return n === null ? null : { v: 4, n };
  }
  const n = parseV6(t);
  if (n === null) return null;
  if (n >> 32n === 0xffffn) return { v: 4, n: n & 0xffffffffn };
  return { v: 6, n };
}

/** "1.2.3.4", "1.2.3.0/24", "2001:db8::/32" (bits past the prefix are dropped). */
export function parseCidr(s: string): Cidr | null {
  const [addr, prefix, more] = s.split("/");
  if (more !== undefined) return null;
  const ip = parseIp(addr);
  if (!ip) return null;
  const width = ip.v === 4 ? 32 : 128;
  // ::ffff:1.2.3.0/120 is 1.2.3.0/24
  const mapped = ip.v === 4 && addr.includes(":");
  let bits = width;
  if (prefix !== undefined) {
    if (!/^\d{1,3}$/.test(prefix)) return null;
    bits = Number(prefix) - (mapped ? 96 : 0);
    if (bits < 0 || bits > width) return null;
  }
  const shift = BigInt(width - bits);
  return { v: ip.v, net: (ip.n >> shift) << shift, bits };
}

/** The canonical text of a range: 203.0.113.0/24, 2001:db8::/32 (RFC 5952),
 *  one address without its /32 or /128. */
export function formatCidr(c: Cidr): string {
  const width = c.v === 4 ? 32 : 128;
  let text: string;
  if (c.v === 4) text = [24n, 16n, 8n, 0n].map((sh) => String((c.net >> sh) & 0xffn)).join(".");
  else {
    const g = Array.from({ length: 8 }, (_, i) => Number((c.net >> BigInt(112 - 16 * i)) & 0xffffn));
    // The longest run of two or more zero groups (the first of equal ones) becomes ::
    let best = -1;
    let len = 0;
    for (let i = 0; i < 8; ) {
      if (g[i] !== 0) {
        i++;
        continue;
      }
      let j = i;
      while (j < 8 && g[j] === 0) j++;
      if (j - i > len && j - i >= 2) (best = i), (len = j - i);
      i = j;
    }
    const hex = g.map((x) => x.toString(16));
    text = best < 0 ? hex.join(":") : hex.slice(0, best).join(":") + "::" + hex.slice(best + len).join(":");
  }
  return c.bits === width ? text : `${text}/${c.bits}`;
}

function inCidr(c: Cidr, ip: { v: 4 | 6; n: bigint }): boolean {
  if (c.v !== ip.v) return false;
  const shift = BigInt((c.v === 4 ? 32 : 128) - c.bits);
  return ip.n >> shift === c.net >> shift;
}

// ---------- Matching ----------

/** Rules made ready once per stored list (the record's list is kept in the
 *  isolate's memory, so this is once per version and isolate). */
const ready = new WeakMap<BlockRule[], (BlockRule & { cidr?: Cidr | null })[]>();

/** The visitor as the rules see it. country: request.cf's (or the edge
 *  worker's, edge-forward.ts). */
export interface Visitor {
  headers: Headers;
  path: string;
  country: string;
  ip: string;
}

/** Which rule blocks this request (1 for the first), or 0. */
export function blockedBy(rules: BlockRule[] | undefined, v: Visitor): number {
  if (!Array.isArray(rules) || !rules.length) return 0;
  let list = ready.get(rules);
  if (!list) ready.set(rules, (list = rules.map((r) => (r && typeof r === "object" ? (typeof r.ip === "string" ? { ...r, cidr: parseCidr(r.ip) } : r) : { path: "\u0000never" }))));
  let ua: string | null | undefined;
  let uaLower: string | undefined;
  let path: string | undefined;
  let ip: { v: 4 | 6; n: bigint } | null | undefined;
  for (let i = 0; i < list.length; i++) {
    const r = list[i];
    if (r.path !== undefined && !(path ??= normalPath(v.path)).startsWith(r.path)) continue;
    if (r.country !== undefined && v.country.toUpperCase() !== r.country) continue;
    if (r.header !== undefined) {
      const h = v.headers.get(r.header);
      if (h === null || (r.value !== undefined && h !== r.value)) continue;
    }
    if (r.userAgent !== undefined || r.userAgentContains !== undefined) {
      if (ua === undefined) ua = v.headers.get("user-agent");
      if (r.userAgent !== undefined && ua !== r.userAgent) continue;
      if (r.userAgentContains !== undefined && !(uaLower ??= (ua ?? "").toLowerCase()).includes(r.userAgentContains)) continue;
    }
    if (r.ip !== undefined) {
      if (ip === undefined) ip = parseIp(v.ip || "");
      if (!ip || !r.cidr || !inCidr(r.cidr, ip)) continue;
    }
    return i + 1;
  }
  return 0;
}

const blockedAnswers = new WeakSet<Response>();

/** What a blocked visitor gets: a 403 and one line. */
export function blockedResponse(rule: number): Response {
  const res = new Response(`Blocked by this site's traffic rules (rule ${rule}).\n`, {
    status: 403,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }
  });
  blockedAnswers.add(res);
  return res;
}
/** Whether this answer is blockedResponse's (app-edge.ts notes 1 in
 *  BLOCKED_VISIT_SAMPLE of them as a visit, app-visits.ts). */
export const wasBlocked = (res: Response) => blockedAnswers.has(res);
export const BLOCKED_VISIT_SAMPLE = 100;

/** Counted per day in the company DO's daily counts (mail.ts addDailyCount):
 *  the kind of one rule of one app environment. */
export const BLOCKED_KIND = "blocked:";
export const blockedKind = (app: string, env: string, rule: number) => `${BLOCKED_KIND}${app}:${env}:${rule}`;
/** Blocked counts are kept this many days */
export const BLOCKED_DAYS = 7;
