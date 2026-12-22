// The agent's tools for the trash (trash.ts).
import { tool } from "ai";
import { z } from "zod/v4";
import { MAX_TRASH_DOCUMENTS, TRASH_DAYS, trashDocuments, type CompanyTrash } from "./trash";
import { trashDocumentsAndFiles, type DocFilesEnv } from "../capabilities/files/doc-files";

export function trashTools(
  trash: () => CompanyTrash,
  sql: any,
  onChange?: (type: string) => void,
  docChanged?: (...titles: string[]) => void,
  /** The binary files of the documents (images, fonts, PDFs, audio: doc-files.ts) go with them */
  files?: { env?: DocFilesEnv; companyId: string },
  /** A folder of an app's own files (apps/<app>/preview/ or production/):
   *  those files into the trash (app-files-trash.ts); null: not one */
  appFolder?: (folder: string) => Promise<Record<string, unknown> | { error: string } | null>
) {
  return {
    deleteDocuments: tool({
      description:
        `paths, ids or folder: many documents at once, up to ${MAX_TRASH_DOCUMENTS}, into the trash together for ${TRASH_DAYS} days (restoreFromTrash).`,
      inputSchema: z.object({
        paths: z.array(z.string()).max(MAX_TRASH_DOCUMENTS).optional().describe("Document paths"),
        ids: z.array(z.string()).max(MAX_TRASH_DOCUMENTS).optional().describe("Document ids"),
        folder: z.string().optional().describe("Every document in this folder, e.g. apps/old-app")
      }),
      execute: async ({ paths, ids, folder }) => {
        // An app's own files (R2), not documents: a page of them at a time
        if (folder && !paths?.length && !ids?.length && appFolder) {
          const app = await appFolder(folder);
          if (app && "error" in app) return app;
          if (app) {
            onChange?.("files");
            onChange?.("trash");
            const t = app as { trashed: { id: string }[]; restoreUntil: string };
            return { ...app, note: `In the trash until ${t.restoreUntil.slice(0, 10)}: restoreFromTrash {id: "${t.trashed[0].id}"} puts them back.` };
          }
        }
        const out = files ? await trashDocumentsAndFiles({ sql, ...files }, { ids, folder, paths }, "ai") : trashDocuments(sql, { ids, folder, paths }, "ai");
        if ("error" in out) return out;
        if ((out as { files?: string[] }).files?.length) onChange?.("files");
        docChanged?.(...out.deleted);
        onChange?.("document");
        onChange?.("trash");
        return { ...out, note: `In the trash until ${out.restoreUntil.slice(0, 10)}: restoreFromTrash {id: "${out.trashed[0].id}"} puts them back.` };
      }
    }),
    listTrash: tool({
      description: `trash: true: what is in the trash instead, newest first, with the id to restore it (kept ${TRASH_DAYS} days).`,
      inputSchema: z.object({ skip: z.number().int().min(0).default(0).describe("How many of the newest to leave out") }),
      execute: async ({ skip }) => {
        const { trash: items, older, total } = trash().list(skip);
        // (a restored entry leaves the list, so skip would pass over others)
        const more = [older ? `${older} more, deleted earlier: listFiles with trash: true {skip: ${skip + items.length}}.` : "", total > items.length ? "After restoring, call again without skip." : ""].filter(Boolean).join(" ");
        return { total, trash: items, ...(more ? { more } : {}) };
      }
    }),
    restoreFromTrash: tool({
      description:
        "Undo a deletion: an app, file, repo, documents or a company back from the trash as they were. The id: from the delete's answer, listFiles with trash: true, or listCompanies for a company.",
      inputSchema: z.object({ id: z.string().describe("Trash id") }),
      execute: async ({ id }) => {
        const out = await trash().restore(id);
        if (!("error" in out)) {
          if (out.kind === "document" || out.kind === "command") onChange?.("document");
          if (out.kind === "app") onChange?.("app");
          if (out.kind === "repo") onChange?.("repo");
          if (out.kind === "file" || out.kind === "command") onChange?.("files");
          onChange?.("trash");
        }
        return out;
      }
    })
  };
}
