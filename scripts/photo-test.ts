// Checks for photos on their way into an app's folder (src/capabilities/files/
// photo.ts): node scripts/check.mjs file-transfer (with file-transfer-test).
// Real JPEG, PNG and WebP files made with sharp, with a location in them;
// the Images binding played by sharp, with the flip and turn order
// Cloudflare documents, and leaving a copyright tag in as it does.
// Not here: a real .heic (sharp doesn't write them), Cloudflare itself.
import assert from "node:assert/strict";
import sharp from "sharp";
import { detailsNote, isAppPhoto, photoPath, readPhoto, readyPhoto } from "../src/capabilities/files/photo";
import { CHAT_PHOTOS_PER_DAY } from "../src/platform/caps";
import { MAX_IMAGE_BYTES } from "../src/platform/doc-store";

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
const counted = new Set<string>();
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
      first: async () => (a.forEach((x) => /:c1$/.test(x) && counted.add(x)), /daily_cap/.test(q) ? (count < Math.max(...a.filter((x) => typeof x === "number")) ? { n: ++count } : null) : null),
      run: async () => (/usage_event/.test(q) && recorded++, { meta: { changes: 1 }, results: [] }),
      all: async () => ({ results: [] })
    })
  })
} as any;
const deps = { images: images as any, db, companyId: "c1", paid: false };
const fresh = () => ((asked = []), (mode = "ok"), (count = 0), (recorded = 0), (heicAs = null));

// ---------- The photos ----------

type Kind = "jpeg" | "png" | "webp";
const KINDS: [Kind, string][] = [["jpeg", "a.jpg"], ["png", "a.png"], ["webp", "a.webp"]];
/** Bytes that don't compress, the same each run */
let seed = 1;
const random = () => ((seed ^= seed << 13), (seed ^= seed >>> 17), (seed ^= seed << 5), seed & 0xff);
// Red, green / blue, white: which way is up can be seen at the corners
const RED = [255, 0, 0], GREEN = [0, 255, 0], BLUE = [0, 0, 255], WHITE = [255, 255, 255];
async function picture(w: number, h: number, noise = 0): Promise<Buffer> {
  const raw = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(y < h / 2 ? (x < w / 2 ? RED : GREEN) : x < w / 2 ? BLUE : WHITE, (y * w + x) * 3);
  if (noise) for (let i = 0; i < raw.length; i++) raw[i] = Math.abs(raw[i] - (random() & noise));
  return sharp(raw, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
}
const XMP = '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:exif="http://ns.adobe.com/exif/1.0/" exif:GPSLatitude="52,22.0N" exif:UserComment="SECRETXMP"/></rdf:RDF></x:xmpmeta>';
async function phone(kind: Kind, w: number, h: number, orientation = 1, noise = 0): Promise<Uint8Array> {
  const b = await sharp(await picture(w, h, noise))
    .toFormat(kind, kind === "png" ? {} : { quality: noise ? 100 : 90 })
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
  for (const s of ["SECRET", "KEPTBYTHEM", "xmpmeta"]) assert.ok(!Buffer.from(b).includes(s), s);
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

await test("a JPEG of more than 4 million pixels, and any photo over 1.4 MB, is made smaller by its pixels in all; none of its details, also not what the image service leaves in", async () => {
  for (const [kind, name] of KINDS) {
    fresh();
    const b = kind === "jpeg" ? await phone(kind, 3000, 1500) : await phone(kind, 2600, 1700, 1, 0x3f);
    assert.equal(b.byteLength > MAX_IMAGE_BYTES, kind !== "jpeg");
    const r = await ready(name, b);
    const m = await sharp(r.bytes).metadata();
    const px = m.width! * m.height!;
    assert.equal(m.format, kind);
    if (asked.length === 1) assert.ok(px <= 4_000_000 && px > 3_900_000, `${m.width} x ${m.height}`);
    else assert.ok(asked.length === 2 && px <= 2_000_000 && px > 1_900_000, `${m.width} x ${m.height}`);
    await clean(r.bytes);
    assert.deepEqual([asked[0].format, asked[0].quality], ["image/" + kind, 80]);
    assert.ok(!asked[0].input.includes("SECRET"), "its location isn't sent to the service");
    assert.deepEqual([count, recorded], [asked.length, asked.length]);
    assert.ok(r.note!.includes(`(${m.width} x ${m.height} pixels)`), r.note!);
  }
  assert.deepEqual([...counted], ["chat_photo:c1"], "a count of its own, not the live app's");
});

await test("a tall menu, a sprite sheet and a texture (PNG, WebP) keep every pixel, whatever their size, while they are under 1.4 MB; only their details go", async () => {
  for (const [w, h] of [[1080, 8000], [4096, 256], [2048, 2048]])
    for (const kind of ["png", "webp"] as const) {
      fresh();
      const b = await phone(kind, w, h);
      assert.ok(b.byteLength <= MAX_IMAGE_BYTES, `${kind} ${w} x ${h}: ${b.byteLength}`);
      const r = await ready("a." + kind, b);
      await clean(r.bytes);
      assert.equal(asked.length + count, 0);
      const px = (x: Uint8Array) => sharp(x).raw().toBuffer();
      assert.ok((await px(r.bytes)).equals(await px(b)), `${kind} ${w} x ${h}`);
    }
  fresh();
  const wide = await phone("png", 4096, 256, 1, 0x7f);
  assert.ok(wide.byteLength > MAX_IMAGE_BYTES);
  const m = await sharp((await ready("a.png", wide)).bytes).metadata();
  assert.deepEqual([m.width, m.height, asked.length > 0], [4096, 256, true]);
});

await test("the way up is right for all eight orientations, small (the tag kept) and large (turned)", async () => {
  for (const [kind, name] of KINDS)
    for (let o = 1; o <= 8; o++)
      for (const large of [false, true]) {
        // (sharp doesn't turn a PNG by its tag: compared with the same JPEG)
        if (kind === "png" && !large) continue;
        const [w, h] = !large ? [320, 200] : kind === "jpeg" ? [2600, 1700] : [1900, 1300];
        fresh();
        const b = await phone(kind, w, h, o, large && kind !== "jpeg" ? 0x3f : 0);
        const r = await ready(name, b);
        await clean(r.bytes);
        assert.equal(await corners(r.bytes), await corners(await phone("jpeg", w, h, o)), `${kind} ${o} ${w}`);
        assert.equal(asked.length > 0, large);
      }
  const p = await ready("a.png", await phone("png", 320, 200, 6));
  assert.equal((await sharp(p.bytes).metadata()).orientation, 6, "a small PNG keeps the tag, with a right checksum");
});

await test("a JPEG with bytes between its parts that a decoder skips is read as one; its details go", async () => {
  const whole = await phone("jpeg", 400, 300);
  // Before each part up to the picture's data (not the first: FF D8 FF is what a JPEG is known by)
  const parts: Buffer[] = [Buffer.from(whole.subarray(0, 2))];
  let at = 2;
  for (; whole[at + 1] !== 0xda; ) {
    const end = at + 2 + ((whole[at + 2] << 8) | whole[at + 3]);
    parts.push(Buffer.from(at > 2 ? [0x00, 0x13, 0xff] : []), Buffer.from(whole.subarray(at, end)));
    at = end;
  }
  const b = new Uint8Array(Buffer.concat([...parts, Buffer.from(whole.subarray(at))]));
  const px = (x: Uint8Array) => sharp(x, { failOn: "none" }).raw().toBuffer();
  assert.ok((await px(b)).equals(await px(whole)), "a normal decoder takes it");
  fresh();
  const r = await ready("a.jpg", b);
  assert.equal(asked.length, 0);
  await clean(r.bytes);
  assert.ok((await px(r.bytes)).equals(await px(whole)));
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
  const raw = (w: number, h: number) => sharp(Buffer.alloc(w * h * 3).map((_, i) => random()), { raw: { width: w, height: h, channels: 3 } });
  const big = new Uint8Array(await raw(2400, 1800).jpeg({ quality: 90 }).withExif({ IFD0: { Make: "SECRETCAM" } }).toBuffer());
  assert.ok(big.byteLength > MAX_IMAGE_BYTES);
  const fine = await phone("jpeg", 2600, 1700, 6);
  assert.ok(fine.byteLength < MAX_IMAGE_BYTES);
  for (const [m, why] of [["throws", /image service/], ["page", /image service/], ["limit", /100 photos of today/], ["none", /right now/]] as [string, RegExp][]) {
    fresh();
    if (m === "limit") count = CHAT_PHOTOS_PER_DAY;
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

await test("still too large at 4 million pixels: once more, at half", async () => {
  fresh();
  const b = new Uint8Array(await sharp(Buffer.alloc(2600 * 2600 * 3).map((_, i) => random()), { raw: { width: 2600, height: 2600, channels: 3 } }).png({ compressionLevel: 1 }).toBuffer());
  const r: any = await readyPhoto(deps, "a.png", b);
  assert.equal(asked.length, b.byteLength > 20 * 1024 * 1024 ? 0 : 2, String(b.byteLength));
  if (asked.length) assert.deepEqual([asked[1].width, asked[1].quality, count], [1414, 70, 2]), assert.ok(r.bytes);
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
    assert.deepEqual([m.format, m.width, m.height], ["jpeg", 1443, 2309]);
    await clean(r.bytes);
  }
  // Its header says its size (a tile's, then the whole picture's): a panorama by its pixels
  const ispe = (w: number, h: number) => {
    const x = Buffer.alloc(20);
    x.writeUInt32BE(20, 0), x.write("ispe", 4), x.writeUInt32BE(w, 12), x.writeUInt32BE(h, 16);
    return x;
  };
  fresh();
  heicAs = Buffer.from(await phone("jpeg", 900, 300));
  await ready("pano.heic", new Uint8Array(Buffer.concat([heic, ispe(512, 512), ispe(9000, 3000), heic])));
  assert.equal(asked[0].width, 3464);
  fresh();
  const j = await ready("b.heic", await phone("jpeg", 300, 200));
  assert.equal(j.path, "b.jpg");
  assert.match(j.note!, /saved as \.jpg/);
  mode = "throws";
  assert.match(((await readyPhoto(deps, "c.heic", heic)) as any).reason, /has to become a \.jpg, but .*wasn't saved/);
  assert.match(((await readyPhoto(deps, "c.heic", new TextEncoder().encode("hello"))) as any).reason, /not a valid \.heic/);
});

await test("left as they are: GIF, ICO, SVG, an animated WebP's size; a damaged photo never keeps its details; an .avif does, and the answer says so", async () => {
  for (const t of ["apps/x/a.gif", "apps/x/favicon.ico", "apps/x/a.svg", "brand/a.jpg", "apps/a.jpg"]) assert.equal(isAppPhoto(t), false, t);
  for (const t of ["apps/x/a.JPG", "apps/x/i/a.webp", "apps/x/a.heif", "apps/x/a.avif", "apps/x/a.jfif"]) assert.equal(isAppPhoto(t), true, t);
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
    else assert.ok(!Buffer.from(out.bytes).includes("SECRET"));
  }
  const avif = await sharp(await picture(200, 100)).avif().toBuffer();
  assert.equal((await ready("a.avif", new Uint8Array(avif))).note, null);
  const told = await sharp(await picture(200, 100)).avif().withExif({ IFD0: { Make: "SECRETCAM" } }).toBuffer();
  const kept = await ready("a.avif", new Uint8Array(told));
  assert.deepEqual(Buffer.from(kept.bytes), told);
  assert.match(kept.note!, /camera details in it.*weren't removed/);
  assert.equal(readPhoto(new Uint8Array([0xff, 0xd8, 0xff]), "jpeg"), null);
});

await test("a JPEG with fill bytes before its restart markers keeps its whole picture; one read differently than it was written is kept as it was, with a note", async () => {
  // 64 x 48, red, green, blue and white, a restart marker after every block
  // (Pillow's restart_marker_blocks: sharp doesn't write them)
  const plain = Buffer.from("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABQODxIPDRQSEBIXFRQYHjIhHhwcHj0sLiQySUBMS0dARkVQWnNiUFVtVkVGZIhlbXd7gYKBTmCNl4x9lnN+gXz/2wBDARUXFx4aHjshITt8U0ZTfHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHz/wAARCAAwAEADASIAAhEBAxEB/8QAFwABAQEBAAAAAAAAAAAAAAAAAAUGBP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAXAQEBAQEAAAAAAAAAAAAAAAAFBgAE/8QAGhEBAAMBAQEAAAAAAAAAAAAAABVioeEUY//dAAQAAf/aAAwDAQACEQMRAD8AlAD1g//QlAD1g//R6QE+ln//0ukBPpZ//9OUJgQhPpnSkvTeP//UlCYEIT6Z0pL03j//1ekaoH+K2C462df/1ukaoH+K2C462df/18uAsHO//9DLgLBzv//R2YDM/9LZgMz/2Q==", "base64");
  const exif = Buffer.concat([Buffer.from([0xff, 0xe1, 0, 18]), Buffer.from("Exif\0\0SECRETCAM\0")]);
  const scan = plain.indexOf(Buffer.from([0xff, 0xda]));
  const out: number[] = [];
  let restarts = 0;
  for (let i = scan; i < plain.length; i++) {
    if (plain[i] === 0xff && plain[i + 1] >= 0xd0 && plain[i + 1] <= 0xd7) restarts++, out.push(0xff, 0xff);
    out.push(plain[i]);
  }
  assert.ok(restarts > 8);
  const b = new Uint8Array(Buffer.concat([plain.subarray(0, 2), exif, plain.subarray(2, scan), Buffer.from(out)]));
  const px = (x: Uint8Array) => sharp(x).raw().toBuffer();
  assert.ok((await px(b)).equals(await px(plain)), "a normal decoder takes it");
  fresh();
  const r = await ready("a.jpg", b);
  assert.deepEqual(Buffer.from(r.bytes), Buffer.concat([plain.subarray(0, scan), Buffer.from(out)]), "only the details are gone");
  assert.equal(r.note, "location and other camera details removed");
  // The net: after a part between two scans, something we don't know
  const end = b.length - 2;
  const odd = new Uint8Array(Buffer.concat([b.subarray(0, end), Buffer.from([0xff, 0xfe, 0, 4, 65, 66, 0x12, 0x34]), b.subarray(end)]));
  const kept = await ready("a.jpg", odd);
  assert.deepEqual(Buffer.from(kept.bytes), Buffer.from(odd));
  assert.match(kept.note!, /^it may have camera details.*weren't removed/);
  assert.equal(asked.length, 0);
});

await test("what is saved as it came says so when it has camera details, or when we can't tell; a file without any has no note", async () => {
  const u8 = (b: Buffer) => new Uint8Array(b);
  const flat = () => sharp({ create: { width: 60, height: 40, channels: 3, background: "#39c" } });
  const note = /^it may have camera details in it, such as where it was taken, and these weren't removed/;
  // An AVIF's details are named in its "meta" box, which may come after the picture
  const told = await flat().avif().withExif({ IFD0: { Make: "SECRETCAM" } }).toBuffer();
  const boxes: Record<string, Buffer> = {};
  for (let at = 0; at < told.length; at += told.readUInt32BE(at)) boxes[told.toString("latin1", at + 4, at + 8)] = told.subarray(at, at + told.readUInt32BE(at));
  const after = u8(Buffer.concat([boxes.ftyp, boxes.mdat, boxes.meta]));
  assert.equal(after.length, told.length);
  assert.match((await ready("a.avif", after)).note!, note);
  const gif = await flat().gif().toBuffer();
  const xmp = Buffer.concat([Buffer.from([0x21, 0xff, 11]), Buffer.from("XMP DataXMP"), Buffer.from([XMP.length]), Buffer.from(XMP), Buffer.from([0])]);
  const comment = Buffer.concat([Buffer.from([0x21, 0xfe, 4]), Buffer.from("home"), Buffer.from([0])]);
  const more = (x: Buffer) => u8(Buffer.concat([gif.subarray(0, -1), x, gif.subarray(-1)]));
  const loop = await sharp(await Promise.all(["#000", "#fff"].map((background) => sharp({ create: { width: 20, height: 20, channels: 3, background } }).png().toBuffer())), { join: { animated: true } }).gif({ loop: 0 }).toBuffer();
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 16]), Buffer.from("ftypisom\0\0\0\0")]);
  for (const [path, b, has] of [
    ["a.gif", u8(gif), false],
    ["loop.gif", u8(loop), false],
    ["xmp.gif", more(xmp), true],
    ["comment.gif", more(comment), true],
    ["team.jpg", await phone("jpeg", 60, 40), true],
    ["team.jfif", await phone("jpeg", 60, 40), true],
    ["team.bin", await phone("webp", 60, 40), true],
    ["clean.jpg", u8(await flat().jpeg().toBuffer()), false],
    ["clean.png", u8(await flat().png().toBuffer()), false],
    ["cut.jpg", (await phone("jpeg", 60, 40)).slice(0, 300), true],
    ["a.tif", u8(await flat().tiff().toBuffer()), true],
    ["clip.mp4", u8(mp4), true],
    ["memo.m4a", u8(mp4), true],
    ["a.heic", u8(Buffer.concat([Buffer.from("\0\0\0\x18ftypheic\0\0\0\0mif1heic"), Buffer.from("Exif")])), true],
    ["a.svg", u8(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), false],
    ["photo.svg", u8(Buffer.from('<svg><image href="data:image/jpeg;base64,AAAA"/></svg>')), true],
    ["a.pdf", u8(Buffer.from("%PDF-1.4")), false],
    ["photo.pdf", u8(Buffer.concat([Buffer.alloc(1048570), Buffer.from("Exif\0\0MM")])), true],
    ["a.md", u8(Buffer.from("# Hello")), false]
  ] as [string, Uint8Array, boolean][]) {
    const n = detailsNote(path, b);
    has ? assert.match(n ?? "", note, path) : assert.equal(n, null, path);
  }
});

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
