// The newsletter's tools (newsletter.ts): listSubscribers, draftNewsletter
// and sendToList. The same on both brands. sendToList never sends to the
// list by itself: it sends a test to the founder, makes a card that only an
// approval sends (cards.ts founder-only actions), or stops a send.
import { pausedRefusal } from "../payments/billing-cycle";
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
      description: `The company's newsletter list: whether it is on, counts by status and by source (?ref), the newest subscribers, the newsletters and the Turnstile site key for forms. ${NO_IMPORT}`,
      inputSchema: z.object({}),
      execute: async () => {
        const l = list();
        if (!l) return noApps;
        return l.overview(`${ctx.companySlug}.${ctx.apps!.sitesDomain()}`);
      }
    }),

    draftNewsletter: tool({
      description: `Save a newsletter draft (a subject and a Markdown body), or change one (id). Sends nothing. The footer (postal address, Unsubscribe) is added. ${NO_IMPORT}`,
      inputSchema: z.object({
        subject: z.string().describe("The subject line"),
        markdown: z.string().describe("The body in Markdown: headings, paragraphs, lists, bold, italic, links"),
        id: z.string().optional().describe("A draft to change")
      }),
      execute: async ({ subject, markdown, id }) => {
        const l = list();
        if (!l) return noApps;
        const out = await l.draft({ subject, markdown, id });
        if ("newsletter" in out) ctx.onDataChange?.("newsletter");
        return out;
      }
    }),

    sendToList: tool({
      description:
        "test: true emails the founder only; stop: true stops a send. Otherwise it never sends: it makes a card (subject, count, preview) in the founder's approvals; only an approval sends it, 10% first. Needs a tested version and the postal address (updateCompany). " +
        NO_IMPORT,
      inputSchema: z.object({
        id: z.string().describe("The newsletter (draftNewsletter)"),
        test: z.boolean().optional().describe("Email a test to the founder's own address"),
        stop: z.boolean().optional().describe("Stop sending it now")
      }),
      execute: async ({ id, test, stop }) => {
        const l = list();
        if (!l) return noApps;
        if (stop) {
          const out = l.stopSend(id);
          if ("stopped" in out) ctx.onDataChange?.("newsletter");
          return out;
        }
        if (test) return l.test(id);
        // Pricing v3 (billing-cycle.ts): bulk sending pauses after a declined card's grace or past the monthly limit
        const owner = ctx.mcp?.ownerId || ctx.mcp?.userId;
        const paused = ctx.env && owner ? await pausedRefusal(ctx.env, owner) : null;
        if (paused) return { error: paused };
        const out = await l.requestCard(id, (c) => createCard(ctx.sql, siteOf(ctx), { kind: "newsletter", ...c }, ctx.mcp ? "mcp" : "operator", { allowAction: true }));
        if ("card" in out) ctx.onDataChange?.("card");
        return out;
      }
    })
  };
}
