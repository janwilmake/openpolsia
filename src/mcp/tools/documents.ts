// Documents: readFile and writeFile. A document an outside
// agent wrote is marked (doc-store.ts); its earlier version goes to the
// trash first (keepEditVersion, mcp-upload.ts).
import { tool } from "ai";
import { z } from "zod/v4";
import { documentSource, markMcpDocuments, newTitleError, MCP_DOC_SOURCE } from "../../platform/doc-store";
import { wrapUntrusted } from "../../platform/cards";
import { imageSummary, isImageTitle } from "../../capabilities/files/images";
import { keepEditVersion } from "../mcp-upload";
import type { Trashed } from "../../platform/trash";
import { oneLine, ownDomainsOf, sitesDomainOf, type ToolContext } from "./context";

export function documentTools(ctx: ToolContext) {
  const sql = ctx.sql;
  const own = () => ownDomainsOf(ctx);
  return {
    readFile: tool({
      description: "Read a document by its ID",
      inputSchema: z.object({
        id: z.string().describe("The document ID to read")
      }),
      execute: async ({ id }) => {
        const doc = [...sql.exec("SELECT * FROM document WHERE id = ?", id)][0] as any;
        if (!doc) return { error: "Document not found" };
        // Images: only where to find them, not the base64 content
        if (isImageTitle(doc.title)) return imageSummary(doc, ctx.companySlug, own(), sitesDomainOf(ctx));
        // Saved by the company AI's bash from a download, or written by an
        // outside agent (MCP): its text is from outside
        const from = documentSource(sql, doc.id);
        if (from === MCP_DOC_SOURCE) {
          return { ...doc, content: wrapUntrusted(`document "${oneLine(doc.title, 100)}", written by an outside agent the founder connected (MCP)`, String(doc.content)), writtenBy: "an outside agent (MCP)" };
        }
        if (from) return { ...doc, content: wrapUntrusted(`document "${oneLine(doc.title, 100)}", downloaded from ${from}`, String(doc.content)), downloadedFrom: from };
        return doc;
      }
    }),

    writeFile: tool({
      description:
        "Create or update a document. If id is provided, updates existing. Otherwise creates new.",
      inputSchema: z.object({
        id: z
          .string()
          .optional()
          .describe("Document ID to update (omit to create new)"),
        title: z.string().describe("Document title"),
        content: z.string().describe("Document content")
      }),
      execute: async ({ id, title, content }) => {
        if (isImageTitle(title)) {
          return { error: "Images can't be written as text. Upload one with uploadFiles or uploadLink." };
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
        if (id) {
          const existing = [...sql.exec("SELECT * FROM document WHERE id = ?", id)][0] as any;
          if (!existing) return { error: "Document not found" };
          if (isImageTitle(existing.title)) {
            return { error: "This document is an image. Upload a new one with uploadFiles or uploadLink." };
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
          sql.exec(
            "UPDATE document SET title = ?, content = ? WHERE id = ?",
            title,
            content,
            id
          );
          if (ctx.mcp) markMcpDocuments(sql, [id]);
          ctx.onDataChange?.("document");
          return {
            id,
            title,
            updated: true,
            ...(kept
              ? {
                  ...(kept.trashed ? { trashed: kept.trashed } : {}),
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
