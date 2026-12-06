// The newsletter's tools (newsletter.ts): listSubscribers, draftNewsletter
// and sendToList. The same on both brands. sendToList never sends to the
// list: it sends a test to the founder, or makes a card that only the
// founder's approval sends (cards.ts founder-only actions).
import { tool } from "ai";
import { z } from "zod/v4";
import { createCard } from "../../platform/cards";
import { siteOf, type ToolContext } from "../../mcp/tools/context";

const NO_IMPORT = "Only double-opt-in subscribers from the company's own sign-up forms; no imported lists.";

export function newsletterTools(ctx: ToolContext) {
  const list = () => ctx.apps?.newsletter;
  const noApps = { error: "This company has no apps yet: the list starts with a sign-up form (the grow skill's list.md)." };
  return {
    listSubscribers: tool({
      description: `The company's newsletter list: counts by status and by source (?ref), the newest subscribers, the newsletters and the Turnstile site key for forms. ${NO_IMPORT}`,
      inputSchema: z.object({}),
      execute: async () => {
        const l = list();
        if (!l) return noApps;
        return l.overview(`${ctx.companySlug}.${ctx.apps!.sitesDomain()}`);
      }
    }),

    draftNewsletter: tool({
      description: `Save a newsletter draft (subject and a markdown or html body), or change one (id). Sends nothing. The footer (postal address, Unsubscribe) is added. ${NO_IMPORT}`,
      inputSchema: z.object({
        subject: z.string().describe("The subject line"),
        markdown: z.string().optional().describe("The body in Markdown (or html)"),
        html: z.string().optional().describe("The body as html (or markdown)"),
        id: z.string().optional().describe("A draft to change")
      }),
      execute: async (input) => {
        const l = list();
        if (!l) return noApps;
        const out = await l.draft(input);
        if ("newsletter" in out) ctx.onDataChange?.("newsletter");
        return out;
      }
    }),

    sendToList: tool({
      description:
        "test: true emails the draft to the founder only. Without test it never sends: it puts a card (subject, recipient count, preview) in the founder's approvals, and only their approval sends it, in batches. Needs a test of this version and the postal address (updateCompany). " +
        NO_IMPORT,
      inputSchema: z.object({
        id: z.string().describe("The newsletter (draftNewsletter)"),
        test: z.boolean().optional().describe("Email a test to the founder's own address")
      }),
      execute: async ({ id, test }) => {
        const l = list();
        if (!l) return noApps;
        if (test) return l.test(id);
        const out = await l.requestCard(id, (c) => createCard(ctx.sql, siteOf(ctx), { kind: "newsletter", ...c }, ctx.mcp ? "mcp" : "operator", { allowAction: true }));
        if ("card" in out) ctx.onDataChange?.("card");
        return out;
      }
    })
  };
}
