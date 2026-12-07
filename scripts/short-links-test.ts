// Tests for the short links + QR recipe of the grow skill
// (skills/grow/short-links.md): the go app's files exactly as the skill
// serves them, deployed to a preview (scripts/recipe-app.ts) and run:
// /<code> to the website with the link's ?ref= (302), unknown codes and
// links that aren't a path on the website to its home page (never another
// site: no open redirect), clicks counted per code and day (bots, HEAD and
// unknown codes not), nothing about the visitor stored; /qr/<code>.svg.
// The QR encoder (qr.js) is checked by a small reader written here from the
// standard's tables (not the encoder's): the format bits, the function
// patterns, the codewords in the zigzag, the Reed-Solomon check of every
// block and the bytes back, for versions 1 to 10. (jsQR, an outside
// decoder, read the same codes when the recipe was made.)
// Run: node scripts/check.mjs short-links
import assert from "node:assert/strict";
import { test, done, recipeFiles, skillFile, swap, setup } from "./recipe-app";

const GO = recipeFiles("grow", "short-links.md");
const SITE = "https://harbourlight.example";
const config = (links: Record<string, string>, address = "") =>
  swap(swap(swap(GO["config.js"], 'site: "https://example.com"', `site: "${SITE}"`), 'address: ""', `address: "${address}"`), /links: \{[\s\S]*?\n  \}/, `links: ${JSON.stringify(links)}`);

// ---------- A QR reader, from ISO/IEC 18004's tables ----------

// Level M: [EC codewords per block, blocks], and the alignment centres
const M_BLOCKS: Record<number, [number, number]> = { 1: [10, 1], 2: [16, 1], 3: [26, 1], 4: [18, 2], 5: [24, 2], 6: [16, 4], 7: [18, 4], 8: [22, 4], 9: [22, 5], 10: [26, 5] };
const ALIGN: Record<number, number[]> = { 1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50] };
const EXP: number[] = [];
for (let i = 0, x = 1; i < 255; i++, x = x & 0x80 ? ((x << 1) ^ 0x11d) & 0xff : x << 1) EXP.push(x);
const LOG: number[] = [];
EXP.forEach((v, i) => (LOG[v] = i));
const mul = (a: number, b: number) => (a && b ? EXP[(LOG[a] + LOG[b]) % 255] : 0);

function readQr(m: boolean[][]): { text: string; mask: number } {
  const size = m.length;
  const ver = (size - 17) / 4;
  assert.ok(Number.isInteger(ver) && ver >= 1 && ver <= 10, `size ${size}`);
  // Format bits, both copies
  let f1 = 0, f2 = 0;
  const a: [number, number][] = [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]];
  a.forEach(([x, y], i) => (f1 |= (m[y][x] ? 1 : 0) << i));
  for (let i = 0; i < 8; i++) f2 |= (m[8][size - 1 - i] ? 1 : 0) << i;
  for (let i = 8; i < 15; i++) f2 |= (m[size - 15 + i][8] ? 1 : 0) << i;
  assert.equal(f1, f2, "both format copies agree");
  const fmt = (f1 ^ 0x5412) >> 10;
  assert.equal(fmt >> 3, 0, "level M");
  const mask = fmt & 7;
  assert.equal(m[size - 8][8], true, "the dark module");
  // Which modules are function patterns
  const fn = (x: number, y: number) => {
    if ((x < 9 && y < 9) || (x >= size - 8 && y < 9) || (x < 9 && y >= size - 8)) return true;
    if (x === 6 || y === 6) return true;
    if (ver >= 7 && ((x >= size - 11 && x < size - 8 && y < 6) || (y >= size - 11 && y < size - 8 && x < 6))) return true;
    for (const cx of ALIGN[ver]) for (const cy of ALIGN[ver]) {
      if ((cx === 6 && cy === 6) || (cx === 6 && cy === ALIGN[ver].at(-1)) || (cy === 6 && cx === ALIGN[ver].at(-1))) continue;
      if (Math.abs(x - cx) <= 2 && Math.abs(y - cy) <= 2) return true;
    }
    return false;
  };
  const MASK = [(x: number, y: number) => (x + y) % 2 === 0, (_x: number, y: number) => y % 2 === 0, (x: number) => x % 3 === 0, (x: number, y: number) => (x + y) % 3 === 0, (x: number, y: number) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0, (x: number, y: number) => ((x * y) % 2) + ((x * y) % 3) === 0, (x: number, y: number) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0, (x: number, y: number) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0][mask];
  // The zigzag, two columns at a time from the right, skipping column 6
  const bits: number[] = [];
  let pair = 0;
  for (let right = size - 1; right >= 1; right -= 2, pair++) {
    if (right === 6) right = 5;
    // The first pair goes up, then down, and so on
    const goingUp = pair % 2 === 0;
    for (let v = 0; v < size; v++) {
      const y = goingUp ? size - 1 - v : v;
      for (const x of [right, right - 1]) if (!fn(x, y)) bits.push((m[y][x] ? 1 : 0) ^ (MASK(x, y) ? 1 : 0));
    }
  }
  const total = Math.floor(bits.length / 8);
  const cw: number[] = [];
  for (let i = 0; i < total; i++) cw.push(parseInt(bits.slice(i * 8, i * 8 + 8).join(""), 2));
  // De-interleave: short blocks first, then the long ones (one more data codeword)
  const [ec, nb] = M_BLOCKS[ver];
  const nLong = total % nb, shortData = Math.floor(total / nb) - ec;
  const blocks: number[][] = Array.from({ length: nb }, () => []);
  let k = 0;
  for (let i = 0; i < shortData + 1; i++) for (let b = 0; b < nb; b++) if (i < shortData || b >= nb - nLong) blocks[b].push(cw[k++]);
  for (let i = 0; i < ec; i++) for (let b = 0; b < nb; b++) blocks[b].push(cw[k++]);
  assert.equal(k, total);
  // Reed-Solomon: the block's polynomial is 0 at a^0 .. a^(ec-1)
  for (const block of blocks) for (let i = 0; i < ec; i++) {
    let s = 0;
    for (const c of block) s = mul(s, EXP[i]) ^ c;
    assert.equal(s, 0, `syndrome ${i}`);
  }
  const data = blocks.flatMap((b) => b.slice(0, b.length - ec));
  const dbits = data.flatMap((b) => [7, 6, 5, 4, 3, 2, 1, 0].map((i) => (b >> i) & 1));
  const num = (from: number, len: number) => parseInt(dbits.slice(from, from + len).join(""), 2);
  assert.equal(num(0, 4), 4, "byte mode");
  const lenBits = ver < 10 ? 8 : 16;
  const len = num(4, lenBits);
  const bytes = Array.from({ length: len }, (_, i) => num(4 + lenBits + i * 8, 8));
  return { text: new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes)), mask };
}

// The encoder, as the app imports it
const qrModule = await import("data:text/javascript;base64," + Buffer.from(GO["qr.js"]).toString("base64"));

// =====================================================================

await test("the skill serves the go app's three files; SKILL.md names short-links.md", () => {
  assert.deepEqual(Object.keys(GO).sort(), ["config.js", "index.js", "qr.js"]);
  assert.match(skillFile("grow", "SKILL.md"), /short-links\.md/);
  for (const [, dep] of GO["index.js"].matchAll(/from "\.\/([a-z-]+\.js)"/g)) assert.ok(dep in GO, `index.js imports ${dep}`);
});

await test("qr.js: codes of versions 1 to 10 read back (format, Reed-Solomon of every block, the bytes), UTF-8 kept, several masks chosen; too long refused", () => {
  const texts = ["a", "https://go.example.com/flyer", "https://go--harbour-light-yoga.openpolsia.app/podcast-episode-12", "é€ unicode ✓ " + "y".repeat(60), ...[40, 70, 100, 120, 150, 170, 190, 213].map((n) => "x".repeat(n - 20) + "/abcdefghij123456789")];
  const versions = new Set<number>();
  const masks = new Set<number>();
  for (const t of texts) {
    const m: boolean[][] = qrModule.qrMatrix(t);
    versions.add((m.length - 17) / 4);
    const r = readQr(m);
    assert.equal(r.text, t);
    masks.add(r.mask);
  }
  for (const v of [1, 3, 5, 7, 8, 9, 10]) assert.ok(versions.has(v), `version ${v} (${[...versions]})`);
  assert.ok(masks.size >= 2, "the mask depends on the content");
  assert.throws(() => qrModule.qrMatrix("x".repeat(214)), /too long/);
  const svg: string = qrModule.qrSvg("https://go.example.com/flyer");
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 37 37"/);
  assert.doesNotMatch(svg, /<script|href/);
});

await test("go: a code sends the visitor to the website with its ?ref= and counts the click; unknown codes, bots and HEAD aren't counted", async () => {
  const t = await setup("go", { ...GO, "config.js": config({ flyer: "/?ref=flyer", podcast: "/menu?ref=podcast#today" }) });
  const r = await t.req("/flyer");
  assert.equal(r.status, 302);
  assert.equal(r.headers.get("location"), `${SITE}/?ref=flyer`);
  assert.equal((await t.req("/Podcast/")).headers.get("location"), `${SITE}/menu?ref=podcast#today`, "case and a trailing slash don't matter");
  await t.req("/flyer");
  await t.req("/flyer", { ua: "Mozilla/5.0 (compatible; Googlebot/2.1)" });
  await t.req("/flyer", { method: "HEAD" });
  for (const p of ["/", "/nope", "/%E0%A4%A", "/flyer/extra", "/qr"]) {
    const u = await t.req(p);
    assert.equal(u.status, 302, p);
    assert.equal(u.headers.get("location"), `${SITE}/`, p);
  }
  const rows = await t.rows("SELECT day, code, n FROM click ORDER BY code");
  assert.deepEqual(rows.map((x) => [x.code, x.n]), [["flyer", 2], ["podcast", 1]]);
  assert.match(rows[0].day, /^\d{4}-\d{2}-\d{2}$/);
  // Nothing about the visitor
  const tables = (await t.rows("SELECT sql FROM sqlite_master WHERE type = 'table'")).map((x) => x.sql).join("\n");
  assert.doesNotMatch(tables, /ip|agent|cookie/i);
  assert.equal((await t.req("/flyer", { method: "POST" })).status, 405);
});

await test("go: never to another site: a link that isn't a path on the website goes to its home page, logged; a bad site setting refuses", async () => {
  const links = { a: "https://evil.example/x", b: "//evil.example/x", c: "/\\evil.example", d: "javascript:alert(1)", e: "/ok?ref=e", f: "/%2F%2Fevil.example" };
  const t = await setup("go", { ...GO, "config.js": config(links) });
  for (const code of ["a", "b", "c", "d"]) assert.equal((await t.req("/" + code)).headers.get("location"), `${SITE}/`, code);
  assert.equal((await t.req("/e")).headers.get("location"), `${SITE}/ok?ref=e`);
  assert.equal(new URL((await t.req("/f")).headers.get("location")!).origin, SITE);
  assert.ok((await t.logs()).some((l) => /link "a" isn't a path on the website/.test(l)));
  const bad = await setup("go", { ...GO, "config.js": swap(GO["config.js"], 'site: "https://example.com"', 'site: "http://example.com"') });
  assert.equal((await bad.req("/flyer")).status, 500);
  assert.ok((await bad.logs()).some((l) => /must be the website's https address/.test(l)));
});

await test("go: /qr/<code>.svg holds address + /<code> (the opened address without one); unknown codes 404", async () => {
  const live = await setup("go", { ...GO, "config.js": config({ flyer: "/?ref=flyer" }, "https://go.harbourlight.example") });
  const r = await live.req("/qr/flyer.svg");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "image/svg+xml");
  const svg = await r.text();
  assert.equal(svg, qrModule.qrSvg("https://go.harbourlight.example/flyer"));
  assert.equal(readQr(qrModule.qrMatrix("https://go.harbourlight.example/flyer")).text, "https://go.harbourlight.example/flyer");
  assert.equal((await live.req("/qr/nope.svg")).status, 404);
  assert.equal((await live.rows("SELECT name FROM sqlite_master WHERE name = 'click'")).length, 0, "a QR view isn't a click");
  const preview = await setup("go", { ...GO, "config.js": config({ flyer: "/?ref=flyer" }) });
  assert.equal(await (await preview.req("/qr/flyer.svg")).text(), qrModule.qrSvg("https://go--preview-abcd1234--acme.openpolsia.app/flyer"));
});

done();
