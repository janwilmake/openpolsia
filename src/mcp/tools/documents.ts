// Documents: readFile, writeFile and editFile. A document an outside
// agent wrote is marked (doc-store.ts); its earlier version goes to the
// trash first (editVersion, mcp-upload.ts).
import { tool } from "ai";
import { findEntry } from "../../capabilities/hosting/app-entry";
import { isPrivateFile } from "../../capabilities/hosting/runtime-api";
import { isScriptContent } from "../../capabilities/hosting/app-scripts";
import { z } from "zod/v4";
import { MAX_SAVED_DOC_BYTES, documentSource, markMcpDocuments, newTitleError, MCP_DOC_SOURCE, MEET_DOC_SOURCE } from "../../platform/doc-store";
import { wrapDocument } from "../../platform/cards";
import { imageBytes, imageSummary, isBase64Title, isImageTitle } from "../../capabilities/files/images";
import { editVersion, type KeptVersion } from "../mcp-upload";
import { trashDocuments } from "../../platform/trash";
import { SHOWN, applyEdits } from "./text-edit";
import { oneLine, ownDomainsOf, sitesDomainOf, type ToolContext } from "./context";
import { museFinalRefusal, museTokenRefusal, museTokensOf, museWriteBytes, museWriteRefusal } from "../muse-files";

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

const BINARY = "This document is binary (an image, font, PDF or audio). Upload a new one with uploadFiles or uploadLink.";

export function documentTools(ctx: ToolContext) {
  const sql = ctx.sql;
  const own = () => ownDomainsOf(ctx);
  /** The document at this path: the newest, the one a deploy uses */
  const atPath = (title: string) => [...sql.exec("SELECT * FROM document WHERE title = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", title)][0] as any;
  /** writeFile, and editFile with the whole new text. edit: the text it was
   *  made on, and whether the document was named by its path */
  const save = async ({ id, title, content }: { id?: string; title: string; content: string }, edit?: { read: string; byPath: boolean }) => {
    if (isBase64Title(title)) {
      return { error: `${isImageTitle(title) ? "Images" : "Fonts, PDFs and audio"} can't be written as text. Upload one with uploadFiles or uploadLink.` };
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
    // Muse: no file of an app with code, no code (muse-files.ts); a renamed
    // document leaves its old path
    if (ctx.mcp?.noMoney === "Muse" && ctx.apps) {
      const old = (id ? [...sql.exec("SELECT title, content FROM document WHERE id = ?", id)][0] : atPath(title)) as { title?: string; content?: string } | undefined;
      const was = id ? old?.title : undefined;
      // (a document moved by id: the older copy at its old path counts then)
      const muse =
        museTokenRefusal(museTokensOf(ctx), [content, String(old?.content ?? "")]) ??
        museWriteRefusal(sql, ctx.apps, [{ path: title, content }, ...(was && String(was) !== title ? [{ path: String(was), content: null, id }] : [])]);
      if (muse) return { error: muse };
      // (and the free plan's bytes a day)
      const capped = await museWriteBytes(ctx.db, ctx.sql, ctx.companyId, new TextEncoder().encode(content).length);
      if (capped) return { error: capped };
    }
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
      // Muse: the last check, on the folder as it is now (muse-files.ts)
      const late = museFinalRefusal(ctx, [{ path: title, content }, ...(String(now.title) !== title ? [{ path: String(now.title), content: null, id }] : [])], [String(now.content)]);
      if (late) return { error: late };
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
    // Muse: the last check, on the folder as it is now (muse-files.ts)
    const late = museFinalRefusal(ctx, [{ path: title, content }], [String(atPath(title)?.content ?? "")]);
    if (late) return { error: late };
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
    return { id: newId, title, created: true };
  };
  return {
    readFile: tool({
      description: "Read a document by its ID or its path (title, e.g. apps/site/index.html)",
      inputSchema: z.object({
        id: z.string().describe("The document's ID or path")
      }),
      execute: async ({ id }) => {
        // An id, else a path (the newest document there, the one a deploy uses)
        const doc = ([...sql.exec("SELECT * FROM document WHERE id = ?", id)][0] ??
          atPath(id)) as any;
        if (!doc) return { error: `No document with id or path "${oneLine(id, 120)}". listFiles lists them.` };
        // Images, fonts, PDFs, audio: only where to find them, not the
        // base64 content (a font saved as text before: its text)
        if (isImageTitle(doc.title) || (isBase64Title(doc.title) && imageBytes(String(doc.content)))) return imageSummary(doc, ctx.companySlug, own(), sitesDomainOf(ctx));
        const { text, from, left } = documentText(sql, doc, String(doc.content));
        // (leftOut first: a long answer is cut at its end)
        return Object.keys(from).length ? { ...left, ...doc, content: text, ...from } : doc;
      }
    }),

    writeFile: tool({
      description:
        "Create a document, or replace its whole text (to change a part: editFile). With id, updates that document; without id, updates the document at that path (title) if there is one, else creates it. One document per path: older copies at the same path go to the trash.",
      inputSchema: z.object({
        id: z
          .string()
          .optional()
          .describe("Document ID to update (omit: the document at this path, or a new one)"),
        title: z.string().describe("Document title: its path, e.g. apps/site/index.html"),
        content: z.string().describe("Document content")
      }),
      execute: (input) => save(input)
    }),

    editFile: tool({
      description:
        "Change parts of a text document without sending the rest: a word, a price, a section. Choose it over writeFile unless most of the text changes. Each edit replaces oldText, copied exactly from the document, with newText; all edits or none are made. The answer shows the changed lines.",
      inputSchema: z.object({
        title: z.string().optional().describe("The document's path, e.g. apps/site/index.html (or give id)"),
        id: z.string().optional().describe("The document's ID"),
        edits: z
          .array(
            z.object({
              oldText: z.string().min(1).describe("The text to replace; it must occur once: add text around it if it doesn't"),
              newText: z.string().describe('The text in its place ("" deletes it)'),
              replaceAll: z.boolean().optional().describe("Replace every place oldText occurs")
            })
          )
          .min(1)
          .max(50)
          .describe("Made in order, each on the result of the one before")
      }),
      execute: async ({ title, id, edits }) => {
        if (!id && !title) return { error: "Give the document's path (title) or its id." };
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
        return { ...saved, replaced: out.replaced, ...(out.replaced > SHOWN ? { note: `changed shows ${SHOWN} of the ${out.replaced} places.` } : {}), changed: text, ...left, ...from };
      }
    })
  };
}
