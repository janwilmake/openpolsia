// The phone tools (phone.ts, phone-compliance.ts): phone, phoneNumber and
// phoneCompliance. The same on both brands.
import { tool } from "ai";
import { z } from "zod/v4";
import type { ToolContext } from "../../mcp/tools/context";
import { MICROS, money } from "../payments/wallet";
import { NAME_RULE, cleanNumberName, nameNumber } from "./phone-name";
import { assignNumber, buyNumber, closePhone, enablePhone, phoneAccount, phoneView, rotateAppKey, searchNumbers, liveNumbers, setDailyCap, PHONE, PHONE_MARKUP_BPS, type PhoneEnv } from "./phone";
import type { Env } from "../../platform/types";
import { phoneAiLine } from "./phone-ai-optin";
import { phoneCompliance, COMPLIANCE_ACTIONS } from "./phone-compliance";
import { formatPhone } from "./phone-format";
import { waitForAct, type LastingAct } from "../../mcp/confirmed-act";
import { createTemplate, listTemplates, registerSender, whatsappOff, whatsappView, TEMPLATE_CATEGORIES } from "./whatsapp";
import { atLatest } from "../../mcp/mcp-stable";

const noEnv = { error: "Phone isn't available here." };

export function phoneTools(ctx: ToolContext) {
  const env = () => ctx.env as PhoneEnv | undefined;
  // A number gone is gone for good: the founder confirms it with their passkey (confirmed-act.ts)
  const ask = (db: D1Database, title: string, does: LastingAct) =>
    ctx.mcp?.userId && ctx.mcp.grantId
      ? waitForAct(db, { userId: ctx.mcp.userId, grantId: ctx.mcp.grantId, origin: ctx.mcp.origin, companyId: ctx.companyId, title, does })
      : Promise.resolve({ error: "Only the founder's own AI can ask for this." });
  const digits = (v: unknown) => String(v ?? "").replace(/[^\d]/g, "");
  const ownNumber = async (db: D1Database, number: unknown) => (await liveNumbers(db, ctx.companyId)).find((x) => digits(x.number) === digits(number));
  const routesOf = (app: string | undefined | null) => (app ? ctx.apps?.phoneRoutes(app, "production") ?? null : null);
  return {
    phone: tool({
      description:
        `The company's phone (calls and texts).\n` +
        `[status] The phone (calls and texts; Twilio's price + ${PHONE_MARKUP_BPS / 100}% from the wallet): status, numbers, apps, daily spend cap.\n` +
        `[on] Turns the phone on: needs the founder's saved card with a monthly top-up or auto-recharge, and wallet credit. The add-phone skill builds the app.\n` +
        `[cap] The daily spend cap (at most the company's monthly wallet cap).\n` +
        `[rotate] Gives the apps a new key.\n` +
        `[close] Ends the phone and releases every number for good, only after the founder said yes; with numbers it gives a confirm link: only the founder confirms it, with their passkey.\n` +
        `[whatsapp] WhatsApp Business on one of the company's numbers: status, quality rating and daily limit, or the founder's sign-up link (Meta's popup, their own business). Messages arrive in the social inbox; replies go through replySocial.\n` +
        `[whatsappRegister] Registers the company's WhatsApp number at Twilio again after a failed registration.\n` +
        `[templates] The company's WhatsApp templates with Meta's approval status; outside a contact's 24-hour window only an approved one goes (replySocial meta contentSid, variables).\n` +
        `[template] Makes a WhatsApp text template and sends it to Meta for approval. MARKETING ones go only to people who wrote to the company's WhatsApp before.\n` +
        `[whatsappOff] Takes WhatsApp off the company's number (at Meta too), only after the founder said yes; the number stays.`,
      inputSchema: z.object({
        action: z.enum(["status", "on", "cap", "rotate", "close", "whatsapp", "whatsappRegister", "templates", "template", "whatsappOff"]).optional().describe("Default status"),
        dailyCapUsd: z.number().optional().describe(`cap: USD a day (${PHONE.dailyCapMinCents / 100} to ${PHONE.dailyCapMaxCents / 100}); reached, calls stop until tomorrow (UTC)`),
        confirm: z.boolean().optional().describe("close, whatsappOff: true, once the founder agreed"),
        template: z
          .object({
            name: z.string().describe("lowercase_with_underscores"),
            language: z.string().optional().describe("Like en, nl, en_US (default en)"),
            body: z.string().describe("The text, variables as {{1}}, {{2}}"),
            category: z.enum(TEMPLATE_CATEGORIES).optional().describe("UTILITY (default) or MARKETING"),
            examples: z.record(z.string(), z.string()).optional().describe('An example per variable, like {"1": "Ada"}')
          })
          .optional()
          .describe("template: the WhatsApp template to make")
      }),
      execute: async ({ action, dailyCapUsd, confirm, template }) => {
        const e = env();
        if (!e?.DB) return noEnv;
        // WhatsApp's sign-up: every company through /mcp/latest; /mcp and /claude/mcp keep WHATSAPP_TEST_COMPANIES (whatsapp.ts whatsappOpenFor)
        const wa = { open: atLatest(ctx.mcp) };
        if (action === "whatsapp") return whatsappView(e, ctx.companyId, wa);
        if (action === "whatsappRegister") {
          const r = await registerSender(e, ctx.companyId, Date.now(), wa);
          if (!r.ok) return { error: r.error };
          ctx.onDataChange?.("phone");
          return whatsappView(e, ctx.companyId, wa);
        }
        if (action === "whatsappOff") {
          if (confirm !== true) return { error: "WhatsApp goes off the number at Meta too; signing up again takes Meta's popup. Ask the founder; with their yes, confirm: true." };
          const r = await whatsappOff(e, ctx.companyId);
          if (!r.ok) return { error: r.error };
          ctx.onDataChange?.("phone");
          return whatsappView(e, ctx.companyId, wa);
        }
        if (action === "templates") return listTemplates(e, ctx.companyId, wa);
        if (action === "template") {
          if (!template) return { error: "template: {name, body, category, examples}." };
          return createTemplate(e, ctx.companyId, template);
        }
        if (action === "on") {
          const r = await enablePhone(e, ctx.companyId);
          if (!r.ok) return { error: r.error };
          ctx.onDataChange?.("phone");
        } else if (action === "cap") {
          if (typeof dailyCapUsd !== "number") return { error: "dailyCapUsd: the most phone may spend a day, in USD." };
          const r = await setDailyCap(e, ctx.companyId, Math.round(dailyCapUsd * 100));
          if (!r.ok) return { error: r.error };
        } else if (action === "rotate") {
          const r = await rotateAppKey(e, ctx.companyId);
          if (!r.ok) return { error: r.error };
        } else if (action === "close") {
          if (confirm !== true) return { error: "Closing releases every number for good. Ask the founder; with their yes, confirm: true." };
          const account = await phoneAccount(e.DB, ctx.companyId);
          if (!account) return { error: "Phone isn't on for this company." };
          const numbers = account.status === "closed" ? [] : await liveNumbers(e.DB, ctx.companyId);
          if (numbers.length) {
            return ask(e.DB, `Close the phone of ${ctx.companyName || ctx.companySlug}: ${numbers.map((n) => formatPhone(n.number, n.country)).join(", ")} released for good`, { act: "phone_close", sid: account.account_sid, numbers: numbers.map((n) => n.number) });
          }
          if (!(await closePhone(e, ctx.companyId, "closed by the founder"))) return { error: "Twilio didn't close it; try again." };
          ctx.onDataChange?.("phone");
        }
        const ai = atLatest(ctx.mcp) ? await phoneAiLine(e as unknown as Env, ctx.companyId) : null;
        return { ...(await phoneView(e, ctx.companyId)), ...(ai ? { ai } : {}), apps: ctx.apps?.phoneApps() ?? [] };
      }
    }),

    phoneNumber: tool({
      description:
        `The company's phone numbers.\n` +
        `[search] Numbers for sale with the monthly price (Twilio's + ${PHONE_MARKUP_BPS / 100}%).\n` +
        `[buy] A number phoneStatus search found; the first month comes from the wallet. Outside US local numbers, paperwork may come first (phoneStatus requirements).\n` +
        `[assign] Points a number at an app (after the app's phone paths change too).\n` +
        `[name] Names one of the company's numbers, so everyone knows which line it is (phoneStatus and the inbox app show it; callers don't). Also to change a name.\n` +
        `[release] Gives a number back for good (no refund). Only on the founder's yes: it gives a confirm link, and only the founder confirms it, with their passkey.`,
      inputSchema: z.object({
        action: z.enum(["search", "buy", "assign", "name", "release"]),
        country: z.string().optional().describe("Two letters, default US"),
        type: z.enum(["local", "mobile", "tollfree"]).optional().describe("Default local"),
        areaCode: z.string().optional().describe("search: US or Canadian area code"),
        contains: z.string().optional().describe("search: digits the number contains"),
        number: z.string().optional().describe("buy, assign, release: the number, like +14155550123"),
        numberName: z.string().optional().describe('A short name for the number, like "Support line": ask the founder what it is for'),
        app: z.string().optional().describe("buy, assign: the app taking its calls (\"phone\" in its openpolsia.json)"),
        addressSid: z.string().optional().describe("buy: an address (setupPhone address), when the number needs one"),
        bundleSid: z.string().optional().describe("buy: an approved regulatory bundle, when the country needs one")
      }),
      execute: async (a) => {
        const e = env();
        if (!e?.DB) return noEnv;
        if (a.action === "search") return searchNumbers(e, ctx.companyId, a);
        if (a.action === "release") {
          const n = await ownNumber(e.DB, a.number);
          if (!n) return { error: "Not one of the company's numbers (phoneStatus lists them)." };
          return ask(e.DB, `Release ${formatPhone(n.number, n.country)} of ${ctx.companyName || ctx.companySlug} for good`, { act: "phone_release", number: n.number });
        }
        const name = cleanNumberName(a.numberName);
        if (a.action === "name") {
          if (!name) return { error: NAME_RULE };
          const n = await ownNumber(e.DB, a.number);
          if (!n) return { error: "Not one of the company's numbers (phoneStatus lists them)." };
          return (await nameNumber(e.DB, n, name)) ? { number: n.number, name } : { error: "The name wasn't saved. Try again in a minute." };
        }
        const app = a.app ? String(a.app).trim() : null;
        if (a.action === "assign") {
          const r = await assignNumber(e, ctx.companyId, { number: a.number, app, routes: routesOf(app) });
          return r.ok ? { number: r.number, app: r.app } : { error: r.error };
        }
        // Before anything is paid
        if (a.numberName && !name) return { error: `${NAME_RULE} Nothing was bought.` };
        const r = await buyNumber(e, ctx.companyId, { number: a.number, type: a.type, app, routes: routesOf(app), addressSid: a.addressSid, bundleSid: a.bundleSid, yes: ctx.mcp?.yes });
        if (!r.ok) return { error: r.error };
        const named = !!name && (await nameNumber(e.DB, r.number, name));
        ctx.onDataChange?.("phone");
        return {
          bought: r.number.number,
          ...(named ? { name } : {}),
          app: r.number.app,
          charged: money(r.number.monthly_micros / MICROS),
          paidUntil: r.number.paid_until.slice(0, 10),
          note: (r.number.app ? "Calls and texts go to the app now. Call it to try." : 'It answers "not taking calls" until assigned to an app.') + (name && !named ? " Its name wasn't saved: give it again with setupPhone name." : "")
        };
      }
    }),

    phoneCompliance: tool({
      description:
        "Paperwork for phone numbers, through Twilio.\n" +
        "[status] The paperwork sent for phone numbers: each record and where it stands; Twilio reviews in 1 to 3 days.\n" +
        "[requirements] Which documents and facts a country's phone numbers need.\n" +
        "[address] Paperwork steps: readSkill add-phone, Paperwork.\n" +
        "[document] Paperwork steps: readSkill add-phone, Paperwork.\n" +
        "[bundle] Paperwork steps: readSkill add-phone, Paperwork.\n" +
        "[profile] Paperwork steps: readSkill add-phone, Paperwork.\n" +
        "[shaken] Paperwork steps: readSkill add-phone, Paperwork.\n" +
        "[a2p] Text US numbers: readSkill add-phone, Texting US numbers. Sends nothing: it gives the founder's page, what to fill in, the price and the waiting time.\n" +
        "[campaign] Text US numbers: readSkill add-phone, Texting US numbers. Sends nothing: it gives the founder's page, what to fill in, the price and the waiting time.\n" +
        "[submit] Paperwork steps: readSkill add-phone, Paperwork.\n" +
        "[remove] Paperwork steps: readSkill add-phone, Paperwork.\n" +
        "[rules] Twilio reviews the paperwork in 1 to 3 days (phoneStatus paperwork). Ask the founder for every fact; never make one up. draft: true makes it without sending it.",
      inputSchema: z.object({
        action: z.enum(COMPLIANCE_ACTIONS),
        country: z.string().optional().describe("requirements, bundle: two letters"),
        type: z.enum(["local", "mobile", "tollfree", "national"]).optional().describe("requirements, bundle: number type"),
        fields: z.record(z.string(), z.any()).optional().describe("The step's facts (the error names what is missing)"),
        file: z.string().optional().describe("document: a PDF, JPEG or PNG in the company's files (up to 5 MB)"),
        documents: z.array(z.string()).optional().describe("bundle: the documents' SIDs"),
        name: z.string().optional().describe("document: a short name"),
        draft: z.boolean().optional().describe("bundle, profile, shaken: make and check it, don't send it"),
        sid: z.string().optional().describe("submit, remove: the record's SID (status lists them)")
      }),
      execute: async (a) => {
        const e = env();
        if (!e?.DB) return noEnv;
        return phoneCompliance(e, ctx.companyId, a.action, { ...a, owner: !!ctx.mcp && (!ctx.mcp.role || ctx.mcp.role === "owner"), self: ctx.apps?.inProcess() });
      }
    })
  };
}
