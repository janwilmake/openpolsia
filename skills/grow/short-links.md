# Short links and QR codes

For print, a podcast, a shop window, a talk: a short address that people type or scan, which lands on the website with ?ref=<source>, so `getAnalytics` shows what each flyer or episode brought. The app "go": go--<company>.openpolsia.app/<code> (or go.<own domain>/<code>), and a QR code per link at /qr/<code>.svg. Its three files are below; copy them exactly, change only config.js.

Rules:

- Links only go to the company's own website (config.js `site`): a path, never another site, so nobody can use the app to send people elsewhere. Every link carries ?ref=<source>.
- Codes are short, lowercase words the founder can say out loud: flyer, podcast, window.
- The app counts clicks per code and day; it keeps nothing about the person (no IP, no cookie).
- Worker app: needs a saved card with a monthly top-up or auto-recharge (`deployApp`'s paywall answer says how).

## Build and test

1. Ask the founder which links (where it is printed or said, and which page it opens). Write the three files to apps/go/ and fill in config.js.
2. `deployApp` "go". `testApp` "/<code>" for each link: a 302 to the website with its ?ref=. `testApp` "/qr/<code>.svg": an SVG. `testApp` "/no-such-code": a 302 to the website's home page.
3. With the founder's yes: `promoteApp` "go". On the company's own domain (`domainStatus steps` shows whether "*" is set up): `setupDomain address` app "go", hostname go.<domain>, then set `address` in config.js to it, `deployApp` and `promoteApp` again.
4. Set `address` to the live address before anyone prints a code: the QR code holds `address` + /<code> (empty: the address it was opened on, so a preview's codes point at the preview). Give the founder <live address>/qr/<code>.svg for each code: they open it in the browser and save it, or send it to the printer; an SVG stays sharp at any size. Scan it with a phone before printing.

Clicks: `queryAppDb` app "go", `SELECT code, SUM(n) AS clicks FROM click GROUP BY code ORDER BY clicks DESC`; per day: `SELECT day, code, n FROM click ORDER BY day DESC LIMIT 60`. Visits, sign-ups and sales per source: `getAnalytics` for the website (its sources are the ?ref= tags). A new link: add it to config.js, `deployApp`, test, `promoteApp`. Never change where a printed code goes without the founder's yes.

## apps/go/config.js

```js
// The short links. Change them with the founder, then deployApp.
export default {
  // The company's website: every link goes there, and only there
  site: "https://example.com",
  // The live address of this app, without a slash at the end (the QR codes
  // hold it): "https://go.example.com" or "https://go--acme.openpolsia.app".
  // Empty: the address the code is opened on.
  address: "",
  // code: a path on the website, with ?ref= (lowercase letters, digits, - and _)
  links: {
    flyer: "/?ref=flyer"
  }
};
```

## apps/go/index.js

```js
// Short links: /<code> sends the visitor to the website (config.js), with
// the link's ?ref=; /qr/<code>.svg is its QR code. Clicks are counted per
// code and day, nothing about the visitor is kept.
import { DurableObject } from "cloudflare:workers";
import config from "./config.js";
import { qrSvg } from "./qr.js";

const CODE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const BOT = /bot|crawl|spider|slurp|preview|facebookexternalhit|embedly|whatsapp|telegram|discord|skype|curl|wget/i;

// The website's origin, and a link's path on it; null when it isn't one
function siteOrigin() {
  try {
    const u = new URL(config.site);
    return u.protocol === "https:" && !u.username && !u.password ? u.origin : null;
  } catch (e) {
    return null;
  }
}
function target(path) {
  const origin = siteOrigin();
  if (!origin || typeof path !== "string" || !path.startsWith("/") || path.startsWith("//") || /[\\\s]/.test(path)) return null;
  const u = new URL(path, origin);
  return u.origin === origin ? u.href : null;
}
const linkOf = (code) => (CODE.test(code) && Object.prototype.hasOwnProperty.call(config.links, code) ? config.links[code] : null);

export class App extends DurableObject {
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405, headers: { allow: "GET, HEAD" } });
    const home = siteOrigin();
    if (!home) {
      console.error('config.js "site" must be the website\'s https address');
      return new Response("This link isn't set up yet.", { status: 500 });
    }
    const qr = url.pathname.match(/^\/qr\/([^/]+)\.svg$/);
    if (qr) {
      const code = decodeURIComponent(qr[1]).toLowerCase();
      if (!linkOf(code)) return new Response("No such link", { status: 404 });
      const base = String(config.address || url.origin).replace(/\/+$/, "");
      return new Response(qrSvg(base + "/" + code), {
        headers: { "content-type": "image/svg+xml", "cache-control": "public, max-age=300", "content-disposition": `inline; filename="qr-${code}.svg"` }
      });
    }
    let code = "";
    try {
      code = decodeURIComponent(url.pathname.slice(1)).replace(/\/+$/, "").toLowerCase();
    } catch (e) {}
    const path = linkOf(code);
    if (!path) return Response.redirect(home + "/", 302);
    const to = target(path);
    if (!to) {
      console.error(`link "${code}" isn't a path on the website: ${String(path).slice(0, 100)}`);
      return Response.redirect(home + "/", 302);
    }
    if (request.method === "GET" && !BOT.test(request.headers.get("user-agent") || "")) {
      const sql = this.ctx.storage.sql;
      sql.exec("CREATE TABLE IF NOT EXISTS click (day TEXT NOT NULL, code TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, code))");
      sql.exec("INSERT INTO click (day, code, n) VALUES (?, ?, 1) ON CONFLICT(day, code) DO UPDATE SET n = n + 1", new Date().toISOString().slice(0, 10), code);
    }
    return new Response(null, { status: 302, headers: { location: to, "cache-control": "no-store", "referrer-policy": "no-referrer-when-downgrade" } });
  }
}
```

## apps/go/qr.js

```js
// QR codes (ISO/IEC 18004) as SVG: byte mode, error correction level M
// (15% of the code may be damaged), versions 1 to 10 (up to 213 bytes),
// the mask with the lowest penalty. No outside code.
const EC_PER_BLOCK = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26];
const BLOCKS = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5];

function gfMul(x, y) {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}
function rsDivisor(degree) {
  const r = new Array(degree).fill(0);
  r[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      r[j] = gfMul(r[j], root);
      if (j + 1 < degree) r[j] ^= r[j + 1];
    }
    root = gfMul(root, 2);
  }
  return r;
}
function rsRemainder(data, divisor) {
  const r = divisor.map(() => 0);
  for (const b of data) {
    const factor = b ^ r.shift();
    r.push(0);
    divisor.forEach((c, i) => (r[i] ^= gfMul(c, factor)));
  }
  return r;
}
function rawModules(ver) {
  let n = (16 * ver + 128) * ver + 64;
  if (ver >= 2) {
    const align = Math.floor(ver / 7) + 2;
    n -= (25 * align - 10) * align - 55;
    if (ver >= 7) n -= 36;
  }
  return n;
}
const dataCodewords = (ver) => Math.floor(rawModules(ver) / 8) - EC_PER_BLOCK[ver] * BLOCKS[ver];
function alignPositions(ver, size) {
  if (ver === 1) return [];
  const n = Math.floor(ver / 7) + 2;
  const step = Math.floor((ver * 8 + n * 3 + 5) / (n * 4 - 4)) * 2;
  const out = [6];
  for (let pos = size - 7; out.length < n; pos -= step) out.splice(1, 0, pos);
  return out;
}

/** The QR code of a text: an array of rows of booleans (true: dark). */
export function qrMatrix(text) {
  const bytes = [...new TextEncoder().encode(String(text))];
  let ver = 1;
  while (ver <= 10 && 4 + (ver < 10 ? 8 : 16) + bytes.length * 8 > dataCodewords(ver) * 8) ver++;
  if (ver > 10) throw new Error("Text too long for a QR code here (at most 213 bytes)");
  const size = ver * 4 + 17;
  // The data bits: byte mode, the length, the bytes, then padding
  const bits = [];
  const put = (value, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  put(4, 4);
  put(bytes.length, ver < 10 ? 8 : 16);
  for (const b of bytes) put(b, 8);
  const capacity = dataCodewords(ver) * 8;
  put(0, Math.min(4, capacity - bits.length));
  put(0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < capacity; pad ^= 0xec ^ 0x11) put(pad, 8);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(""), 2));
  // Error correction per block, then the blocks interleaved
  const nBlocks = BLOCKS[ver], ecLen = EC_PER_BLOCK[ver];
  const raw = Math.floor(rawModules(ver) / 8);
  const nShort = nBlocks - (raw % nBlocks), shortLen = Math.floor(raw / nBlocks);
  const div = rsDivisor(ecLen);
  const blocks = [];
  for (let i = 0, k = 0; i < nBlocks; i++) {
    const dat = data.slice(k, k + shortLen - ecLen + (i < nShort ? 0 : 1));
    k += dat.length;
    const ec = rsRemainder(dat, div);
    if (i < nShort) dat.push(0);
    blocks.push(dat.concat(ec));
  }
  const codewords = [];
  for (let i = 0; i < blocks[0].length; i++) blocks.forEach((b, j) => { if (i !== shortLen - ecLen || j >= nShort) codewords.push(b[i]); });

  // The function patterns
  const m = Array.from({ length: size }, () => new Array(size).fill(false));
  const fn = Array.from({ length: size }, () => new Array(size).fill(false));
  const set = (x, y, dark) => { m[y][x] = dark; fn[y][x] = true; };
  for (let i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      const x = cx + dx, y = cy + dy, d = Math.max(Math.abs(dx), Math.abs(dy));
      if (x >= 0 && x < size && y >= 0 && y < size) set(x, y, d !== 2 && d !== 4);
    }
  }
  const al = alignPositions(ver, size), last = al.length - 1;
  for (let i = 0; i < al.length; i++) for (let j = 0; j < al.length; j++) {
    if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(al[i] + dx, al[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  }
  const drawFormat = (mask) => {
    const d = mask; // level M: 00
    let rem = d;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const f = ((d << 10) | rem) ^ 0x5412;
    const bit = (i) => ((f >>> i) & 1) === 1;
    for (let i = 0; i <= 5; i++) set(8, i, bit(i));
    set(8, 7, bit(6)); set(8, 8, bit(7)); set(7, 8, bit(8));
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i));
    set(8, size - 8, true);
  };
  drawFormat(0);
  if (ver >= 7) {
    let rem = ver;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const v = (ver << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const dark = ((v >>> i) & 1) === 1, a = size - 11 + (i % 3), b = Math.floor(i / 3);
      set(a, b, dark); set(b, a, dark);
    }
  }
  // The codewords, in the zigzag
  let i = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) for (let j = 0; j < 2; j++) {
      const x = right - j, up = ((right + 1) & 2) === 0, y = up ? size - 1 - vert : vert;
      if (!fn[y][x] && i < codewords.length * 8) { m[y][x] = ((codewords[i >>> 3] >>> (7 - (i & 7))) & 1) === 1; i++; }
    }
  }
  // The mask with the lowest penalty
  const MASKS = [
    (x, y) => (x + y) % 2 === 0, (x, y) => y % 2 === 0, (x) => x % 3 === 0, (x, y) => (x + y) % 3 === 0,
    (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0, (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
    (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0, (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0
  ];
  const apply = (k) => {
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (!fn[y][x] && MASKS[k](x, y)) m[y][x] = !m[y][x];
  };
  let best = 0, bestScore = Infinity;
  for (let k = 0; k < 8; k++) {
    apply(k);
    drawFormat(k);
    const s = penalty(m);
    if (s < bestScore) { best = k; bestScore = s; }
    apply(k);
  }
  apply(best);
  drawFormat(best);
  return m;
}

function penalty(m) {
  const size = m.length;
  const lines = [];
  for (let y = 0; y < size; y++) lines.push(m[y].map((d) => (d ? "1" : "0")).join(""));
  for (let x = 0; x < size; x++) lines.push(m.map((row) => (row[x] ? "1" : "0")).join(""));
  let score = 0;
  for (const line of lines) {
    for (const run of line.match(/0+|1+/g)) if (run.length >= 5) score += run.length - 2;
    const padded = "0000" + line + "0000";
    for (const p of ["10111010000", "00001011101"]) for (let at = padded.indexOf(p); at >= 0; at = padded.indexOf(p, at + 1)) score += 40;
  }
  let dark = 0;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    if (m[y][x]) dark++;
    if (x < size - 1 && y < size - 1 && m[y][x] === m[y][x + 1] && m[y][x] === m[y + 1][x] && m[y][x] === m[y + 1][x + 1]) score += 3;
  }
  const total = size * size;
  return score + (Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1) * 10;
}

/** The QR code of a text as an SVG image, with its quiet zone. */
export function qrSvg(text) {
  const m = qrMatrix(text), n = m.length + 8;
  let d = "";
  for (let y = 0; y < m.length; y++) for (let x = 0; x < m.length; x++) if (m[y][x]) d += `M${x + 4} ${y + 4}h1v1h-1z`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" width="${n * 8}" height="${n * 8}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
}
```
