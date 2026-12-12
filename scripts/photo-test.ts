// Checks for photos on their way into an app's folder (src/capabilities/files/
// photo.ts): node scripts/check.mjs file-transfer (with file-transfer-test).
// Real JPEG, PNG and WebP files made with sharp, with a location in them;
// the Images binding played by sharp, with the flip and turn order
// Cloudflare documents, and leaving a copyright tag in as it does.
// Not here: a real .heic (sharp doesn't write them), Cloudflare itself.
import assert from "node:assert/strict";
import sharp from "sharp";
import { MAX_IMAGE_BYTES, MAX_PIXELS, isAppPhoto, photoPath, readPhoto, readyPhoto } from "../src/capabilities/files/photo";
import { IMAGE_TRANSFORM_DAILY } from "../src/capabilities/files/image-transform";

let passed = 0, failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 8).join("\n  "));
  }
}

// ---------- The binding, and the day's count ----------

let asked: any[] = [], mode: "ok" | "throws" | "page" | "asis" = "ok", count = 0, recorded = 0, heicAs: Buffer | null = null;
const images = {
  input: (s: ReadableStream) => ({
    transform: (t: any) => ({
      output: async (o: any) => {
        const input = Buffer.from(await new Response(s).arrayBuffer());
        asked.push({ input, ...t, ...o });
        if (mode === "throws") throw new Error("IMAGES_TRANSFORM_ERROR 9523");
        let out: Buffer = input;
        if (mode === "page") out = Buffer.from("<html>error</html>");
        if (mode === "ok") {
          let x = sharp(heicAs ?? input, { autoOrient: true });
          if (/h/.test(t.flip || "")) x = sharp(await x.flop().png().toBuffer());
          if (/v/.test(t.flip || "")) x = sharp(await x.flip().png().toBuffer());
          if (t.rotate) x = sharp(await x.rotate(t.rotate).png().toBuffer());
          out = await x.resize(t.width, t.height, { fit: "inside", withoutEnlargement: true }).toFormat(o.format.slice(6), { quality: o.quality }).withExif({ IFD0: { Copyright: "KEPTBYTHEM" } }).toBuffer();
        }
        return { response: () => new Response(out as any), contentType: () => o.format };
      }
    })
  })
};
const db = {
  prepare: (q: string) => ({
    bind: (...a: any[]) => ({
      first: async () => (/daily_cap/.test(q) ? (count < Math.max(...a.filter((x) => typeof x === "number")) ? { n: ++count } : null) : null),
      run: async () => (/usage_event/.test(q) && recorded++, { meta: { changes: 1 }, results: [] }),
      all: async () => ({ results: [] })
    })
  })
} as any;
const deps = { images: images as any, db, companyId: "c1", paid: true };
const fresh = () => ((asked = []), (mode = "ok"), (count = 0), (recorded = 0), (heicAs = null));

// ---------- The photos ----------

type Kind = "jpeg" | "png" | "webp";
const KINDS: [Kind, string][] = [["jpeg", "a.jpg"], ["png", "a.png"], ["webp", "a.webp"]];
// Red, green / blue, white: which way is up can be seen at the corners
const RED = [255, 0, 0], GREEN = [0, 255, 0], BLUE = [0, 0, 255], WHITE = [255, 255, 255];
async function picture(w: number, h: number): Promise<Buffer> {
  const raw = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(y < h / 2 ? (x < w / 2 ? RED : GREEN) : x < w / 2 ? BLUE : WHITE, (y * w + x) * 3);
  return sharp(raw, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
}
const XMP = '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:exif="http://ns.adobe.com/exif/1.0/" exif:GPSLatitude="52,22.0N" exif:UserComment="SECRETXMP"/></rdf:RDF></x:xmpmeta>';
async function phone(kind: Kind, w: number, h: number, orientation = 1): Promise<Uint8Array> {
  const b = await sharp(await picture(w, h))
    .toFormat(kind, { quality: 90 })
    .withExif({ IFD0: { Make: "SECRETCAM" }, IFD3: { GPSLatitudeRef: "N", GPSLatitude: "52/1 22/1 0/1", GPSLongitudeRef: "E", GPSLongitude: "4/1 53/1 0/1" } })
    .withMetadata({ orientation })
    .withXmp(XMP)
    .toBuffer();
  const m = await sharp(b).metadata();
  assert.ok(m.exif && m.exif.includes("SECRETCAM") && m.xmp && String(m.xmp).includes("SECRETXMP"), "the photo has details");
  assert.equal(m.orientation ?? 1, orientation);
  return new Uint8Array(b);
}
/** Nothing of where it was taken, by sharp and in the bytes */
async function clean(b: Uint8Array) {
  const m = await sharp(b).metadata();
  assert.equal(m.xmp, undefined);
  assert.equal(m.iptc, undefined);
  // At most the orientation: one tag, so no GPS block (tag 0x8825)
  if (m.exif) {
    const tiff = m.exif.subarray(m.exif.indexOf("MM\0*"));
    assert.equal(tiff.length, 26, "the orientation alone");
    assert.deepEqual([...tiff.subarray(8, 12)], [0, 1, 0x01, 0x12]);
  }
  for (const s of ["SECRET", "GPS", "KEPTBYTHEM", "xmpmeta"]) assert.ok(!Buffer.from(b).includes(s), s);
}
/** The four corners as a browser shows them */
async function corners(b: Uint8Array | Buffer): Promise<string> {
  const { data, info } = await sharp(await sharp(b, { autoOrient: true }).toColourspace("srgb").removeAlpha().png().toBuffer()).raw().toBuffer({ resolveWithObject: true });
  const at = (x: number, y: number) => {
    const i = (y * info.width + x) * info.channels;
    return [data[i], data[i + 1], data[i + 2]].map((v) => (v > 128 ? 1 : 0)).join("");
  };
  const x = Math.floor(info.width / 8), y = Math.floor(info.height / 8);
  return [at(x, y), at(info.width - x, y), at(x, info.height - y), at(info.width - x, info.height - y), info.width > info.height ? "wide" : "high"].join(" ");
}
const ready = async (path: string, b: Uint8Array) => {
  const r = await readyPhoto(deps, path, b);
  assert.ok("bytes" in r, JSON.stringify(r));
  return r as { path: string; bytes: Uint8Array; note: string | null };
};

await test("a small photo loses its location without the image service: the same pixels, no transform of the day used", async () => {
  for (const [kind, name] of KINDS) {
    fresh();
    const b = await phone(kind, 400, 300);
    const r = await ready(name, b);
    await clean(r.bytes);
    assert.equal(asked.length + count, 0);
    assert.match(r.note!, /location and other camera details removed/);
    const px = (x: Uint8Array) => sharp(x).raw().toBuffer();
    assert.ok((await px(r.bytes)).equals(await px(b)), kind + ": not encoded again");
    // Again: nothing left to do, so a second upload of it changes nothing
    const again = await ready(name, r.bytes);
    assert.deepEqual(Buffer.from(again.bytes), Buffer.from(r.bytes));
    assert.equal(again.note, null);
  }
});

await test("a large one: at most 2000 pixels, the same kind, and none of its details, also not what the image service leaves in", async () => {
  for (const [kind, name] of KINDS) {
    fresh();
    const r = await ready(name, await phone(kind, 3000, 1500));
    const m = await sharp(r.bytes).metadata();
    assert.deepEqual([m.format, m.width, m.height, r.path], [kind, 2000, 1000, name]);
    await clean(r.bytes);
    assert.equal(asked.length, 1);
    assert.equal(asked[0].format, "image/" + kind);
    assert.equal(asked[0].quality, kind === "png" ? undefined : 80);
    assert.ok(!asked[0].input.includes("SECRET"), "its location isn't sent to the service");
    assert.deepEqual([count, recorded], [1, 1]);
    assert.match(r.note!, /made smaller \(2000 x 1000 pixels\)/);
  }
});

await test("the way up is right for all eight orientations, small (the tag kept) and large (turned)", async () => {
  for (const [kind, name] of KINDS)
    for (let o = 1; o <= 8; o++)
      for (const [w, h] of [[320, 200], [2400, 1500]]) {
        // (sharp doesn't turn a PNG by its tag: compared with the same JPEG)
        if (kind === "png" && w === 320) continue;
        fresh();
        const b = await phone(kind, w, h, o);
        const r = await ready(name, b);
        await clean(r.bytes);
        assert.equal(await corners(r.bytes), await corners(await phone("jpeg", w, h, o)), `${kind} ${o} ${w}`);
        assert.equal(asked.length, w > MAX_PIXELS ? 1 : 0);
      }
  const p = await ready("a.png", await phone("png", 320, 200, 6));
  assert.equal((await sharp(p.bytes).metadata()).orientation, 6, "a small PNG keeps the tag, with a right checksum");
});

await test("a second picture behind the first (as phones add, with its own location), comments and IPTC go too; the colour profile stays", async () => {
  fresh();
  const one = await phone("jpeg", 400, 300), two = await phone("jpeg", 100, 80);
  const iptc = Buffer.concat([Buffer.from([0xff, 0xed, 0, 24]), Buffer.from("Photoshop 3.0\0SECRETXX").subarray(0, 22)]);
  const com = Buffer.concat([Buffer.from([0xff, 0xfe, 0, 10]), Buffer.from("SECRETCO")]);
  const b = Buffer.concat([one.subarray(0, 2), iptc, com, one.subarray(2), two]);
  const r = await ready("a.jpg", new Uint8Array(b));
  await clean(r.bytes);
  assert.equal((await sharp(r.bytes).metadata()).width, 400);
  const p3 = await sharp(await picture(300, 200)).withIccProfile("p3").jpeg().toBuffer();
  assert.ok((await sharp(p3).metadata()).icc);
  assert.ok((await sharp((await ready("a.jpg", new Uint8Array(p3))).bytes).metadata()).icc);
  const prog = await ready("a.jpg", new Uint8Array(await sharp(await picture(300, 200)).jpeg({ progressive: true }).toBuffer()));
  assert.equal(await corners(prog.bytes), await corners(await picture(300, 200)));
});

await test("the image service down, answering something else, or the day's transforms used: too large isn't kept, small enough is, without its location; the reason is said", async () => {
  const raw = (w: number, h: number) => sharp(Buffer.alloc(w * h * 3).map((_, i) => ((i * 2654435761) >>> 24) & 0xff), { raw: { width: w, height: h, channels: 3 } });
  const big = new Uint8Array(await raw(2400, 1800).jpeg({ quality: 90 }).withExif({ IFD0: { Make: "SECRETCAM" } }).toBuffer());
  assert.ok(big.byteLength > MAX_IMAGE_BYTES);
  const fine = await phone("jpeg", 2400, 1500, 6);
  assert.ok(fine.byteLength < MAX_IMAGE_BYTES);
  for (const [m, why] of [["throws", /image service/], ["page", /image service/], ["limit", /300 image transforms of today/], ["none", /right now/]] as [string, RegExp][]) {
    fresh();
    if (m === "limit") count = IMAGE_TRANSFORM_DAILY.paid;
    else if (m !== "none") mode = m as any;
    const d = m === "none" ? { ...deps, images: undefined } : deps;
    const no: any = await readyPhoto(d, "a.jpg", big);
    assert.match(no.reason, why, m);
    assert.match(no.reason, /wasn't saved/);
    const r: any = await readyPhoto(d, "a.jpg", fine);
    assert.match(r.note, /kept at its own size/);
    assert.match(r.note, why);
    await clean(r.bytes);
    assert.equal(await corners(r.bytes), await corners(fine));
  }
  // It hands back what it got (as Cloudflare does with an animation over its limit): cleaned all the same
  fresh();
  mode = "asis";
  await clean((await ready("a.jpg", fine)).bytes);
});

await test("still too large at 2000 pixels: once more, smaller", async () => {
  fresh();
  const b = new Uint8Array(await sharp(Buffer.alloc(2600 * 2600 * 3).map((_, i) => ((i * 2654435761) >>> 24) & 0xff), { raw: { width: 2600, height: 2600, channels: 3 } }).png({ compressionLevel: 1 }).toBuffer());
  const r: any = await readyPhoto(deps, "a.png", b);
  assert.equal(asked.length, b.byteLength > 20 * 1024 * 1024 ? 0 : 2, String(b.byteLength));
  if (asked.length) assert.deepEqual([asked[1].width, asked[1].quality, count], [1400, 70, 2]), assert.ok(r.bytes);
});

await test("a .heic becomes a .jpg, also one called .jpg, and a JPEG called .heic; without the service it isn't saved", async () => {
  // (its first bytes only: the service plays the rest)
  const heic = new Uint8Array(2000);
  heic.set(new TextEncoder().encode("\0\0\0\x24ftypheic\0\0\0\0mif1heicSECRET"));
  for (const [name, b] of [["IMG_1.HEIC", heic], ["a.jpg", heic]] as const) {
    fresh();
    heicAs = Buffer.from(await phone("jpeg", 2400, 1500, 6));
    const r = await ready(name, b);
    assert.equal(r.path, name === "a.jpg" ? name : "IMG_1.jpg");
    const m = await sharp(r.bytes).metadata();
    assert.deepEqual([m.format, m.width, m.height], ["jpeg", 1250, 2000]);
    await clean(r.bytes);
  }
  fresh();
  const j = await ready("b.heic", await phone("jpeg", 300, 200));
  assert.equal(j.path, "b.jpg");
  assert.match(j.note!, /saved as \.jpg/);
  mode = "throws";
  assert.match(((await readyPhoto(deps, "c.heic", heic)) as any).reason, /has to become a \.jpg, but .*wasn't saved/);
  assert.match(((await readyPhoto(deps, "c.heic", new TextEncoder().encode("hello"))) as any).reason, /not a valid \.heic/);
});

await test("left as they are: GIF, ICO, SVG, an animated WebP's size; a damaged photo with details and an .avif with them are refused", async () => {
  for (const t of ["apps/x/a.gif", "apps/x/favicon.ico", "apps/x/a.svg", "brand/a.jpg", "apps/a.jpg"]) assert.equal(isAppPhoto(t), false, t);
  for (const t of ["apps/x/a.JPG", "apps/x/i/a.webp", "apps/x/a.heif", "apps/x/a.avif"]) assert.equal(isAppPhoto(t), true, t);
  assert.equal(photoPath("i/a.HEIC"), "i/a.jpg");
  fresh();
  const frames = await Promise.all([60, 61].map(async (h) => sharp(await picture(2200, h)).resize(2200, 60, { fit: "cover" }).negate(h > 60).png().toBuffer()));
  const anim = await sharp(frames, { join: { animated: true } }).webp({ loop: 0 }).withExif({ IFD0: { Make: "SECRETCAM" } }).toBuffer();
  assert.equal((await sharp(anim).metadata()).pages, 2);
  const r = await ready("a.webp", new Uint8Array(anim));
  await clean(r.bytes);
  assert.equal((await sharp(r.bytes).metadata()).pages, 2);
  assert.equal(asked.length, 0);
  for (const [kind, name] of KINDS) {
    const whole = await phone(kind, 300, 200);
    const cut = whole.slice(0, kind === "jpeg" ? 300 : whole.length - 20);
    const out: any = await readyPhoto(deps, name, cut);
    if (out.reason) assert.match(out.reason, /damaged/);
    else await assert.doesNotReject(async () => assert.ok(!Buffer.from(out.bytes).includes("SECRET")));
  }
  const avif = await sharp(await picture(200, 100)).avif().toBuffer();
  assert.equal((await ready("a.avif", new Uint8Array(avif))).note, null);
  const told = await sharp(await picture(200, 100)).avif().withExif({ IFD0: { Make: "SECRETCAM" } }).toBuffer();
  assert.match(((await readyPhoto(deps, "a.avif", new Uint8Array(told))) as any).reason, /camera details/);
  assert.equal(readPhoto(new Uint8Array([0xff, 0xd8, 0xff]), "jpeg"), null);
});

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
