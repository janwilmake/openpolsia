// readFile on a company file (R2, files.ts) or a PDF kept as a document:
// its text for the founder's AI, not only a download link. Text files as
// they are; PDF, Word, Excel, OpenDocument, Numbers and HTML through
// Workers AI's toMarkdown (free for these; images embedded in them are not
// described); an image is described by toMarkdown's vision model (that
// costs: a daily cap of its own and a usage_event). An agent gets an image
// of up to SHOW_IMAGE_BYTES itself, as an MCP image block, instead.
//
// This runs in the company DO (128 MB, shared by the isolate), so nothing
// large is held: a text file is read one page at a time (an R2 range read
// of TEXT_PAGE_BYTES, offset in bytes), never whole. A file converted is
// at most MAX_CONVERT_BYTES, held once (as a Blob); of its text at most
// MAX_KEPT_CHARS are kept, copied off the whole, and the kept texts of an
// isolate together stay under MAX_CACHE_CHARS (oldest out first), so the
// next part of a long one (offset in characters) costs no new conversion.
//
// The file is read through the files API (mcp-files.ts filesApi), so its
// daily reads count as listFiles' do. Each conversion takes one of the
// company's CONVERSIONS_PER_DAY. Every answer is between untrusted markers:
// a file is outside text (an upload, an app's visitor's file).
//
// Only readFile (tools/documents.ts) imports this: it comes with the
// Worker's second part, not with what serves apps.
import { MB, parseFilesTarget } from "../capabilities/files/files";
import { reserveDailyLimit } from "../platform/caps";
import { wrapDocument } from "../platform/cards";
import { apiPath, filesApi } from "./mcp-files";
import { IMAGE_UNTRUSTED, SHOW_IMAGE_BYTES, shownImage } from "../capabilities/hosting/app-browser-tool";
import { oneLine, type ToolContext } from "./tools/context";
import { outsideEuRefusal } from "../platform/outside-eu";

/** Characters of converted text in one answer (about 10,000 tokens) */
export const READ_CHARS = 40_000;
/** Bytes of a text file in one answer (one range read) */
export const TEXT_PAGE_BYTES = 48_000;
/** The largest file converted (a larger one: listFiles with path, a download link) */
export const MAX_CONVERT_BYTES = 10 * MB;
/** Characters kept of one conversion; the rest is cut (the answer says so) */
export const MAX_KEPT_CHARS = 2_000_000;
/** Characters kept of all conversions in one isolate */
export const MAX_CACHE_CHARS = 8_000_000;
/** Conversions (toMarkdown) per company and UTC day, key file_convert:<companyId> */
export const CONVERSIONS_PER_DAY = { free: 200, paid: 2_000 } as const;
/** Images described per company and UTC day (Workers AI's vision model),
 *  key file_describe:<companyId>; also counted in CONVERSIONS_PER_DAY */
export const DESCRIPTIONS_PER_DAY = { free: 20, paid: 200 } as const;
/** What a description costs us, rounded up (detr-resnet-50 and
 *  gemma-4-26b-a4b-it: about 1,500 tokens in, 300 out) */
export const DESCRIBE_COST_USD = 0.001;
const DESCRIBE_MODEL = "@cf/google/gemma-4-26b-a4b-it";

const TEXT_EXT = /\.(txt|text|md|markdown|csv|tsv|json|jsonl|ndjson|xml|ya?ml|log|ics|vcf|svg|css|[cm]?js|tsx?|jsx|toml|ini|sql|srt|vtt|rtf)$/i;
const CONVERT_EXT = /\.(pdf|docx|xlsx|xlsm|xlsb|xls|et|ods|odt|numbers|html?)$/i;
const IMAGE_EXT = /\.(jpe?g|png|webp|gif|bmp)$/i;
const READS = "PDF, Word (.docx), Excel, OpenDocument, Numbers, HTML, CSV and other text, and images (shown; a large one described)";
const LINK = "listFiles with path gives a download link";

type Kind = "text" | "convert" | "image";

/** How a file is read: by its name, else its content type; null: not at all */
export function readKind(path: string, contentType: string): Kind | null {
  const type = contentType.split(";")[0].trim().toLowerCase();
  if (TEXT_EXT.test(path)) return "text";
  if (CONVERT_EXT.test(path)) return "convert";
  if (IMAGE_EXT.test(path)) return "image";
  if (type === "text/html" || type === "application/pdf") return "convert";
  if (type.startsWith("text/") || /^application\/([\w.+-]*\+)?(json|xml)$/.test(type) || type === "image/svg+xml") return "text";
  if (/^image\/(jpeg|png|webp|gif|bmp)$/.test(type)) return "image";
  return null;
}

/** The bit of env.AI used here */
interface MarkdownAi {
  toMarkdown(file: { name: string; blob: Blob }, options?: Record<string, unknown>): Promise<{ format: string; data?: string; error?: string }>;
}

// ---------- The kept texts ----------

/** The last conversions, oldest first (module memory is shared by the
 *  objects of one isolate: the company is in the key) */
const kept = new Map<string, { text: string; cut: boolean }>();
let keptTotal = 0;
/** Characters kept now (for the checks) */
export const keptChars = () => keptTotal;

function keep(key: string, text: string, cut: boolean) {
  const old = kept.get(key);
  if (old) (kept.delete(key), (keptTotal -= old.text.length));
  kept.set(key, { text, cut });
  keptTotal += text.length;
  for (const [k, v] of kept) {
    if (keptTotal <= MAX_CACHE_CHARS) break;
    kept.delete(k);
    keptTotal -= v.text.length;
  }
}

/** At most MAX_KEPT_CHARS of it, in a string of its own: a slice would keep
 *  the whole text alive */
function own(text: string): { text: string; cut: boolean } {
  if (text.length <= MAX_KEPT_CHARS) return { text, cut: false };
  return { text: new TextDecoder().decode(new TextEncoder().encode(text.slice(0, MAX_KEPT_CHARS))), cut: true };
}

async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------- Conversion ----------

/** The text of a file converted (or described), or why not. key: the
 *  file's version, for the kept texts; blob: its bytes, taken only when
 *  it has to be converted (an Error: why they can't be) */
async function converted(ctx: ToolContext, key: string, name: string, kind: "convert" | "image", blob: () => Promise<Blob>): Promise<{ text: string; cut: boolean } | { error: string }> {
  const ai = (ctx.env?.AI ?? ctx.ai) as unknown as MarkdownAi | undefined;
  if (typeof ai?.toMarkdown !== "function") return { error: `Reading this kind of file isn't available here: ${LINK}.` };
  const had = kept.get(key);
  if (had) {
    keep(key, had.text, had.cut);
    return had;
  }
  // An image is described by a model: in an EU company, only after the founder's yes (outside-eu.ts)
  const outside = kind === "image" ? await outsideEuRefusal(ctx.db, ctx.companyId, "ai") : null;
  if (outside) return { error: `${outside} Or look at it yourself: ${LINK}.` };
  let file: Blob;
  try {
    file = await blob();
  } catch (e) {
    return { error: String((e as Error)?.message || e) };
  }
  const tier = ctx.paidSubscriber ? "paid" : "free";
  if (!(await reserveDailyLimit(ctx.db, `file_convert:${ctx.companyId}`, CONVERSIONS_PER_DAY[tier]))) {
    return { error: `The daily limit of ${CONVERSIONS_PER_DAY[tier]} files read as text is reached. Try again tomorrow.` };
  }
  if (kind === "image" && !(await reserveDailyLimit(ctx.db, `file_describe:${ctx.companyId}`, DESCRIPTIONS_PER_DAY[tier]))) {
    return { error: `The daily limit of ${DESCRIPTIONS_PER_DAY[tier]} images described is reached. Try again tomorrow, or look at it yourself: ${LINK}.` };
  }
  let out: Awaited<ReturnType<MarkdownAi["toMarkdown"]>>;
  try {
    // No descriptions of images inside a document: those cost
    out = await ai.toMarkdown(
      { name: name.split("/").pop() || "file", blob: file },
      { conversionOptions: { pdf: { images: { convert: false } }, docx: { images: { convert: false } }, html: { images: { convert: false, convertOGImage: false } } } }
    );
  } catch (e) {
    console.error("toMarkdown failed", String(e).slice(0, 200));
    return { error: `Couldn't read the file as text right now. Try again, or ${LINK}.` };
  }
  if (kind === "image") await recordDescription(ctx.db, ctx.companyId);
  if (out?.format === "error" || typeof out?.data !== "string") {
    return { error: `Couldn't read it as text${out?.error ? ` (${oneLine(out.error, 200)})` : ""}: ${LINK}.` };
  }
  const text = own(out.data);
  keep(key, text.text, text.cut);
  return text;
}

async function recordDescription(db: D1Database, companyId: string): Promise<void> {
  try {
    await db
      .prepare(`INSERT INTO usage_event (id, created_at, company_id, kind, model, cost_usd) VALUES (?, ?, ?, 'file_describe', ?, ?)`)
      .bind(crypto.randomUUID(), new Date().toISOString(), companyId, DESCRIBE_MODEL, DESCRIBE_COST_USD)
      .run();
  } catch (e) {
    console.error("recordDescription failed", e);
  }
}

/** One part of a converted text, between untrusted markers, and how to read on */
function part(what: string, got: { text: string; cut: boolean }, offset: number, readOn: (offset: number) => string) {
  const text = got.text;
  const total = text.length;
  const from = Math.min(Math.max(0, Math.floor(offset || 0)), total);
  let to = Math.min(total, from + READ_CHARS);
  // (not between the two halves of one character)
  if (to < total && /[\ud800-\udbff]/.test(text[to - 1])) to--;
  const shown = wrapDocument(what, text.slice(from, to));
  return {
    content: shown.text,
    ...(shown.left ? { leftOut: `Left out of this text: ${shown.left}.` } : {}),
    characters: total,
    ...(from || to < total ? { shown: { from, to } } : {}),
    ...(to < total ? { more: `${total - to} characters more: ${readOn(to)}` } : {}),
    ...(got.cut ? { cut: `The text is cut at ${MAX_KEPT_CHARS} characters: for the rest, ${LINK}.` } : {}),
    ...(from >= total && total ? { note: `offset is past the end (${total} characters).` } : {})
  };
}

// ---------- Text, a page at a time ----------

/** Where the last whole UTF-8 character of these bytes ends */
function wholeEnd(b: Uint8Array): number {
  for (let i = b.length - 1; i >= Math.max(0, b.length - 4); i--) {
    const c = b[i];
    if ((c & 0xc0) === 0x80) continue;
    const n = c >= 0xf0 ? 4 : c >= 0xe0 ? 3 : c >= 0xc0 ? 2 : 1;
    return i + n > b.length ? i : b.length;
  }
  return b.length;
}

async function textPage(ctx: ToolContext, p: string, size: number, offset: number, about: Record<string, unknown>) {
  const what = `file "${oneLine(p, 100)}" in the company's files, as text`;
  const from = Math.min(Math.max(0, Math.floor(offset || 0)), size);
  if (from >= size) return { ...about, content: wrapDocument(what, "").text, ...(size ? { note: `offset is past the end (${size} bytes).` } : {}) };
  const last = Math.min(size, from + TEXT_PAGE_BYTES) - 1;
  const res = await filesApi(ctx, "GET", apiPath(p), { range: `bytes=${from}-${last}` });
  if (!res.ok) return { ...about, error: String(((await res.json().catch(() => ({}))) as { error?: string }).error || "Couldn't read the file.") };
  const bytes = new Uint8Array(await res.arrayBuffer());
  // Whole characters only: a page starts after a cut one, ends before one
  let start = 0;
  while (from && start < 3 && start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
  let end = from + bytes.length < size ? wholeEnd(bytes) : bytes.length;
  if (end <= start) end = bytes.length;
  const to = from + end;
  const shown = wrapDocument(what, new TextDecoder().decode(bytes.subarray(start, end)));
  return {
    ...about,
    content: shown.text,
    ...(shown.left ? { leftOut: `Left out of this text: ${shown.left}.` } : {}),
    ...(from + start || to < size ? { shown: { fromByte: from + start, toByte: to } } : {}),
    ...(to < size ? { more: `${size - to} bytes more: readFile {id: ${JSON.stringify(p)}, offset: ${to}}` } : {})
  };
}

// ---------- readFile ----------

/** readFile of a path with no document: the company file there, as text.
 *  null when no file is there (or files aren't available here) */
export async function readCompanyFile(ctx: ToolContext, path: string, offset = 0): Promise<Record<string, unknown> | null> {
  const p = String(path || "").trim().replace(/^\/+/, "");
  if (!ctx.env?.FILES || !p) return null;
  const t = parseFilesTarget(apiPath(p));
  if ("error" in t || t.folder) return null;
  if (t.scope.kind === "app" && !ctx.apps?.hasApp(t.scope.app)) return null;
  const head = await filesApi(ctx, "HEAD", apiPath(p));
  if (head.status === 404) return null;
  if (!head.ok) return { error: String(((await head.json().catch(() => ({}))) as { error?: string }).error || "Couldn't read the file.") };
  const size = Number(head.headers.get("content-length")) || 0;
  const contentType = head.headers.get("content-type") || "application/octet-stream";
  const kind = readKind(p, contentType);
  const about = { path: p, kind: "file", contentType, bytes: size };
  if (!kind) return { ...about, error: `${p} can't be read as text (${oneLine(contentType, 80)}): ${READS} can; ${LINK}.` };
  if (kind === "text") return textPage(ctx, p, size, offset, about);
  // An image an agent can look at: shown, not described (an app's
  // env.COMPANY gets the description)
  if (kind === "image" && ctx.mcp && !ctx.mcp.app && size <= SHOW_IMAGE_BYTES) {
    const res = await filesApi(ctx, "GET", apiPath(p));
    const image = res.ok ? shownImage(new Uint8Array(await res.arrayBuffer())) : (res.body?.cancel().catch(() => {}), null);
    if (image && image !== "large") return { ...about, ...image, note: `The image is in this answer. ${IMAGE_UNTRUSTED}` };
  }
  if (size > MAX_CONVERT_BYTES) return { ...about, error: `${p} is larger than ${MAX_CONVERT_BYTES / MB} MB, the most converted to text: ${LINK}.` };
  // Its version: the same path, size and time as a text kept
  const key = `${ctx.companyId}:file:${p}:${size}:${head.headers.get("last-modified") || ""}`;
  const got = await converted(ctx, key, p, kind, async () => {
    const res = await filesApi(ctx, "GET", apiPath(p));
    if (!res.ok) throw new Error(String(((await res.json().catch(() => ({}))) as { error?: string }).error || "Couldn't read the file."));
    // (held once, as the Blob toMarkdown takes)
    return res.blob();
  });
  if ("error" in got) return { ...about, error: got.error };
  const what = `file "${oneLine(p, 100)}" in the company's files, ${kind === "image" ? "an image described by AI" : "converted to text"}`;
  return { ...about, ...part(what, got, offset, (at) => `readFile {id: ${JSON.stringify(p)}, offset: ${at}}`) };
}

/** A PDF kept as a document (base64): its text, or null for other kinds */
export async function readBinaryDocument(ctx: ToolContext, doc: { id: string; title: string; content: string }, offset = 0): Promise<Record<string, unknown> | null> {
  const title = String(doc.title);
  // (the one kind of document kept as base64 that converts)
  if (!/\.pdf$/i.test(title)) return null;
  const content = String(doc.content).replace(/\s+/g, "");
  if (content.length * 0.75 > MAX_CONVERT_BYTES) return { error: `${title} is larger than ${MAX_CONVERT_BYTES / MB} MB, the most converted to text.` };
  let bytes: Uint8Array<ArrayBuffer> | null;
  try {
    bytes = Uint8Array.from(atob(content), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
  const key = `${ctx.companyId}:doc:${await sha256(bytes)}`;
  const got = await converted(ctx, key, title, "convert", async () => {
    // (the Blob is the one copy held while it converts)
    const b = new Blob([bytes!], { type: "application/pdf" });
    bytes = null;
    return b;
  });
  if ("error" in got) return { error: got.error };
  return part(`document "${oneLine(title, 100)}", converted to text`, got, offset, (at) => `readFile {id: ${JSON.stringify(String(doc.id))}, offset: ${at}}`);
}
