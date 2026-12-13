// The agent's tools for the trash (trash.ts).
import { tool } from "ai";
import { z } from "zod/v4";
import { DELETE_LIMITS, MAX_TRASH_DOCUMENTS, TRASH_DAYS, trashDocuments, type CompanyTrash, type DeleteBudget } from "./trash";

export function trashTools(
  trash: () => CompanyTrash,
  sql: any,
  onChange?: (type: string) => void,
  docChanged?: (...titles: string[]) => void,
  /** This run's deletes so far (see DELETE_LIMITS) */
  budget?: DeleteBudget
) {
  return {
    deleteDocuments: tool({
      description:
        `Delete documents: by path (as listFiles shows them), by id, or every document in a folder (e.g. "apps/old-app"). They go to the trash for ${TRASH_DAYS} days together (restoreFromTrash puts them back); no approval needed. At most ${DELETE_LIMITS.documents} per run.`,
      inputSchema: z.object({
        paths: z.array(z.string()).max(MAX_TRASH_DOCUMENTS).optional().describe('Document paths, e.g. ["posts/test-image.png"]'),
        ids: z.array(z.string()).max(MAX_TRASH_DOCUMENTS).optional().describe("Document ids"),
        folder: z.string().optional().describe("Delete every document in this folder, e.g. apps/old-app")
      }),
      execute: async ({ paths, ids, folder }) => {
        const out = trashDocuments(sql, { ids, folder, paths }, "ai", { max: budget?.left("documents") });
        if ("error" in out) return out;
        budget?.take("documents", out.count);
        docChanged?.(...out.deleted);
        onChange?.("document");
        onChange?.("trash");
        return { ...out, note: `In the trash until ${out.restoreUntil.slice(0, 10)}: restoreFromTrash {id: "${out.trashed[0].id}"} puts them back.` };
      }
    }),
    listTrash: tool({
      description: `What is in the trash (deleted apps, files, repos, documents, and what a bashWrite command changed), newest first, with the id to restore it and when it is deleted for good (${TRASH_DAYS} days after deleting).`,
      inputSchema: z.object({}),
      execute: async () => ({ trash: trash().list() })
    }),
    restoreFromTrash: tool({
      description:
        "Undo a deletion: put an app, file, repo or documents from the trash back as they were (an app with its data, files and domain; it serves again at once). Use the id from the delete result or listTrash. A deleted company too: its id from listCompanies (company:...).",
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
