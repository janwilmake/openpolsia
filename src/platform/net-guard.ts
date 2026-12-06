// Network checks that stay from the company AI's bash (its guarded curl
// went with it in step 9 of research/mcp-only.md): which host names are
// private or OpenPolsia's own (hostBlockReason, isPrivateIp; mcp-oauth.ts
// checks client addresses with it), reading a body up to a size
// (readCapped), and masking secret values in text (makeMasker: apps.ts
// masks an app's logs with it).

import { onPlatformDomain, onSitesDomain } from "./hosts";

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

// ---------- Bytes ----------

export function bytesToLatin1(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return s;
}

// ---------- Reading ----------

class Blocked extends Error {
  constructor(message: string) {
    super(`Blocked by OpenPolsia: ${message}`);
  }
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

function replaceAll(s: string, find: string, by: string): string {
  return find ? s.split(find).join(by) : s;
}
