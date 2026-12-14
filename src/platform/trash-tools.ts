// The agent's tools for the trash (trash.ts).
import { tool } from "ai";
import { z } from "zod/v4";
import { MAX_TRASH_DOCUMENTS, TRASH_DAYS, trashDocuments, type CompanyTrash, type TrashOnly } from "./trash";

/** only: restoreFromTrash puts back only these kinds, else answers the
 *  refusal (Muse's: no app or repo, mcp-no-money.ts) */
export function trashTools(
  trash: () => CompanyTrash,
  sql: any,
  onChange?: (type: string) => void,
  docChanged?: (...titles: string[]) => void,
  only?: TrashOnly
) {
  return {
    deleteDocuments: tool({
      description:
        `Delete documents: by path (as listFiles shows them), by id, or every document in a folder (e.g. "apps/old-app"). They go to the trash for ${TRASH_DAYS} days together (restoreFromTrash puts them back); no approval needed. At most ${MAX_TRASH_DOCUMENTS} in one call.`,
      inputSchema: z.object({
        paths: z.array(z.string()).max(MAX_TRASH_DOCUMENTS).optional().describe('Document paths, e.g. ["posts/test-image.png"]'),
        ids: z.array(z.string()).max(MAX_TRASH_DOCUMENTS).optional().describe("Document ids"),
        folder: z.string().optional().describe("Delete every document in this folder, e.g. apps/old-app")
      }),
      execute: async ({ paths, ids, folder }) => {
        // (Muse: the last check, right before: muse-files.ts)
        const late = only?.checkDeletes?.({ paths, ids, folder });
        if (late) return { error: late };
        const out = trashDocuments(sql, { ids, folder, paths }, "ai");
        if ("error" in out) return out;
        docChanged?.(...out.deleted);
        onChange?.("document");
        onChange?.("trash");
        return { ...out, note: `In the trash until ${out.restoreUntil.slice(0, 10)}: restoreFromTrash {id: "${out.trashed[0].id}"} puts them back.` };
      }
    }),
    listTrash: tool({
      description: `What is in the trash (deleted apps, files, repos, documents, and what a bashWrite command changed), newest first, with the id to restore it and when it is deleted for good (${TRASH_DAYS} days after deleting).`,
      inputSchema: z.object({ skip: z.number().int().min(0).default(0).describe("For older ones: how many of the newest to leave out") }),
      execute: async ({ skip }) => {
        const { trash: items, older, total } = trash().list(skip);
        // (a restored entry leaves the list, so skip would pass over others)
        const more = [older ? `${older} more, deleted earlier: listTrash {skip: ${skip + items.length}}.` : "", total > items.length ? "After restoring, call again without skip." : ""].filter(Boolean).join(" ");
        return { total, trash: items, ...(more ? { more } : {}) };
      }
    }),
    restoreFromTrash: tool({
      description:
        "Undo a deletion: put an app, file, repo or documents from the trash back as they were (an app with its data, files and domain; it serves again at once). Use the id from the delete result or listTrash. A deleted company too: its id from listCompanies (company:...).",
      inputSchema: z.object({ id: z.string().describe("Trash id") }),
      execute: async ({ id }) => {
        const out = await trash().restore(id, only);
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
