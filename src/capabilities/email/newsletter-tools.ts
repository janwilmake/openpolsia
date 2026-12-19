// The newsletter's tools (newsletter.ts): listSubscribers, draftNewsletter
// and sendToList. The same on both brands. sendToList never sends to the
// list by itself: it sends a test to the founder, makes a card that only an
// approval sends (cards.ts founder-only actions), or stops a send.
import { pausedRefusal } from "../payments/billing-cycle";
import { payerOf } from "../payments/payer-of";
import { tool } from "ai";
import { z } from "zod/v4";
import { createCard } from "../../platform/cards";
import { siteOf, type ToolContext } from "../../mcp/tools/context";

const NO_IMPORT = "Only double-opt-in subscribers from the company's own forms; no imported lists.";

export function newsletterTools(ctx: ToolContext) {
  const list = () => ctx.apps?.newsletter;
  const noApps = { error: "This company has no apps yet: the list starts with a sign-up form (the grow skill's list.md)." };
  return {
    listSubscribers: tool({
      description: `Who is on the newsletter list: whether it is on, counts by status and source, the newest subscribers, the newsletters, the Turnstile key for forms. ${NO_IMPORT}`,
      inputSchema: z.object({}),
      execute: async () => {
        const l = list();
        if (!l) return noApps;
        return l.overview(`${ctx.companySlug}.${ctx.apps!.sitesDomain()}`);
      }
    }),

    draftNewsletter: tool({
      description: `Save a draft (subject, Markdown body) or change one (id); sends nothing. The footer with the postal address and Unsubscribe is added. ${NO_IMPORT}`,
      inputSchema: z.object({
        subject: z.string().describe("The subject line"),
        markdown: z.string().describe("The body in Markdown"),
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
        "A newsletter to the list (no imported lists).\n" +
        "[test] Emails it to the founder only.\n" +
        "[send] Makes a card (subject, count, preview); it is sent once the founder approves it, in their approvals or by their yes to you (decideApproval), 10% first. Needs a test and the postal address (updateCompany).\n" +
        "[stop] Stops a send under way.",
      inputSchema: z.object({
        id: z.string().describe("The newsletter (sendNewsletter draft)"),
        test: z.boolean().optional().describe("A test to the founder's own address"),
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
        // (whoever pays for the company's use: payer-of.ts)
        const who = ctx.env ? await payerOf(ctx.env, ctx.companyId) : null;
        if (who?.grace?.paused) return { error: "Paused: nobody pays for this company now. Its owner, or someone in the team they let pay, does so in the dashboard." };
        const paused = ctx.env && who ? await pausedRefusal(ctx.env, who.userId) : null;
        if (paused) return { error: paused };
        const out = await l.requestCard(id, (c) => createCard(ctx.sql, siteOf(ctx), { kind: "newsletter", ...c }, ctx.mcp ? "mcp" : "operator", { allowAction: true }));
        if ("card" in out) ctx.onDataChange?.("card");
        return out;
      }
    })
  };
}
