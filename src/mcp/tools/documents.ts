// Documents: readFile, writeFile and editFile. A document an outside
// agent wrote is marked (doc-store.ts); its earlier version goes to the
// trash first (editVersion, mcp-upload.ts). readFile also reads a company
// file (R2) or a PDF document as text (file-read.ts).
import { tool } from "ai";
import { findEntry } from "../../capabilities/hosting/app-entry";
import { isPrivateFile } from "../../capabilities/hosting/runtime-api";
import { isScriptContent } from "../../capabilities/hosting/app-scripts";
import { z } from "zod/v4";
import { MAX_SAVED_DOC_BYTES, documentSource, markMcpDocuments, newTitleError, MCP_DOC_SOURCE, MEET_DOC_SOURCE } from "../../platform/doc-store";
import { wrapDocument } from "../../platform/cards";
import { imageBytes, imageSummary, isBase64Title, isImageTitle, publicUrl } from "../../capabilities/files/images";
import { docFilePathError, filesPrefix } from "../../capabilities/files/doc-files";
import { FROM_URL_PER_DAY, editVersion, fetchPublicFile, fromUrlPath, pageInsteadOfFile, type KeptVersion } from "../mcp-upload";
import { IMAGE_UNTRUSTED, SHOW_IMAGE_BYTES, SHOW_IMAGE_PX, shownImage } from "../../capabilities/hosting/app-browser-tool";
import { capDay, releaseDailyAmount, reserveDailyLimit } from "../../platform/caps";
import { BrowserError, renderPage, restRenderer } from "../../capabilities/hosting/app-browser";
import { isPaidCompany, paidCeiling, payLifts } from "../../platform/paid-limits";
import { readBinaryDocument, readCompanyFile } from "../file-read";
import { trashDocuments } from "../../platform/trash";
import { SHOWN, applyEdits } from "./text-edit";
import { FIRM_MD, firmMdAlias, firmMdRename } from "../../platform/firm-md";
import { oneLine, ownDomainsOf, pageOf, sitesDomainOf, type ToolContext } from "./context";

/** Why the connection of Jan's build (mcp-oauth.ts BUILD_TOOLS) can't write
 *  this, or null: code, what sets code up, or any file in a folder that has
 *  code. The founder's next deploy would run it, with the company's secrets.
 *  For every folder above the file: an app can be deployed from any of them */
function buildWriteRefusal(sql: ToolContext["sql"], title: string, content: string): string | null {
  const parts = title.split("/");
  const name = parts.at(-1)!.toLowerCase();
  const no = (why: string) => `Not with this connection: it writes a website's files, no code. ${why}`;
  if (isPrivateFile(name) || /^index\.m?js$|\.(cjs|[mc]?ts|[jt]sx|sql)$/.test(name)) return no(`${title} is code, or settings for it. A browser script can have another name, e.g. main.js.`);
  for (let i = parts.length - 1; i > 0; i--) {
    const folder = parts.slice(0, i).join("/") + "/";
    const path = title.slice(folder.length);
    if (isScriptContent(path, content)) return no(`${title} would be a script for the app's database.`);
    // As a deploy reads the folder (apps.ts): the newest at a path counts.
    // The text only of what findEntry reads
    const have = new Map<string, string>();
    for (const d of sql.exec("SELECT title, CASE WHEN lower(title) GLOB '*.[a-z]*s*' OR lower(title) GLOB '*.toml' THEN content ELSE '' END AS content FROM document WHERE substr(title, 1, ?) = ? ORDER BY created_at DESC, rowid DESC", folder.length, folder) as Iterable<{ title: string; content: string }>) {
      const p = String(d.title).slice(folder.length);
      if (!have.has(p)) have.set(p, String(d.content));
    }
    const before = findEntry(have);
    have.set(path, content);
    if (before || findEntry(have)) return no(before ? `${folder} has code${"entry" in before ? ` (${before.entry})` : ""}: its owner changes it with their own AI.` : `${title} would run as code.`);
  }
  return null;
}

/** Text of a document for the agent: between untrusted markers when it is
 *  from outside (saved by the company AI's bash from a download, written by
 *  an outside agent, or a call's notes), what the answer says of it, and
 *  what of the text isn't shown (leftOut) */
function documentText(sql: ToolContext["sql"], doc: { id: string; title: string }, text: string): { text: string; from: Record<string, string>; left: { leftOut?: string } } {
  const source = documentSource(sql, doc.id);
  if (!source) return { text, from: {}, left: {} };
  const [what, from] =
    source === MCP_DOC_SOURCE
      ? ["written by an outside agent the founder connected (MCP)", { writtenBy: "an outside agent (MCP)" }]
      : // A call's notes (meet-notes.ts): what the guests said
        source === MEET_DOC_SOURCE
        ? ["written from a call's transcript (what the people in the call said)", { writtenFrom: "a call's transcript" }]
        : [`downloaded from ${source}`, { downloadedFrom: source }];
  const shown = wrapDocument(`document "${oneLine(doc.title, 100)}", ${what}`, text);
  return {
    text: shown.text,
    from: from as Record<string, string>,
    left: shown.left ? { leftOut: `Not shown here, but in the document: ${shown.left}. Change it with editFile: writing this text back with writeFile would take them out.` } : {}
  };
}

/** Said when an older name of FIRM.md was used (firm-md.ts firmMdAlias) */
const FIRM_MD_NOTE = { renamed: `The document "Business Profile" is ${FIRM_MD} now: use that name.` };

const BINARY = "This document is binary (an image, font, PDF or audio). Replace it with writeFile fromUrl (a public address), uploadFiles or uploadLink.";

/** writeFile screenshotOf: the link preview's size (og:image) */
export const OG_SIZE = { width: 1200, height: 630 };

export function documentTools(ctx: ToolContext) {
  const sql = ctx.sql;
  const own = () => ownDomainsOf(ctx);
  /** The document at this path: the newest, the one a deploy uses */
  const atPath = (title: string) => [...sql.exec("SELECT * FROM document WHERE title = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", title)][0] as any;
  /** The path to read or edit: FIRM.md for its older name when it exists */
  const aliased = (path: string) => {
    const to = firmMdAlias(path);
    return to !== path && atPath(to) ? to : path;
  };
  /** writeFile, and editFile with the whole new text. edit: the text it was
   *  made on, and whether the document was named by its path */
  const save = async ({ id, title, content }: { id?: string; title: string; content: string }, edit?: { read: string; byPath: boolean }) => {
    if (isBase64Title(title)) {
      const kind = isImageTitle(title) ? "Images" : "Fonts, PDFs and audio";
      // (base64 and fromUrl: a connected agent's, mcp-tools.ts saveFiles)
      return { error: ctx.mcp?.saveFiles ? `${kind} are files, not text. writeFile takes one as base64 content (no id; up to about 700 KB), or a public one with fromUrl (its address); else uploadFiles or uploadLink.` : `${kind} are files, not text. Upload one with uploadFiles or uploadLink.` };
    }
    // A title is one line (it is listed in every run's prompt); an
    // outside agent's is also a valid path, as for uploads
    const titleBad = /[\u0000-\u001f\u007f\u2028\u2029]/.test(title)
      ? "the title has a line break or control characters"
      : title.length > 300
        ? "the title is longer than 300 characters"
        : ctx.mcp
          ? newTitleError(title)
          : null;
    if (titleBad) return { error: `Not saved: ${titleBad}.` };
    if (!title.trim()) return { error: "Not saved: the title is empty." };
    const refused = ctx.mcp?.build ? buildWriteRefusal(sql, title, content) : null;
    if (refused) return { error: refused };
    if (new TextEncoder().encode(content).length > MAX_SAVED_DOC_BYTES) return { error: `Not saved: larger than ${MAX_SAVED_DOC_BYTES / 1e6} MB, the most a document holds.` };
    // No id: the document already at this path (the newest, the one a
    // deploy uses), not a second copy beside it
    const byPath = !id || !!edit?.byPath;
    if (!id) {
      const at = atPath(title);
      if (at) id = String(at.id);
    }
    // Other documents at this path (made before writeFile found the
    // path): to the trash, so the one written is the one deployed
    const olderCopies = (keep: string) => {
      const ids = ([...sql.exec("SELECT id FROM document WHERE title = ? AND id != ?", title, keep)] as { id: string }[]).map((r) => String(r.id));
      if (!ids.length) return {};
      const out = trashDocuments(sql, { ids }, ctx.mcp ? "mcp" : "ai", { name: `${ids.length} older ${ids.length === 1 ? "copy" : "copies"} of ${title}` });
      if ("error" in out) return { olderCopies: { ids, note: `Other documents have this path too (${ids.join(", ")}); a deploy uses the newest. deleteFile them by id when they're not needed.` } };
      ctx.onDataChange?.("trash");
      return { olderCopies: { ids, trashed: out.trashed, note: `${ids.length === 1 ? "An older copy" : `${ids.length} older copies`} at this path went to the trash, so this one is the one deployed: restoreFromTrash {id: "${out.trashed[0].id}"} puts ${ids.length === 1 ? "it" : "them"} back.` } };
    };
    if (id) {
      const existing = [...sql.exec("SELECT * FROM document WHERE id = ?", id)][0] as any;
      if (!existing) return { error: "Document not found" };
      if (isBase64Title(existing.title)) {
        return { error: BINARY };
      }
      // An outside agent (MCP): the earlier version goes to the trash
      // first (restoreFromTrash undoes the edit; see editVersion)
      let keep: Exclude<Awaited<ReturnType<typeof editVersion>>, { error: string }> | undefined;
      if (ctx.mcp && (String(existing.content) !== content || String(existing.title) !== title)) {
        const k = await editVersion(sql, ctx.db, ctx.mcp.grantId, id);
        if ("error" in k) return { error: `Not changed: ${k.error}` };
        keep = k;
      }
      // editVersion awaited D1: another call may have changed this document
      // or this path meanwhile. Check again, with no await between the
      // check, the version for the trash and the write.
      const now = [...sql.exec("SELECT * FROM document WHERE id = ?", id)][0] as any;
      if (!now) {
        return { error: "Not saved: the document was deleted while this edit ran. Write it again." };
      }
      // An edit was made on the text it read: only that text is replaced
      if (edit && (String(now.content) !== edit.read || String(now.title) !== title)) {
        return { error: "Not saved: the document changed while this edit ran. Read it and edit again." };
      }
      if (byPath) {
        const newest = atPath(title);
        if (newest && String(newest.id) !== id) return { error: "Not saved: another write to this path happened at the same time. Read it and write again." };
      }
      let kept: Exclude<KeptVersion, { error: string }> | undefined;
      if (keep) {
        const k = keep.now(now);
        if ("error" in k) return { error: `Not changed: ${k.error}` };
        kept = k;
        if (k.trashed) ctx.onDataChange?.("trash");
      }
      sql.exec(
        "UPDATE document SET title = ?, content = ? WHERE id = ?",
        title,
        content,
        id
      );
      if (ctx.mcp) markMcpDocuments(sql, [id]);
      const copies = olderCopies(id);
      ctx.onDataChange?.("document");
      return {
        id,
        title,
        page: pageOf(ctx, title),
        updated: true,
        ...(byPath && !edit ? { note: "A document already had this path: it was updated (no copy made)." } : {}),
        ...copies,
        // Every trash entry this write made, for the chat's Undo line
        ...(kept?.trashed || copies.olderCopies?.trashed ? { trashed: [...(kept?.trashed || []), ...(copies.olderCopies?.trashed || [])] } : {}),
        ...(kept
          ? {
              undoNote: kept.trashed
                ? `The earlier version is in the trash: restoreFromTrash {id: "${kept.trashId}"} puts it back.`
                : `The version from before your first edit of it in the last hour is in the trash: restoreFromTrash {id: "${kept.trashId}"} puts it back.`
            }
          : {})
      };
    }
    const newId = crypto.randomUUID();
    const now = new Date().toISOString();
    sql.exec(
      "INSERT INTO document (id, title, content, created_at) VALUES (?, ?, ?, ?)",
      newId,
      title,
      content,
      now
    );
    if (ctx.mcp) markMcpDocuments(sql, [newId]);
    ctx.onDataChange?.("document");
    return { id: newId, title, page: pageOf(ctx, title), created: true };
  };
  /** Bytes saved at title as an upload's one file (receiveUpload) */
  const savedUpload = async (title: string, bytes: Uint8Array) => {
    const out = await ctx.mcp!.saveFiles!({ folder: "", replace: false }, [{ path: title, bytes }]);
    const body = out.body as Record<string, any>;
    if (out.status >= 400 || !(body.saved?.length || body.unchanged)) {
      const why = body.notSaved?.[0]?.reason;
      return { ...body, error: why ? `Not saved: ${why}.` : String(body.error || "Not saved. Try again.") };
    }
    // Its page: where it landed (an app's preview files: file), the same
    // file when unchanged
    const s = body.saved?.[0];
    let at = s ? String(s.file || s.title || title) : title;
    if (!s && isBase64Title(title) && /^apps\/[^/]+\/./.test(title) && ctx.env?.FILES && !(await ctx.env.FILES.head(filesPrefix(ctx.companyId) + title).catch(() => null))) at = title.replace(/^(apps\/[^/]+)\//, "$1/preview/");
    return { page: pageOf(ctx, at), ...body };
  };
  /** writeFile with an image, font, PDF or audio file as base64 content (a
   *  data: URL too): saved as an upload's one file, which checks its bytes
   *  fit the path. For a shell or chat that can't reach an upload link */
  const saveBase64 = async (title: string, content: string) => {
    const bad = newTitleError(title);
    if (bad) return { error: `Not saved: ${bad}.` };
    const bytes = imageBytes(content.replace(/^\s*data:[^,]*;base64,/i, ""));
    if (!bytes?.byteLength) return { error: `Not saved: ${title.split("/").pop()} is a file, not text: give its bytes as base64 content, or use fromUrl, uploadFiles or uploadLink.` };
    return savedUpload(title, bytes);
  };
  /** writeFile fromUrl: the public file at url, saved at title as an
   *  upload's one file (mcp-upload.ts receiveUpload: where it lands, its
   *  checks, the daily bytes, the trash, the note). Only kinds that never
   *  run on the founder's site (images, fonts, PDFs, audio; text as .md,
   *  .txt or .csv): an SVG, HTML, script or style from elsewhere would be
   *  served from the founder's own address */
  /** writeFile screenshotOf: an app's live page (or a public address) at
   *  the link preview's size (og:image), saved at title as fromUrl saves:
   *  an upload's one file. The screenshot counts as one of the company's
   *  daily renders, unless the upload refuses it. */
  const saveScreenshot = async (title: string, of: string) => {
    if (!ctx.mcp?.saveFiles) return { error: "screenshotOf is for connected agents (MCP) only." };
    const bad = newTitleError(title);
    if (bad) return { error: `Not saved: ${bad}.` };
    if (!/\.png$/i.test(title)) return { error: 'screenshotOf saves a .png, e.g. title "apps/site/og.png".' };
    let url = String(of).trim();
    if (!/^https?:\/\//i.test(url)) {
      const app = ctx.apps?.list(ctx.companySlug).find((a) => a.name === url);
      if (!app) return { error: `screenshotOf is an app's name (its live page) or a public address; there is no app "${oneLine(url, 40)}" (listApps).` };
      if (!app.liveUrl) return { error: `${url} isn't live yet: promoteApp first (the link preview shows the live page).` };
      url = app.liveUrl;
    }
    let shot: Uint8Array;
    // (the day its render is counted on)
    const day = capDay();
    try {
      shot = (
        await renderPage(
          { render: ctx.env ? restRenderer(ctx.env) : null, db: ctx.db, meter: (ms) => ctx.apps?.usage.add("", { browser_ms: ms }) },
          { companyId: ctx.companyId, tier: ctx.paidSubscriber ? "paid" : "free" },
          "screenshot",
          { url, device: "desktop", ...OG_SIZE }
        )
      ).bytes;
    } catch (e) {
      if (e instanceof BrowserError) return { error: e.message };
      throw e;
    }
    const body = await savedUpload(title, shot);
    if ("error" in body) {
      await releaseDailyAmount(ctx.db, `browser:${ctx.companyId}`, 1, day).catch(() => {});
      return body;
    }
    const image = shownImage(shot);
    return { ...body, url, size: `${OG_SIZE.width} x ${OG_SIZE.height}`, ...(image && image !== "large" ? { ...image, check: `Saved as ${title}. ${IMAGE_UNTRUSTED}` } : {}) };
  };
  const saveFromUrl = async (title: string, url: string) => {
    if (!ctx.mcp?.saveFiles) return { error: "fromUrl is for connected agents (MCP) only." };
    const bad = newTitleError(title);
    if (bad) return { error: `Not saved: ${bad}.` };
    if (!fromUrlPath(title)) return { error: `Not fetched: fromUrl saves images, fonts, PDFs, audio and .md, .txt or .csv files; ${title.split("/").pop()} could run on the site (write such a file yourself with content).` };
    // Every fetch counts, also one refused after (its bytes were fetched)
    const paid = await isPaidCompany(ctx.db, ctx.companyId);
    if (!(await reserveDailyLimit(ctx.db, `from_url:${ctx.companyId}`, paidCeiling(FROM_URL_PER_DAY, paid)))) {
      return { error: `Not fetched: this company fetched ${paidCeiling(FROM_URL_PER_DAY, paid)} files by their address today (UTC). Try again tomorrow.${paid ? "" : payLifts(ctx.mcp.origin, ctx.mcp.chatgpt, true)}` };
    }
    const got = await fetchPublicFile(url);
    if ("error" in got) return got;
    if (pageInsteadOfFile(got.contentType, got.bytes)) return { error: "Not saved: the address gave a web page, not the file. Use the file's own address (an image's ends in .png, .jpg or similar)." };
    const body = await savedUpload(title, got.bytes);
    if ("error" in body) return body;
    // An image: in the answer, so the agent sees what it got
    const image = shownImage(got.bytes);
    const check = `is it what the founder asked for (the right product, the right version, not a placeholder or an error page)? If not, say so and find another before using it.`;
    return {
      ...body,
      ...(image === "large"
        ? { check: `Saved as ${title}; too large to show here (over ${SHOW_IMAGE_BYTES / 1024 / 1024} MB or ${SHOW_IMAGE_PX} px). Make sure ${check}` }
        : image
          ? { ...image, check: `Saved as ${title}. Look at the image in this answer: ${check} ${IMAGE_UNTRUSTED}` }
          : {})
    };
  };
  return {
    readFile: tool({
      description:
        "Read a document by its id or path (e.g. apps/site/index.html), or a company file by its path as text: PDF, Word, Excel, HTML, CSV, text; an image is shown (a large one described). A long file comes in parts (offset).",
      inputSchema: z.object({
        id: z.string().describe("The document's id or path, or a file's path (e.g. reports/q3.pdf)"),
        offset: z.number().int().min(0).optional().describe("Where to go on in a long file: the offset the last answer's more gives")
      }),
      execute: async ({ id, offset }) => {
        // An id, else a path (the newest document there, the one a deploy uses)
        const byId = [...sql.exec("SELECT * FROM document WHERE id = ?", id)][0] as any;
        const path0 = byId ? id : aliased(id);
        const doc = (byId ?? atPath(path0)) as any;
        // An image, font, PDF or audio file is a company file at its path
        // (doc-files.ts; one there wins over a document from before): read
        // as a file (an image described, a PDF's text), with the address an
        // app serves it at
        const path = doc ? String(doc.title) : String(id);
        // The founder's page of it (first: a long answer is cut at its end)
        const page = pageOf(ctx, path);
        if (!doc || (isBase64Title(path) && ctx.env?.FILES && !docFilePathError(path) && (await ctx.env.FILES.head(filesPrefix(ctx.companyId) + path)))) {
          const file = await readCompanyFile(ctx, path, offset);
          if (file) return isBase64Title(path) ? { page, ...file, url: publicUrl(ctx.companySlug, path, own(), sitesDomainOf(ctx)) } : { page, ...file };
          if (!doc) return { error: `No document or file with id or path "${oneLine(id, 120)}". listFiles lists them.` };
        }
        // A PDF kept as a document: its text, with where to find it
        if (isBase64Title(doc.title) && !isImageTitle(doc.title)) {
          const text = await readBinaryDocument(ctx, doc, offset);
          if (text) return { page, ...imageSummary(doc, ctx.companySlug, own(), sitesDomainOf(ctx)), ...text };
        }
        // Images, fonts, PDFs, audio: only where to find them, not the
        // base64 content (a font saved as text before: its text)
        if (isImageTitle(doc.title) || (isBase64Title(doc.title) && imageBytes(String(doc.content)))) return { page, ...imageSummary(doc, ctx.companySlug, own(), sitesDomainOf(ctx)) };
        const { text, from, left } = documentText(sql, doc, String(doc.content));
        // (leftOut first: a long answer is cut at its end)
        const note = path0 !== id ? FIRM_MD_NOTE : {};
        return Object.keys(from).length ? { ...left, page, ...doc, content: text, ...from, ...note } : { page, ...doc, ...note };
      }
    }),

    writeFile: tool({
      description:
        "Write a whole document: a new one, or all the text of one (a part: editFile). Without id: the document at that path, else a new one. Older copies at the path go to the trash. An image, font, PDF or audio file: its bytes as base64 content, up to about 700 KB (a request's 1 MB limit); larger: uploadLink. " +
        "fromUrl instead of content: we fetch a public file (an image, font, PDF, audio, .md/.txt/.csv) and save it at that path, no upload needed; for a file the founder asked for, and another company's logo only to show a link or \"works with\", never as the founder's own brand. Look at the image you get back before you use it; if it's not what the founder asked for, say so and find another. " +
        'screenshotOf instead of content: an app\'s live page (its name) or a public address, saved at title as a 1200 x 630 PNG, the link preview (og:image), e.g. title "apps/site/og.png", screenshotOf "site".',
      inputSchema: z.object({
        id: z
          .string()
          .optional()
          .describe("The document to update (default: the one at this path)"),
        title: z.string().describe("Its path, e.g. apps/site/index.html"),
        content: z.string().optional().describe("Document content"),
        fromUrl: z.string().optional().describe("Instead of content: a public https address of a file, e.g. an image; saved at title"),
        screenshotOf: z.string().optional().describe('Instead of content: an app\'s name (its live page) or a public address, saved at title as a 1200 x 630 PNG, e.g. "site"')
      }),
      execute: async ({ content, fromUrl, screenshotOf, ...input }) => {
        if (screenshotOf !== undefined) {
          if (content !== undefined || fromUrl !== undefined || input.id !== undefined) return { error: "screenshotOf saves the screenshot at title: give no content, fromUrl or id with it." };
          return saveScreenshot(input.title, screenshotOf);
        }
        if (fromUrl !== undefined) {
          if (content !== undefined || input.id !== undefined) return { error: "fromUrl saves the file at title: give no content or id with it." };
          return saveFromUrl(input.title, fromUrl);
        }
        if (content === undefined) return { error: "Give content (the whole text), or fromUrl for a public file." };
        if (isBase64Title(input.title) && ctx.mcp?.saveFiles && input.id === undefined) return saveBase64(input.title, content);
        const title = firmMdAlias(input.title);
        if (title === input.title) return save({ ...input, content });
        // A "Business Profile" without a FIRM.md (one restored from the
        // trash): it becomes FIRM.md first, so this writes it, no second one
        firmMdRename(sql);
        const out = await save({ ...input, title, content });
        return "error" in out ? out : { ...out, ...FIRM_MD_NOTE };
      }
    }),

    editFile: tool({
      description:
        "Change a word, a price or a section in a document without sending the rest (writeFile only when most of it changes). Each edit replaces oldText, copied exactly, with newText; all edits or none.",
      inputSchema: z.object({
        title: z.string().optional().describe("The document's path (or give id)"),
        id: z.string().optional().describe("The document's id"),
        edits: z
          .array(
            z.object({
              oldText: z.string().min(1).describe("The text to replace, found once (add text around it if not)"),
              newText: z.string().describe('The text in its place ("" deletes it)'),
              replaceAll: z.boolean().optional().describe("Replace every place oldText occurs")
            })
          )
          .min(1)
          .max(50)
          .describe("In order, each on the result of the one before")
      }),
      execute: async ({ title, id, edits }) => {
        if (!id && !title) return { error: "Give the document's path (title) or its id." };
        const asked = title;
        if (title) title = aliased(title);
        const doc = id ? ([...sql.exec("SELECT * FROM document WHERE id = ?", id)][0] as any) : atPath(title!);
        if (!doc) return { error: `No document with ${id ? "id" : "path"} "${oneLine(id || title, 120)}". listFiles lists them; writeFile makes a new one.` };
        if (title && String(doc.title) !== title) return { error: "The document with this id has another path. Give only one of the two; editFile doesn't rename (writeFile does)." };
        if (isBase64Title(doc.title)) return { error: BINARY };
        const read = String(doc.content);
        const out = applyEdits(read, edits, MAX_SAVED_DOC_BYTES);
        if ("error" in out) {
          const near = out.near ? documentText(sql, doc, out.near) : null;
          return { error: out.error, ...(near ? { near: near.text, ...near.left } : {}) };
        }
        // No await since the read
        const saved = await save({ id: String(doc.id), title: String(doc.title), content: out.text }, { read, byPath: !id });
        if ("error" in saved) return saved;
        const { text, from, left } = documentText(sql, doc, out.changed);
        return { ...saved, ...(asked !== title ? FIRM_MD_NOTE : {}), replaced: out.replaced, ...(out.replaced > SHOWN ? { note: `changed shows ${SHOWN} of the ${out.replaced} places.` } : {}), changed: text, ...left, ...from };
      }
    })
  };
}
