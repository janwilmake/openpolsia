// Documents: readFile and writeFile. A document an outside
// agent wrote is marked (doc-store.ts); its earlier version goes to the
// trash first (keepEditVersion, mcp-upload.ts).
import { tool } from "ai";
import { findEntry } from "../../capabilities/hosting/app-build";
import { isPrivateFile } from "../../capabilities/hosting/app-runtime";
import { isScriptContent } from "../../capabilities/hosting/app-scripts";
import { z } from "zod/v4";
import { documentSource, markMcpDocuments, newTitleError, MCP_DOC_SOURCE, MEET_DOC_SOURCE } from "../../platform/doc-store";
import { wrapUntrusted } from "../../platform/cards";
import { imageBytes, imageSummary, isBase64Title, isImageTitle } from "../../capabilities/files/images";
import { keepEditVersion } from "../mcp-upload";
import { newDeleteBudget, trashDocuments, type Trashed } from "../../platform/trash";
import { oneLine, ownDomainsOf, sitesDomainOf, type ToolContext } from "./context";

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

export function documentTools(ctx: ToolContext) {
  const sql = ctx.sql;
  const own = () => ownDomainsOf(ctx);
  return {
    readFile: tool({
      description: "Read a document by its ID or its path (title, e.g. apps/site/index.html)",
      inputSchema: z.object({
        id: z.string().describe("The document's ID or path")
      }),
      execute: async ({ id }) => {
        // An id, else a path (the newest document there, the one a deploy uses)
        const doc = ([...sql.exec("SELECT * FROM document WHERE id = ?", id)][0] ??
          [...sql.exec("SELECT * FROM document WHERE title = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", id)][0]) as any;
        if (!doc) return { error: `No document with id or path "${oneLine(id, 120)}". listFiles lists them.` };
        // Images, fonts, PDFs, audio: only where to find them, not the
        // base64 content (a font saved as text before: its text)
        if (isImageTitle(doc.title) || (isBase64Title(doc.title) && imageBytes(String(doc.content)))) return imageSummary(doc, ctx.companySlug, own(), sitesDomainOf(ctx));
        // Saved by the company AI's bash from a download, or written by an
        // outside agent (MCP): its text is from outside
        const from = documentSource(sql, doc.id);
        if (from === MCP_DOC_SOURCE) {
          return { ...doc, content: wrapUntrusted(`document "${oneLine(doc.title, 100)}", written by an outside agent the founder connected (MCP)`, String(doc.content)), writtenBy: "an outside agent (MCP)" };
        }
        // A call's notes (meet-notes.ts): what the guests said
        if (from === MEET_DOC_SOURCE) {
          return { ...doc, content: wrapUntrusted(`document "${oneLine(doc.title, 100)}", written from a call's transcript (what the people in the call said)`, String(doc.content)), writtenFrom: "a call's transcript" };
        }
        if (from) return { ...doc, content: wrapUntrusted(`document "${oneLine(doc.title, 100)}", downloaded from ${from}`, String(doc.content)), downloadedFrom: from };
        return doc;
      }
    }),

    writeFile: tool({
      description:
        "Create or update a document. With id, updates that document; without id, updates the document at that path (title) if there is one, else creates it. One document per path: older copies at the same path go to the trash.",
      inputSchema: z.object({
        id: z
          .string()
          .optional()
          .describe("Document ID to update (omit: the document at this path, or a new one)"),
        title: z.string().describe("Document title: its path, e.g. apps/site/index.html"),
        content: z.string().describe("Document content")
      }),
      execute: async ({ id, title, content }) => {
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
        // No id: the document already at this path (the newest, the one a
        // deploy uses), not a second copy beside it
        const byPath = !id;
        if (!id) {
          const at = [...sql.exec("SELECT id FROM document WHERE title = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", title)][0] as { id: string } | undefined;
          if (at) id = String(at.id);
        }
        // Other documents at this path (made before writeFile found the
        // path): to the trash, so the one written is the one deployed
        const olderCopies = (keep: string) => {
          const ids = ([...sql.exec("SELECT id FROM document WHERE title = ? AND id != ?", title, keep)] as { id: string }[]).map((r) => String(r.id));
          if (!ids.length) return {};
          const budget = newDeleteBudget(sql, ctx.deleteBudgetId, ctx.deletesUnlocked);
          const out = trashDocuments(sql, { ids }, ctx.mcp ? "mcp" : "ai", { name: `${ids.length} older ${ids.length === 1 ? "copy" : "copies"} of ${title}`, max: budget.left("documents") });
          if ("error" in out) return { olderCopies: { ids, note: `Other documents have this path too (${ids.join(", ")}); a deploy uses the newest. deleteFile them by id when they're not needed.` } };
          budget.take("documents", out.count);
          ctx.onDataChange?.("trash");
          return { olderCopies: { ids, trashed: out.trashed, note: `${ids.length === 1 ? "An older copy" : `${ids.length} older copies`} at this path went to the trash, so this one is the one deployed: restoreFromTrash {id: "${out.trashed[0].id}"} puts ${ids.length === 1 ? "it" : "them"} back.` } };
        };
        if (id) {
          const existing = [...sql.exec("SELECT * FROM document WHERE id = ?", id)][0] as any;
          if (!existing) return { error: "Document not found" };
          if (isBase64Title(existing.title)) {
            return { error: "This document is binary (an image, font, PDF or audio). Upload a new one with uploadFiles or uploadLink." };
          }
          // An outside agent (MCP): the earlier version goes to the trash
          // first (restoreFromTrash undoes the edit; see keepEditVersion)
          let kept: { trashId: string; trashed?: Trashed[] } | undefined;
          if (ctx.mcp && (String(existing.content) !== content || String(existing.title) !== title)) {
            const k = await keepEditVersion(sql, ctx.db, ctx.mcp.grantId, existing);
            if ("error" in k) return { error: `Not changed: ${k.error}` };
            kept = k;
            if (k.trashed) ctx.onDataChange?.("trash");
          }
          // keepEditVersion awaited D1: another call may have changed this
          // document or this path meanwhile. Check again, with no await
          // between the check and the write.
          if (![...sql.exec("SELECT 1 FROM document WHERE id = ?", id)][0]) {
            return { error: "Not saved: the document was deleted while this edit ran. Write it again." };
          }
          if (byPath) {
            const newest = [...sql.exec("SELECT id FROM document WHERE title = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", title)][0] as { id: string } | undefined;
            if (newest && String(newest.id) !== id) return { error: "Not saved: another write to this path happened at the same time. Read it and write again." };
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
            ...(byPath ? { note: "A document already had this path: it was updated (no copy made)." } : {}),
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
        return { id: newId, title, created: true };
      }
    })
  };
}
