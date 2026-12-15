// readFile on a company file (R2, files.ts) or a PDF kept as a document:
// its text for the founder's AI, not only a download link. Text files as
// they are; PDF, Word, Excel, OpenDocument, Numbers and HTML through
// Workers AI's toMarkdown (free for these; images embedded in them are not
// described); an image is described by toMarkdown's vision model (that
// costs: a daily cap of its own and a usage_event).
//
// The file is read through the files API (mcp-files.ts filesApi), so its
// daily reads count as listFiles' do. Each conversion takes one of the
// company's CONVERSIONS_PER_DAY; the text of the last few conversions is
// kept in memory (by company and the file's SHA-256), so the next part of
// a long file (offset) costs no new conversion. The answer is at most
// READ_CHARS characters, between untrusted markers: a file is outside text
// (an upload, an app's visitor's file).
//
// Only readFile (tools/documents.ts) imports this: it comes with the
// Worker's second part, not with what serves apps.
import { MB, parseFilesTarget } from "../capabilities/files/files";
import { reserveDailyLimit } from "../platform/caps";
import { wrapDocument } from "../platform/cards";
import { apiPath, filesApi } from "./mcp-files";
import { oneLine, type ToolContext } from "./tools/context";

/** Characters of text in one answer (about 10,000 tokens) */
export const READ_CHARS = 40_000;
/** The largest file read (a larger one: listFiles with path, a download link) */
export const MAX_READ_BYTES = 20 * MB;
/** Conversions (toMarkdown) per company and UTC day, key file_convert:<companyId> */
export const CONVERSIONS_PER_DAY = { free: 200, paid: 2_000 } as const;
/** Images described per company and UTC day (Workers AI's vision model),
 *  key file_describe:<companyId>; also counted in CONVERSIONS_PER_DAY */
export const DESCRIPTIONS_PER_DAY = { free: 20, paid: 200 } as const;
/** What a description costs us, rounded up (detr-resnet-50 and
 *  gemma-4-26b-a4b-it: about 1,500 tokens in, 300 out) */
export const DESCRIBE_COST_USD = 0.001;
const DESCRIBE_MODEL = "@cf/google/gemma-4-26b-a4b-it";
/** Text kept of one conversion */
const MAX_KEPT_CHARS = 2_000_000;
const KEPT = 6;

const TEXT_EXT = /\.(txt|text|md|markdown|csv|tsv|json|jsonl|ndjson|xml|ya?ml|log|ics|vcf|svg|css|[cm]?js|tsx?|jsx|toml|ini|sql|srt|vtt|rtf)$/i;
const CONVERT_EXT = /\.(pdf|docx|xlsx|xlsm|xlsb|xls|et|ods|odt|numbers|html?)$/i;
const IMAGE_EXT = /\.(jpe?g|png|webp|gif|bmp)$/i;
const READS = "PDF, Word (.docx), Excel, OpenDocument, Numbers, HTML, CSV and other text, and images (described)";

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

/** The last conversions: company and SHA-256 to text (module memory is
 *  shared by the objects of one isolate: the company is in the key) */
const kept = new Map<string, string>();

async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The text of these bytes (converted, or described), or why not */
async function textOf(ctx: ToolContext, name: string, bytes: Uint8Array<ArrayBuffer>, contentType: string, kind: Kind): Promise<{ text: string } | { error: string }> {
  if (kind === "text") return { text: new TextDecoder().decode(bytes) };
  const ai = (ctx.env?.AI ?? ctx.ai) as unknown as MarkdownAi | undefined;
  if (typeof ai?.toMarkdown !== "function") return { error: "Reading this kind of file isn't available here: listFiles with path gives a download link." };
  const key = `${ctx.companyId}:${await sha256(bytes)}`;
  const had = kept.get(key);
  if (had !== undefined) {
    kept.delete(key);
    kept.set(key, had);
    return { text: had };
  }
  const tier = ctx.paidSubscriber ? "paid" : "free";
  if (kind === "image" && !(await reserveDailyLimit(ctx.db, `file_describe:${ctx.companyId}`, DESCRIPTIONS_PER_DAY[tier]))) {
    return { error: `The daily limit of ${DESCRIPTIONS_PER_DAY[tier]} images described is reached. Try again tomorrow, or look at it yourself: listFiles with path gives a download link.` };
  }
  if (!(await reserveDailyLimit(ctx.db, `file_convert:${ctx.companyId}`, CONVERSIONS_PER_DAY[tier]))) {
    return { error: `The daily limit of ${CONVERSIONS_PER_DAY[tier]} files read as text is reached. Try again tomorrow.` };
  }
  let out: Awaited<ReturnType<MarkdownAi["toMarkdown"]>>;
  try {
    // No descriptions of images inside a document: those cost
    out = await ai.toMarkdown(
      { name: name.split("/").pop() || "file", blob: new Blob([bytes], { type: contentType }) },
      { conversionOptions: { pdf: { images: { convert: false } }, docx: { images: { convert: false } }, html: { images: { convert: false, convertOGImage: false } } } }
    );
  } catch (e) {
    console.error("toMarkdown failed", String(e).slice(0, 200));
    return { error: "Couldn't read the file as text right now. Try again, or listFiles with path gives a download link." };
  }
  if (kind === "image") await recordDescription(ctx.db, ctx.companyId);
  if (out?.format === "error" || typeof out?.data !== "string") {
    return { error: `Couldn't read it as text${out?.error ? ` (${oneLine(out.error, 200)})` : ""}. listFiles with path gives a download link.` };
  }
  const text = out.data.length > MAX_KEPT_CHARS ? out.data.slice(0, MAX_KEPT_CHARS) : out.data;
  kept.set(key, text);
  while (kept.size > KEPT) kept.delete(kept.keys().next().value!);
  return { text };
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

/** One part of the text, between untrusted markers, and how to read on */
function part(what: string, text: string, offset: number, readOn: (offset: number) => string) {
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
    ...(from >= total && total ? { note: `offset is past the end (${total} characters).` } : {})
  };
}

/** readFile of a path with no document: the company file there, as text.
 *  null when no file is there (or files aren't available here) */
export async function readCompanyFile(ctx: ToolContext, path: string, offset = 0): Promise<Record<string, unknown> | null> {
  const p = String(path || "").trim().replace(/^\/+/, "");
  if (!ctx.env?.FILES || !p) return null;
  const t = parseFilesTarget(apiPath(p));
  if ("error" in t || t.folder) return null;
  if (t.scope.kind === "app" && !ctx.apps?.hasApp(t.scope.app)) return null;
  const res = await filesApi(ctx, "GET", apiPath(p));
  if (res.status === 404) return null;
  if (!res.ok) return { error: String(((await res.json().catch(() => ({}))) as { error?: string }).error || "Couldn't read the file.") };
  const size = Number(res.headers.get("content-length")) || 0;
  const contentType = res.headers.get("content-type") || "application/octet-stream";
  const kind = readKind(p, contentType);
  const about = { path: p, kind: "file", contentType, bytes: size };
  if (!kind || size > MAX_READ_BYTES) {
    res.body?.cancel().catch(() => {});
    return {
      ...about,
      error: kind
        ? `${p} is larger than ${MAX_READ_BYTES / MB} MB, the most read as text: listFiles with path gives a download link.`
        : `${p} can't be read as text (${oneLine(contentType, 80)}): ${READS} can. listFiles with path gives a download link.`
    };
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  const got = await textOf(ctx, p, bytes, contentType, kind);
  if ("error" in got) return { ...about, error: got.error };
  const what = `file "${oneLine(p, 100)}" in the company's files, ${kind === "image" ? "an image described by AI" : kind === "convert" ? "converted to text" : "as text"}`;
  return { ...about, ...part(what, got.text, offset, (at) => `readFile {id: ${JSON.stringify(p)}, offset: ${at}}`) };
}

/** A PDF kept as a document (base64): its text, or null for other kinds */
export async function readBinaryDocument(ctx: ToolContext, doc: { id: string; title: string; content: string }, offset = 0): Promise<Record<string, unknown> | null> {
  const title = String(doc.title);
  // (the one kind of document kept as base64 that converts)
  if (!/\.pdf$/i.test(title)) return null;
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = Uint8Array.from(atob(String(doc.content).replace(/\s+/g, "")), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
  if (bytes.byteLength > MAX_READ_BYTES) return { error: `${title} is larger than ${MAX_READ_BYTES / MB} MB, the most read as text.` };
  const got = await textOf(ctx, title, bytes, "application/pdf", "convert");
  if ("error" in got) return { error: got.error };
  return part(`document "${oneLine(title, 100)}", converted to text`, got.text, offset, (at) => `readFile {id: ${JSON.stringify(String(doc.id))}, offset: ${at}}`);
}
