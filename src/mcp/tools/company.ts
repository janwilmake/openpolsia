// The company: whoami, listTasks, listSecrets, deleteSecret, moveSecret,
// getAnalytics, checkDomain, assignDomain and updateCompany.
import { isSharing } from "../../capabilities/payments/stripe-sharing";
import { tool } from "ai";
import { z } from "zod/v4";
import {
  appSecretLevels,
  cancelOpenLinks,
  deleteAccountSecret,
  deleteSecret,
  levelText,
  listSecrets,
  moveSecret,
  noOpenLink,
  openLinksWaiting,
  parseLevel,
  setAccountSecretsFor,
  NO_ACCOUNT_SECRETS,
  type AccountSecrets,
  type SecretLevel
} from "../../platform/secrets";
import { checkDomainForAi } from "../../capabilities/domains/domain-setup";
import { assignSubdomain } from "../../capabilities/domains/domain-wildcard";
import { setCatchall } from "../../capabilities/domains/domain-catchall";
import { agentBuyDomain, checkNameForAi } from "../../capabilities/domains/domain-sales";
import { FORWARDS_PAUSED, forwardRules } from "../../capabilities/email/mail-routes";
import { setOwnerMail } from "../../capabilities/email/owner-mail";
import { SIGNUP_MAIL_ENDED } from "../../platform/signup-mail";
import { OUR_COMPANY_SLUG, companyBrand } from "../../platform/brand";
import { accountView } from "../../capabilities/payments/billing-cycle";
import { isReservedSlug, isValidSlug, toSlug, MAX_CHOSEN_SLUG_LENGTH } from "../../platform/slugs";
import { reserveDailyLimit } from "../../platform/caps";
import { isPaidCompany, paidCeiling, payLifts } from "../../platform/paid-limits";
import { NOT_HELD_BY_OTHER_SQL, SLUG_RENAMES_PER_DAY, dropOwnHold, giveBackHold, holdCurrentSlug, ownDeletedHold, slugHeldByOther, slugHeldFor, slugSuggestions, takeOverHold, type DeletedHold } from "../../platform/slug-hold";
import { validAnalyticsApp } from "../../capabilities/analytics/analytics";
import { analyticsSummary, recentTotals } from "../../capabilities/analytics/analytics-summary";
import { wrapUntrusted } from "../../platform/cards";
import { gscConfigured, searchForCompany } from "../../capabilities/analytics/gsc";
import { MAIN_APP } from "../../capabilities/hosting/apps";
import { PLATFORM_DOMAIN, SITES_DOMAIN } from "../../platform/hosts";
import { websiteAddress } from "../../capabilities/hosting/app-address";
import { nextSkill, type StageFacts } from "../mcp-stage";
import { getAccount } from "../../capabilities/payments/stripe-connect";
import { clientOf } from "../../capabilities/payments/stripe-client-setup";
import { billingUrl } from "../../platform/billing-urls";
import { connectionApp } from "../mcp-clients";
import { mailAddressOf, sitesDomainOf, type ToolContext } from "./context";
import { knownTimeZone } from "../../capabilities/social/post-schedule";
import { mailNumbers, mailNumbersForAi } from "../../capabilities/email/mail-numbers";
import { postalAddressOf } from "../../capabilities/email/newsletter";
import { KPIS_MAX, LINE_MAX, RUN_SOURCES, contextChange, contextShown, readContexts, saveContext, sourceOf } from "../../platform/company-context";
import { planChange, planFor, savePlan, SETUP_ITEM_IDS, SETUP_MAX, WHY_MAX } from "../../platform/setup-plan";
import { CHANNEL_WHY_MAX, CHANNELS, CHANNELS_MAX, NEEDS } from "../../platform/social-channels";
import { companySetupFacts } from "../../platform/source-funnel";
import { STATE_HINT, clearIdentity as clearCompanyIdentity, getIdentity, mergedIdentity, missingFields, saveIdentity, type CompanyIdentity } from "../../platform/company-identity";
import { ROLE_NOTE } from "../../platform/members";
import { CUSTOMER_DATA_OLD_LABEL, STRICTER_PRIVACY } from "../../platform/subprocessors";
import { CUSTOMER_DATA_LABEL, forwardOff, PHONE_KEY_NOT_REPLACED, attestLink, setCustomerData } from "../../platform/customer-data";
import { waitsOff } from "../../platform/dpa-waits-yes";
import { outsideEuLink, outsideEuState } from "../../platform/outside-eu";

/** whoami in an EU company: its AI and phone services outside the EU, and
 *  whether the owner blocks them (outside-eu.ts) */
async function outsideEuLine(db: D1Database, companyId: string): Promise<string> {
  // Not the founder's own AI (this one): it works on the company as ever
  const names = `AI models in apps and in our services, and phone (calls, texts, WhatsApp)`;
  const s = await outsideEuState(db, companyId).catch(() => null);
  if (!s) return `${names}: whether the owner blocks those outside the EU isn't known just now`;
  if (s.waits) return `${names}: may process or keep data outside the EU, so they are off until the owner says yes, with one click: ${outsideEuLink(s, companyId)}. Services apps use through the company's own keys aren't blocked`;
  return s.blocked
    ? `${names}: those outside the EU are blocked by the owner since ${String(s.at).slice(0, 10)}. Services apps use through the company's own keys aren't blocked. Only the owner turns that off, signed in: ${outsideEuLink(s, companyId)}`
    : `${names}: they work, and may process or keep data outside the EU. The owner can block them: ${outsideEuLink(s, companyId)}`;
}
import { acceptDpa, dpaInput, dpaPath } from "../../platform/company-dpa";
import { companyPath } from "../../platform/company-path";
import { switchedOff } from "../../platform/subprocessor-list";
import { phoneOffForCustomerData } from "../../capabilities/phone/phone";
import { invitedFor } from "../../platform/invite-why";
import { signInOfGrant } from "../../platform/audit";
import { MAX_NESTING, checkPlacement, savePlacement } from "../../platform/company-tree";

/** The site the founder's agent came through (firmkit.ai or openpolsia.com:
 *  their session is there), for links to the founder's pages. */
const platformOrigin = (ctx: ToolContext) => ctx.mcp?.origin || `https://${PLATFORM_DOMAIN}`;

/** The owner's account secrets as this company sees them now (secrets.ts). */
const accountOf = async (ctx: ToolContext): Promise<AccountSecrets> => (ctx.apps ? await ctx.apps.accountSecrets(true).catch(() => NO_ACCOUNT_SECRETS) : NO_ACCOUNT_SECRETS);
/** The caller is the company's owner (the account level is theirs), with a
 *  connection for their account (not by auto-connect: there they are an admin). */
const callerOwns = (ctx: ToolContext, account: AccountSecrets) => !!account.ownerId && (ctx.mcp?.userId ?? "") === account.ownerId && (ctx.mcp?.role ?? "owner") === "owner";
/** A slug another company has or holds: a few to try instead, made from the
 *  requested one alone (no other company's slug is read or named). */
const slugTaken = (slug: string) => ({
  error: "Slug is already taken",
  requested: slug,
  suggestions: slugSuggestions(slug, MAX_CHOSEN_SLUG_LENGTH, (s) => isValidSlug(s) && !isReservedSlug(s)),
  hint: "The suggestions may be taken too: try one."
});
const ACCOUNT_OWNER_ONLY ="Account secrets are the owner's own (every company they own): only the owner sets, moves or deletes them.";

/** Google search (gsc.ts): the app's own domains only, the last 28 days.
 *  Queries and page URLs come from searchers: wrapped as untrusted. */
async function searchSection(ctx: ToolContext, app: string): Promise<{ search?: unknown }> {
  if (!ctx.db || !ctx.env || !gscConfigured(ctx.env)) return {};
  const views = await searchForCompany(ctx.db, ctx.companyId, { app }).catch((e) => (console.log("gsc: read failed", String(e).slice(0, 120)), []));
  if (!views.length) return {};
  const m = (r: { clicks: number; impressions: number; ctr: number; position: number }) => `${r.clicks} clicks, ${r.impressions} impressions, CTR ${(r.ctr * 100).toFixed(1)}%, position ${r.position}`;
  const list = (label: string, rows: { key: string; clicks: number; impressions: number; ctr: number; position: number }[]) =>
    rows.length ? wrapUntrusted(`${label} (from Google searchers)`, rows.map((r) => `${String(r.key).slice(0, 150)}: ${m(r)}`).join("\n")) : "(none yet)";
  return {
    search: {
      note: "Google Search Console for the app's own domain: clicks and impressions on Google, CTR, average position (1 is the top). Data comes a few days late; a new domain has none for its first days. Never invent numbers.",
      domains: views.map((v) =>
        v.status === "verified"
          ? { domain: v.domain, status: v.status, from: v.from, to: v.to, totals: v.totals, daily: v.daily, topQueries: list("top Google queries", v.queries || []), topPages: list("top pages on Google", v.pages || []), ...(v.note ? { note: v.note } : {}) }
          : { domain: v.domain, status: v.status, ...(v.note ? { note: v.note } : {}), ...(v.record ? { optionalRecord: v.record } : {}) }
      )
    }
  };
}

/** What updateCompany oldForms answers now (its parameter stays until the store freeze ends) */
const OLD_FORMS_ENDED = "Nothing to change: no website saves what its old sign-up forms send any more (since 24 December 2026). Sign-ups saved before stay: queryAppDb lists them, changeAppData deleteSignups deletes them. A form that saves needs a worker app (the signup-form recipe in start-my-business).";
export function companyInfoTools(ctx: ToolContext) {
  const sql = ctx.sql;
  return {
    listSecrets: tool({
      description:
        "See which API keys (secrets) the apps can use, never a value: each with its level (account: the owner's, for all their companies; company; app:<name>), its date and the apps that get it, and per app where each name it lists comes from (missing: none). " +
        "An app gets only the names its openpolsia.json lists; the most specific level wins (app > company > account). openLinks: open links nobody used yet. uploadSecretLink adds one.",
      inputSchema: z.object({}),
      execute: async () => {
        const account = await accountOf(ctx);
        const owner = callerOwns(ctx, account);
        let secrets: ReturnType<typeof listSecrets> = [];
        let apps: ReturnType<typeof appSecretLevels> = [];
        try {
          secrets = listSecrets(sql, account, owner);
          apps = appSecretLevels(sql, account);
        } catch {}
        const waiting = await openLinksWaiting(ctx.db, ctx.companyId);
        return {
          secrets: secrets.map((s) => ({ name: s.name, level: s.level, setAt: s.setAt, ...(s.apps.length ? { apps: s.apps } : {}), ...(s.openLink ? { setBy: "open link, nobody signed in" } : {}) })),
          ...(waiting.length ? { openLinks: waiting } : {}),
          ...(apps.length ? { apps: apps.map((a) => ({ app: a.app, secrets: Object.fromEntries(Object.entries(a.secrets).map(([n, l]) => [n, l ?? "missing"])) })) } : {}),
          accountSecrets: account.on
            ? `on: the owner's account secrets reach this company's apps${account.shared ? " (the owner turned them on here)" : " (the owner made it and nobody else was ever in it)"}`
            : `off: others are or were in this company (or it changed owner), so the owner's account secrets don't reach its apps${owner ? '. Turn them on here with updateCompany {"accountSecrets": true} (then everyone who can deploy here can read the ones an app lists), or copy one here with manageSecret move' : ""}`,
          howTo: 'In a worker app: apps/<app>/openpolsia.json {"secrets": ["NAME"]}, then env.NAME.',
          note: "A key that isn't here: uploadSecretLink (a one-time link where the founder pastes it). Never ask for a key in the chat, never print or store one."
        };
      }
    }),

    listTasks: tool({
      description: "The company's older tasks, newest first, optionally by status: a record only, nothing runs them now.",
      inputSchema: z.object({
        status: z
          .string()
          .optional()
          .describe(
            "Filter by status: todo, in_progress, completed, recurring, rejected, failed"
          )
      }),
      execute: async ({ status }) => {
        if (status) {
          return {
            tasks: [
              ...sql.exec(
                "SELECT * FROM task WHERE status = ? ORDER BY created_at DESC",
                status
              )
            ]
          };
        }
        return {
          tasks: [...sql.exec("SELECT * FROM task ORDER BY created_at DESC")]
        };
      }
    }),

    // The founder's own domain, or a name to buy here (domain-sales.ts)
    checkDomain: tool({
      description:
        "A domain for an app: its state, or one to buy.\n" +
        "[check] Why the founder's own domain on an app isn't live, and what they change at their provider (you can't; with its DNS here, what is left).\n" +
        "[price] Whether a name is free here, its price a year (Cloudflare's + 10%) and buyUrl, where the founder pays.\n" +
        "[buy] Only after the founder said yes to the name, years and price: paid with their saved card, within their limits. Above a limit, or the card refused: the answer has Stripe's page for them. A registrant's email address not confirmed yet: nothing is bought, they click the link we emailed there, then buy again.",
      inputSchema: z.object({
        app: z.string().optional().describe("App name; default the website"),
        env: z.enum(["production", "preview"]).optional().describe("production (default) or preview"),
        name: z.string().max(253).optional().describe("A domain to buy or bought here, e.g. mybakery.com"),
        years: z.number().int().min(1).max(10).optional().describe("Years (default 1)"),
        buy: z.boolean().optional().describe("Buy it now (only after the founder's yes)")
      }),
      execute: async ({ app, env, name, years, buy }: { app?: string; env?: "production" | "preview"; name?: string; years?: number; buy?: boolean }) =>
        name && !ctx.env
          ? { error: "Domains can't be bought from here." }
          : name && buy === true
            ? buyAsAgent(ctx, name, years ?? 1)
            : name
              ? checkNameForAi(ctx.env!, { companyId: ctx.companyId, name, years, origin: platformOrigin(ctx), chatgpt: !!ctx.mcp?.chatgpt, owner: (ctx.mcp?.role ?? "owner") === "owner" })
              : checkDomainForAi(ctx.db, ctx.companyId, app, env, ctx.env)
    }),

    assignDomain: tool({
      description:
        'An app on shop.example.com, no step for the founder; needs "*" on the domain. Unasked only for a new app\'s approved live version; tell the founder. ' +
        '"*.example.com": the catch-all, every subdomain (one level deep only) to this app; only on the founder\'s word.',
      inputSchema: z.object({
        app: z.string().describe('App name ("site" is the website)'),
        hostname: z.string().describe("e.g. shop.example.com; *.example.com: the catch-all"),
        env: z.enum(["production", "preview"]).default("production").describe("production (default) or preview"),
        replace: z.boolean().default(false).describe("Make it the main address; the old one goes without a redirect: only on the founder's yes")
      }),
      execute: async ({ app, hostname, env, replace }) => {
        if (!ctx.env) return { error: "Domains can't be changed from here." };
        if (/^\s*\*\./.test(hostname)) {
          if (env !== "production") return { error: "The catch-all serves the live version only: leave env out." };
          if (app !== MAIN_APP && !ctx.apps?.hasApp(app)) return { error: `There is no app called ${app}. Deploy it first (deployApp).` };
          const c = await setCatchall(ctx.env, ctx.companyId, hostname, app, { actor: ctx.runBy || "chat" });
          if (!c.ok) return { error: c.error };
          ctx.onDataChange?.("app");
          return {
            ok: true,
            catchAll: `*.${c.zone}`,
            app: c.app,
            live: c.live,
            note: c.live
              ? `Every subdomain of ${c.zone} (one level, e.g. https://anything.${c.zone}) now goes to ${c.app}, within a minute; addresses given to other apps keep theirs.`
              : `Saved, not live yet: ${c.problem} We retry by ourselves; domainStatus or domainSteps shows when it is live.`
          };
        }
        if (!ctx.apps?.hasApp(app)) return { error: `There is no app called ${app}. Deploy it first (deployApp).` };
        const r = await assignSubdomain(ctx.env, ctx.companyId, app, env, hostname, { replace, dashboardUrl: platformOrigin(ctx) + companyPath({ slug: ctx.companySlug || ctx.companyId }, "domain") });
        if (!r.ok) return { error: r.error };
        await ctx.apps.ownDomains(true).catch(() => null);
        ctx.onDataChange?.("app");
        return {
          ok: true,
          hostname: r.hostname,
          app: r.app,
          env: r.env,
          ...(r.main !== r.hostname ? { mainAddress: r.main } : {}),
          ...(r.replaced ? { replaced: r.replaced } : {}),
          note:
            (r.live ? `https://${r.hostname} is live.` : `https://${r.hostname} is being secured (padlock), usually a few minutes; check with domainStatus.`) +
            (r.main !== r.hostname
              ? ` It serves ${r.app} next to its main address ${r.main} (links keep naming that one).`
              : r.live
                ? ""
                : ` Until it is live, the app keeps its ${sitesDomainOf(ctx) || SITES_DOMAIN} address.`)
        };
      }
    }),

    getAnalytics: tool({
      description:
        'How the website or an app is doing: visitors, page views, forms sent, sources, top pages, missing pages (404s, where people came from), AI assistants and crawlers, errors (5xx are the real ones), for 7 or 30 days with the period before; the website also its email; an own domain also its Google search (queries, clicks, position). Scanner probes are never visitors. Never invent or estimate numbers; no traffic: say so. The sign-ups themselves: queryAppDb.',
      inputSchema: z.object({
        app: z.string().default(MAIN_APP).describe('App name; "site" is the website'),
        range: z.enum(["7d", "30d"]).default("7d"),
        env: z.enum(["production", "preview"]).default("production").describe("production; preview only when the founder asks about it")
      }),
      execute: async ({ app, range, env }) => {
        if (!validAnalyticsApp(app)) return { error: `"${app}" isn't a valid app name. Use "site" for the website.` };
        const s = analyticsSummary(sql, app, env, range === "30d" ? 30 : 7, Date.now(), 5);
        const t = s.totals;
        const hasTraffic = t.views + t.forms + t.api + t.ai + t.search + t.bots + t.e4 + t.e5 + t.exc + t.probes > 0;
        // Paths, sources and bot names are made by visitors: one wrapped
        // block per list ("value: count" lines), cut short
        const cut = (v: string) => String(v).slice(0, 100);
        const block = (label: string, lines: string[]) => (lines.length ? wrapUntrusted(`${label} (from visitors)`, lines.join("\n")) : "(none)");
        const list = (label: string, rows: { key: string; n: number }[]) => block(label, rows.map((r) => `${cut(r.key)}: ${r.n}`));
        return {
          app,
          env,
          from: s.from,
          to: s.to,
          hasTraffic,
          note:
            "Visitors are counted without cookies (one per browser per day); bots, AI crawlers and search engines are never counted as visitors. Errors are the ones visitors got: errors5xx (app crashes included) are the ones that matter; errors4xx are mostly missing pages. Scanner probes (/.env, /wp-admin, ...) are counted apart: they are normal internet noise, not errors and nothing to fix." +
            (hasTraffic ? "" : " Nothing was recorded in this period: say so plainly, don't invent numbers."),
          totals: {
            pageViews: t.views,
            visitors: s.visitorsCapped ? `${t.visitors}+` : t.visitors,
            formSubmissions: t.forms,
            apiCalls: t.api,
            aiCrawlerRequests: t.ai,
            searchEngineRequests: t.search,
            otherBotRequests: t.bots,
            errors4xx: t.e4,
            errors5xx: t.e5,
            appCrashes: t.exc,
            scannerProbes: t.probes
          },
          previousPeriod: { pageViews: s.previous.views, visitors: s.previous.visitors, formSubmissions: s.previous.forms, aiCrawlerRequests: s.previous.ai, errors5xx: s.previous.e5 },
          daily: s.series.map((d) => ({ day: d.day, visitors: d.visitors, pageViews: d.views })),
          countries: s.countries.map((r) => ({ country: r.key, count: r.n })),
          aiCrawlers: s.ai.map((a) => ({ name: a.name, what: a.what, requests: a.n })),
          ...(s.ai.length
            ? {
                aiCrawlersNote:
                  "Requests per AI crawler (never visitors). *-User (ChatGPT-User, Claude-User, Perplexity-User): opened for a person asking an AI now; *-SearchBot and PerplexityBot: AI search indexes; GPTBot, ClaudeBot, CCBot, Bytespider, Google-Extended, Applebot-Extended, Amazonbot, meta-externalagent: training. aiCrawlerPages: what each read most. Every app has /llms.txt (its pages for AIs) unless it ships its own."
              }
            : {}),
          searchEngines: s.search.map((a) => ({ name: a.name, what: a.what, requests: a.n })),
          sources: list("traffic sources", s.sources),
          pages: list("top pages", s.pages),
          formSubmissions: list("form submissions per path", s.forms),
          apiCalls: list("API calls per method and path", s.apiCalls),
          aiCrawlerPages: block("pages AI crawlers read", s.ai.flatMap((a) => a.pages.map((p) => `${a.name} ${cut(p.path)}: ${p.n}`))),
          errors: list("errors visitors got, status and path", s.errors.map((e) => ({ key: `${e.status ?? ""} ${e.path}`.trim(), n: e.n }))),
          missingPages: block("pages people asked for that don't exist (404), with where most came from", s.notFound.map((r) => `${cut(r.path)}: ${r.n} (from ${cut(r.from)}${r.fromN && r.fromN < r.n ? `: ${r.fromN}` : ""})`)),
          ...(s.notFound.length
            ? {
                missingPagesHint:
                  'People (not bots) who got a 404, per path; "from" is another site, a path of this app (a broken link on that page: fix it) or (direct). A page that moved or was renamed: add a redirect, "redirects": [{"from": "/old", "to": "/new"}] in the app\'s openpolsia.json ("/old/*" to "/new/*" moves a folder; 301, query kept), then deployApp and promoteApp. Counts stay for the days already counted.'
              }
            : {}),
          appCrashes: list("paths where the app crashed", s.exceptions),
          scannerProbes: list("paths scanners probed", s.probes),
          otherBots: list("other bot names", s.bots),
          ...(app === MAIN_APP && env === "production" && ctx.db ? { email: mailNumbersForAi(await mailNumbers(ctx.db, ctx.companyId)) } : {}),
          // The live home page on a phone (PageSpeed Insights, after promoteApp)
          ...(env === "production" && ctx.apps?.pageSpeedOf(app) ? { pageSpeed: ctx.apps.pageSpeedOf(app) } : {}),
          ...(env === "production" ? await searchSection(ctx, app) : {})
        };
      }
    }),

    updateCompany: tool({
      description:
        "Change the company's name, slug, description or postal address (every newsletter's footer shows it), its details (identity, the registrant of domains bought here), where it shows in the founder's list (parent), or its context: oneLiner, stage, kpis, or its setup plan (setup). " +
        "A new slug changes the website's and email address at once; the old ones stop working (kept a year for this company only). identity only from what the founder told you. " +
        "Context: only what the founder said or what was changed in this chat, never a guess.",
      inputSchema: z.object({
        name: z.string().optional().describe("New company name"),
        slug: z
          .string()
          .optional()
          .describe(
            `Unique; lowercase letters and digits, single hyphens, max ${MAX_CHOSEN_SLUG_LENGTH} chars (taken: the answer suggests others)`
          ),
        description: z
          .string()
          .optional()
          .describe("New company description"),
        postalAddress: z.string().optional().describe("Street and number, postcode, city, country, from the founder"),
        identity: z
          .object({
            name: z.string().optional().describe("Full name of the person (or the legal name)"),
            organization: z.string().optional(),
            email: z.string().optional(),
            phone: z.string().optional().describe("With the country code, e.g. +31 6 12345678"),
            street: z.string().optional(),
            city: z.string().optional(),
            postalCode: z.string().optional(),
            state: z.string().optional().describe("State or province (or region; else the city)"),
            country: z.string().optional().describe("Two-letter code, e.g. NL")
          })
          .optional()
          .describe("From the founder: replaces the fields given; complete, with a two-letter country"),
        clearIdentity: z.boolean().optional().describe("Delete the saved company details"),
        accountSecrets: z
          .boolean()
          .optional()
          .describe("Owner only, alone: true lets the owner's account secrets reach this company's apps though others are or were in it (all who deploy here can read them); false: undo"),
        customerData: z
          .boolean()
          .optional()
          .describe(`Owner or admin, alone: true turns on "${CUSTOMER_DATA_LABEL}" (the company page's card Stricter privacy): only providers with a DPA get its data, and each AI connection works here only after its user confirms (a link, once per company) that their AI account is covered by a DPA with the company, this one too; apps don't show its files or details to people signed in (env.COMPANY); false: off`),
        forwardMail: z
          .boolean()
          .optional()
          .describe("Owner only, alone: false stops forwarding the emails the company gets to the founder's own mailbox (on by default; they stay in listMail); true: on again"),
        signupMail: z
          .boolean()
          .optional()
          .describe("Owner only, alone: false stops the emails to the founder about the company's sign-ups (the first one, then at most one a day; on by default); true: on again"),
        dpa: z
          .object({ legalName: z.string(), regNo: z.string(), address: z.string(), contactEmail: z.string().optional(), accept: z.boolean() })
          .optional()
          .describe("Owner or admin, alone, only after the founder's yes: accept our DPA (/dpa) for the business: its legal name, registration number (e.g. KvK), registered address; contactEmail for privacy notices (default the owner's). The answer has the filled-in copy's link"),
        oldForms: z
          .boolean()
          .optional()
          .describe("Owner or admin, alone, only when the founder says no: false, for good: what visitors send with the website's old sign-up forms isn't saved"),
        parent: z
          .string()
          .nullable()
          .optional()
          .describe(`Show it under another of the founder's companies (id or slug; null or "": the top), up to ${MAX_NESTING} deep; only in their own list (any member may)`),
        oneLiner: z.string().nullable().optional().describe(`What it is and for whom, one line (max ${LINE_MAX})`),
        stage: z.string().nullable().optional().describe("e.g. idea, prototype, live, first sign-ups, first paying customer, 10 paying customers, or the founder's own milestone"),
        kpis: z
          .array(z.object({ name: z.string(), value: z.union([z.number(), z.string()]).optional(), period: z.string().optional(), asOf: z.string().optional().describe("YYYY-MM-DD, default today"), remove: z.boolean().optional() }))
          .optional()
          .describe(`Only the KPIs named change ({name, remove: true} drops one; max ${KPIS_MAX}). Default: visitors, sign-ups, paying customers, revenue, or the founder's own. Values only from real numbers`),
        setup: z
          .array(
            z.union([
              z.enum(SETUP_ITEM_IDS as [string, ...string[]]),
              z.object({
                item: z.enum(SETUP_ITEM_IDS as [string, ...string[]]),
                why: z.string().optional().describe(`Why it matters for this business, one line (max ${WHY_MAX})`),
                // Socials per channel (social-channels.ts; /mcp/latest only, with setup).
                // Plain strings: planChange says which value is wrong (an enum here gives the AI only "invalid input")
                channels: z
                  .array(z.object({ channel: z.string().describe(CHANNELS.join(", ")), need: z.string().describe(NEEDS.join(", ")), why: z.string().optional().describe(`One line (max ${CHANNEL_WHY_MAX})`) }))
                  .optional()
                  .describe(`socials only, up to ${CHANNELS_MAX}: whose account each channel needs here. personal: personal is fine; company-later: personal counts for now, a company profile once there are customers or ads; company: only the company's own counts; no: not for us`)
              })
            ])
          )
          .max(SETUP_MAX)
          .nullable()
          .optional()
          .describe(`The setup plan: up to ${SETUP_MAX} items of the menu, the most important first, each with why; replaces the whole plan. Leave out what it has elsewhere or doesn't need; []: no setup (a holding, an internal tool); null: back to its type's default. Done is read from the company's data, never set here`),
        source: z.enum(RUN_SOURCES).optional().describe("routine: no person in this chat (the owner's connection only). Default chat")
      }),
      execute: async ({ name, slug, description, postalAddress, identity, clearIdentity: clear, accountSecrets, customerData, forwardMail, signupMail, dpa, oldForms, parent, oneLiner, stage, kpis, setup, source }) => {
        // The setup plan (setup-plan.ts): alone, or with the context
        if (setup !== undefined) {
          if ([name, slug, description, postalAddress, identity, clear, accountSecrets, customerData, forwardMail, signupMail, dpa, oldForms, parent].some((v) => v !== undefined)) return { error: "Give setup alone, or with oneLiner, stage and kpis." };
          const plan = planChange(setup);
          if ("error" in plan) return plan;
          const context = oneLiner !== undefined || stage !== undefined || kpis !== undefined ? contextChange({ oneLiner, stage, kpis }) : null;
          if (context && "error" in context) return { error: context.error };
          const owner = (ctx.mcp?.role ?? "owner") === "owner";
          const out: Record<string, unknown> = { updated: true, companyId: ctx.companyId };
          // The context first: a refusal there (its caps with what is saved) saves nothing
          if (context) {
            const c = await saveContext(ctx.db, ctx.companyId, context, sourceOf(source, owner));
            if ("error" in c) return { error: c.error };
            out.context = contextShown((await readContexts(ctx.db, [ctx.companyId])).get(ctx.companyId));
          }
          const saved = await savePlan(ctx.db, ctx.companyId, plan.items, sourceOf(source, owner));
          if ("error" in saved) return saved;
          // (this runs in the company's own object: its facts read here)
          const shown = await planFor({ DB: ctx.db }, { companyId: ctx.companyId, own: companySetupFacts(sql), waitMs: 1500 });
          return {
            ...out,
            ...(shown ? { setupPlan: shown.line } : {}),
            note: plan.items === null ? "Back to its business type's default plan." : "Saved. Our data marks each item done; nextStep stays the one step to offer."
          };
        }
        // Saving what the website's old sign-up forms send ended for every
        // company on 24 Dec 2026 (static-signups.ts): nothing to switch. The
        // parameter stays in the schema until the store freeze ends
        if (oldForms !== undefined) {
          if ([name, slug, description, postalAddress, identity, clear, accountSecrets, customerData, forwardMail, signupMail, dpa, parent, oneLiner, stage, kpis].some((v) => v !== undefined)) return { error: "Give oldForms alone." };
          return { updated: false, note: OLD_FORMS_ENDED };
        }
        // The emails to the owner about the company's sign-ups (platform/signup-mail.ts):
        // gone, so nothing to switch (Jan, 24 Dec 2026). The parameter stays
        // in the schema until the store freeze ends
        if (signupMail !== undefined) {
          if ([name, slug, description, postalAddress, identity, clear, accountSecrets, customerData, forwardMail, dpa, oldForms, parent, oneLiner, stage, kpis].some((v) => v !== undefined)) return { error: "Give signupMail alone." };
          return { updated: false, note: SIGNUP_MAIL_ENDED };
        }
        // The company's email, also to the owner's own mailbox (email/owner-mail.ts): alone
        if (forwardMail !== undefined) {
          if ([name, slug, description, postalAddress, identity, clear, accountSecrets, customerData, signupMail, dpa, oldForms, parent, oneLiner, stage, kpis].some((v) => v !== undefined)) return { error: "Give forwardMail alone." };
          if ((ctx.mcp?.role ?? "owner") !== "owner") return { error: "Only the company's owner changes this: it is their mailbox." };
          const out = await setOwnerMail(ctx.db, ctx.companyId, forwardMail, { kind: "mcp", userId: ctx.mcp?.userId ?? null, label: ctx.mcp?.actor ?? null, via: "mcp", signedIn: await signInOfGrant(ctx.db, ctx.mcp?.grantId) });
          if ("error" in out) return out;
          // A company that holds customer data: its rules to other addresses have their own switch, on the page
          const rules = await forwardRules(ctx.db, ctx.companyId).catch(() => null);
          return { updated: true, forwardMail: out.on, to: out.to, note: out.on ? "What people write to the company also goes to this address; automated mail and newsletters stay in listMail only." : `New emails ${rules?.on ? "arrive in listMail" : "only arrive in listMail"}.`, ...(rules ? { forwardRules: { on: rules.on, rules: rules.rules, note: rules.on ? "This changed nothing for these rules: they still forward to these addresses." : FORWARDS_PAUSED } } : {}) };
        }
        // The DPA accepted for the business (company-dpa.ts): alone
        if (dpa !== undefined) {
          if ([name, slug, description, postalAddress, identity, clear, accountSecrets, customerData, parent, oneLiner, stage, kpis].some((v) => v !== undefined)) return { error: "Give dpa alone." };
          const role = ctx.mcp?.role ?? "owner";
          if (role !== "owner" && role !== "admin") return { error: "Only the company's owner and admins accept the DPA." };
          const input = dpaInput(dpa);
          if ("error" in input) return input;
          if (!ctx.env) return { error: "Not available here. Accept it on the company's page." };
          const out = await acceptDpa(ctx.env, ctx.companyId, input, { kind: "mcp", userId: ctx.mcp?.userId ?? "", label: ctx.mcp?.actor ?? null, via: "mcp", signedIn: await signInOfGrant(ctx.db, ctx.mcp?.grantId) });
          if ("error" in out) return out;
          return { updated: true, dpa: { accepted: true, legalName: out.legalName, version: out.version, at: out.acceptedAt, copy: platformOrigin(ctx) + dpaPath({ slug: ctx.companySlug || ctx.companyId }) }, note: "The copy opens for the company's team, signed in; it prints to PDF." };
        }
        // The switch "Only use providers with a data processing agreement" (customer-data.ts): alone
        if (customerData !== undefined) {
          if ([name, slug, description, postalAddress, identity, clear, accountSecrets, parent, oneLiner, stage, kpis].some((v) => v !== undefined)) return { error: "Give customerData alone." };
          const role = ctx.mcp?.role ?? "owner";
          if (role !== "owner" && role !== "admin") return { error: "Only the company's owner and admins change this." };
          const out = await setCustomerData(ctx.db, ctx.companyId, customerData, { kind: "mcp", userId: ctx.mcp?.userId ?? "", label: ctx.mcp?.actor ?? null, via: "mcp", signedIn: await signInOfGrant(ctx.db, ctx.mcp?.grantId) });
          if ("error" in out) return out;
          // Its apps' phone key: replaced at Twilio when it goes on, and
          // given to its apps again only when it is off (apps.ts phoneKey)
          const phone = out.on && ctx.env ? await phoneOffForCustomerData(ctx.env, ctx.companyId).catch((e) => ({ rotated: false, error: String(e).slice(0, 200) })) : null;
          ctx.apps?.phoneChanged();
          return {
            updated: true,
            customerData: out.on,
            // (the tool's own text at /mcp still has the old name)
            switch: `${STRICTER_PRIVACY}: "${CUSTOMER_DATA_LABEL}" (before: "${CUSTOMER_DATA_OLD_LABEL}")`,
            ...(out.on
              ? {
                  off: [...switchedOff(ctx.env), ...(await waitsOff(ctx.db, ctx.companyId)), ...(await forwardOff(ctx.db, ctx.companyId))],
                  ...(phone?.error ? { phoneKeyNotReplaced: PHONE_KEY_NOT_REPLACED } : {}),
                  note: "Every AI connection, this one too, now needs its user to confirm once for this company that their AI account is covered by a DPA with it. Give the founder attestUrl (signed in), then go on.",
                  ...(ctx.mcp?.grantId ? { attestUrl: attestLink(platformOrigin(ctx), ctx.companyId, ctx.mcp.grantId) } : {})
                }
              : {})
          };
        }
        // The company's context (company-context.ts): checked first, saved
        // after the rest went through
        const context = oneLiner !== undefined || stage !== undefined || kpis !== undefined ? contextChange({ oneLiner, stage, kpis }) : null;
        if (context && "error" in context) return { error: context.error };
        if (accountSecrets !== undefined && context) return { error: "Give accountSecrets alone." };
        const applyContext = async (): Promise<Record<string, unknown>> => {
          if (!context) return {};
          const owner = (ctx.mcp?.role ?? "owner") === "owner";
          const saved = await saveContext(ctx.db, ctx.companyId, context, sourceOf(source, owner));
          if ("error" in saved) return { contextError: saved.error };
          return { context: contextShown((await readContexts(ctx.db, [ctx.companyId])).get(ctx.companyId)) };
        };
        if (context && !name && !slug && !description && !postalAddress && !identity && !clear && parent === undefined) {
          const out = await applyContext();
          if (out.contextError) return { error: out.contextError };
          return { updated: true, companyId: ctx.companyId, ...out };
        }
        // Under another company (company-tree.ts): the calling founder's own
        // dashboard only; checked before anything else changes, saved last
        let placement: { parent: { id: string; name: string; slug: string } | null } | null = null;
        if (parent !== undefined) {
          if (accountSecrets !== undefined) return { error: "Give accountSecrets alone." };
          const userId = ctx.mcp?.userId;
          if (!userId) return { error: "parent is set over the founder's own connection only." };
          const checked = await checkPlacement(ctx.db, userId, ctx.companyId, parent);
          if ("error" in checked) return { error: checked.error };
          placement = checked;
        }
        const applyPlacement = async (): Promise<Record<string, unknown>> => {
          if (!placement || !ctx.mcp?.userId) return {};
          const saved = await savePlacement(ctx.db, ctx.mcp.userId, ctx.companyId, placement.parent?.id ?? null);
          if ("error" in saved) return { parentError: saved.error };
          return {
            parent: placement.parent ? { id: placement.parent.id, name: placement.parent.name, slug: placement.parent.slug } : null,
            parentNote: placement.parent ? `Under "${placement.parent.name}" on your dashboard (only you see this).` : "At the top of your dashboard."
          };
        };
        if (placement && !name && !slug && !description && !postalAddress && !identity && !clear) {
          const out = await applyPlacement();
          if (out.parentError) return { error: out.parentError };
          return { updated: true, companyId: ctx.companyId, ...out, ...(await applyContext()) };
        }
        if (accountSecrets !== undefined) {
          if (name || slug || description || postalAddress || identity || clear) return { error: "Give accountSecrets alone." };
          const account = await accountOf(ctx);
          if (!callerOwns(ctx, account)) return { error: "Only the company's owner turns their account secrets on or off here." };
          setAccountSecretsFor(sql, accountSecrets ? account.ownerId : null);
          ctx.apps?.accountSecretsChanged();
          ctx.onDataChange?.("secrets");
          return {
            updated: true,
            accountSecrets: accountSecrets
              ? "on: your account secrets reach this company's apps that list them, also while others are in it"
              : account.shared
                ? "off: others are or were in this company (or it changed owner), so your account secrets don't reach its apps"
                : "off once someone else joins; while you made it and nobody else was ever in it they reach its apps"
          };
        }
        if (!name && !slug && !description && !postalAddress && !identity && !clear) {
          return { error: "At least one of name, slug, description, postalAddress, identity, clearIdentity, parent, oneLiner, stage or kpis is required" };
        }
        // The company identity (company-identity.ts): the founder's session only (this tool), never an app
        // Checked now, saved only once the other changes went through (a taken slug saves nothing)
        let nextIdentity: CompanyIdentity | null = null;
        if (identity && !clear) {
          const r = await mergedIdentity(ctx.db, ctx.companyId, identity);
          if ("error" in r) return { error: `identity: ${r.error}`, ...(r.error.includes("state or province") ? { hint: STATE_HINT } : {}) };
          nextIdentity = r.identity;
        }
        const applyIdentity = async (): Promise<Record<string, unknown>> => {
          if (clear) {
            await clearCompanyIdentity(ctx.db, ctx.companyId);
            // (the owner's details, saved for another company, apply again)
            const now = await getIdentity(ctx.db, ctx.companyId);
            return { identity: now, identityCleared: true, ...(now?.sameAs ? { note: `This company has no details of its own now: it uses those of ${now.sameAs}. To delete those too: clearIdentity there.` } : {}) };
          }
          if (nextIdentity) {
            await saveIdentity(ctx.db, ctx.companyId, nextIdentity, "agent");
            return { identity: nextIdentity };
          }
          return {};
        };
        if (!name && !slug && !description && !postalAddress) return { updated: true, companyId: ctx.companyId, ...(await applyIdentity()), ...(await applyPlacement()), ...(await applyContext()) };
        let postal: string | undefined;
        if (postalAddress) {
          const p = postalAddressOf(postalAddress);
          if ("error" in p) return p;
          postal = p.address;
        }

        // Validate and check slug uniqueness
        // (a slug held for a deleted company of the owner's: theirs to give here)
        let handover: DeletedHold | null = null;
        // The founder's own connection as the owner: not an app's, not a team
        // admin's (slug-hold.ts ownDeletedHold)
        const m = ctx.mcp;
        const owner = m?.userId && (m.role ?? "owner") === "owner" && !m.app && (!m.ownerId || m.ownerId === m.userId) ? m.userId : null;
        if (slug) {
          const has = await ctx.db.prepare(`SELECT slug FROM "company" WHERE id = ?`).bind(ctx.companyId).first<{ slug: string }>();
          const sanitized = toSlug(slug, MAX_CHOSEN_SLUG_LENGTH);
          if (slug !== has?.slug && (sanitized !== slug || !isValidSlug(slug))) {
            // A slug we made (newCompanySlug: up to 16 characters, past the 15
            // one may choose) still goes from the owner's deleted company to
            // their new one, in the same form hosts need (isValidSlug)
            const ours = toSlug(slug) === slug && isValidSlug(slug) && !!owner && !!(await ownDeletedHold(ctx.db, slug, ctx.companyId, owner));
            if (!ours) {
              return {
                error: `Invalid slug. Use lowercase letters and digits, words joined by single hyphens (no underscores, no hyphen at the start or end, no "--"), at most ${MAX_CHOSEN_SLUG_LENGTH} chars.`,
                ...(sanitized ? { suggested: sanitized } : {}),
              };
            }
          }
          // Its own slug already: nothing to change (a reserved one it had stays)
          if (slug === has?.slug) slug = undefined;
        }
        if (slug) {
          // Our own company's (OUR_COMPANY_SLUG) goes from our deleted one to
          // its owner's new one, as below, and back to the company it is held
          // for itself (renamed away; a rename that failed after
          // takeOverHold); every other reserved word to nobody
          let ownHold = false;
          if (slug === OUR_COMPANY_SLUG && owner) {
            handover = await ownDeletedHold(ctx.db, slug, ctx.companyId, owner);
            ownHold = !handover && (await slugHeldFor(ctx.db, slug)) === ctx.companyId;
          }
          if (isReservedSlug(slug) && !handover && !ownHold) {
            return { error: `The slug "${slug}" is reserved for OpenPolsia's own addresses. Pick another one.` };
          }
          // Another company's, or one another company stopped using within
          // the year (slug-hold.ts). The answer names no other company's slug:
          // suggestions made from the requested one only
          const existing = await ctx.db.prepare(`SELECT 1 FROM "company" WHERE slug = ? AND id != ?`).bind(slug, ctx.companyId).first();
          if (existing) return slugTaken(slug);
          if (!handover && (await slugHeldByOther(ctx.db, slug, ctx.companyId))) {
            // ... except a deleted company's, to its owner, for a company they
            // own too (everything moved into a new one): their own connection,
            // not an app's, not a team admin's (owner above)
            handover = owner ? await ownDeletedHold(ctx.db, slug, ctx.companyId, owner) : null;
            if (!handover) return slugTaken(slug);
          }
        }
        if (!name && !slug && !description && !postalAddress) return { updated: true, companyId: ctx.companyId, ...(await applyIdentity()), ...(await applyPlacement()), ...(await applyContext()) };

        // Apply updates to D1
        const updates: string[] = [];
        const values: any[] = [];
        if (name) {
          updates.push("name = ?");
          values.push(name);
        }
        if (slug) {
          updates.push("slug = ?");
          values.push(slug);
        }
        if (description) {
          updates.push("description = ?");
          values.push(description);
        }
        if (postal) {
          updates.push("postal_address = ?");
          values.push(postal);
        }
        values.push(ctx.companyId);

        // The slug it had stays its own for a year (slug-hold.ts); the new one
        // only while no other company has or holds it (also a change at the
        // same time: the unique index, the hold in the same statement)
        if (slug) {
          // A few renames a day (each holds a slug for a year)
          const paid = await isPaidCompany(ctx.db, ctx.companyId);
          if (!(await reserveDailyLimit(ctx.db, `slug_rename:${ctx.companyId}`, paidCeiling(SLUG_RENAMES_PER_DAY, paid)))) {
            return { error: `The slug was changed ${paidCeiling(SLUG_RENAMES_PER_DAY, paid)} times today. Try again tomorrow (UTC).${paid ? "" : payLifts(null, false, true)}` };
          }
          await holdCurrentSlug(ctx.db, ctx.companyId, "rename");
          // The deleted company's hold becomes this company's, checked again
          // in the same statement; the rename below then may take it
          if (handover && !(await takeOverHold(ctx.db, slug, handover.companyId, ctx.companyId, ctx.mcp?.userId ?? ""))) return slugTaken(slug);
        }
        const at = new Date().toISOString();
        const changed = await ctx.db
          .prepare(`UPDATE "company" SET ${updates.join(", ")} WHERE id = ?${slug ? ` AND ${NOT_HELD_BY_OTHER_SQL("?", "id", "?")}` : ""}`)
          .bind(...values, ...(slug ? [slug, at] : []))
          .run()
          .catch((e) => {
            if (slug && /UNIQUE|constraint/i.test(String(e))) return null;
            throw e;
          });
        if (slug && !changed?.meta?.changes) {
          if (handover) await giveBackHold(ctx.db, slug, handover, ctx.companyId);
          return slugTaken(slug);
        }
        if (slug) await dropOwnHold(ctx.db, slug, ctx.companyId);

        // Update DO-stored metadata and context
        if (ctx.onMetadataUpdate) {
          await ctx.onMetadataUpdate({
            slug: slug || undefined,
            name: name || undefined,
          });
        }
        if (slug) ctx.companySlug = slug;
        if (name) ctx.companyName = name;
        ctx.onDataChange?.("company");
        const identityOut = await applyIdentity();
        const placementOut = await applyPlacement();

        return {
          updated: true,
          companyId: ctx.companyId,
          name: name || ctx.companyName,
          slug: slug || ctx.companySlug,
          ...(handover
            ? {
                slugFrom: {
                  // (its name could be set by its team: data)
                  deletedCompany: handover.name ? wrapUntrusted("the deleted company's name", handover.name) : null,
                  note: `This slug was held for your deleted company (deletedCompany): it is this company's now, with its email and web addresses.${handover.name ? " Restored from the trash, that company gets a new slug." : ""} Mail to ${slug}@ (also ${slug}+social@, where the old company's social accounts get password resets) now reaches this company's team, which may not be the old company's.`
                }
              }
            : {}),
          description: description || undefined,
          ...(postal ? { postalAddress: postal } : {}),
          ...identityOut,
          ...placementOut,
          ...(await applyContext())
        };
      }
    }),
  };
}

/** checkDomain buy: the agent buys on the owner's saved card
 *  (domain-sales.ts agentBuyDomain); only the owner's own agent: the card is theirs. */
async function buyAsAgent(ctx: ToolContext, name: string, years: number): Promise<Record<string, unknown>> {
  if (!ctx.env) return { error: "Domains can't be bought from here." };
  // Only the owner's own connection: the purchase goes on the owner's card
  const m = ctx.mcp;
  if (!m?.userId || (m.role ?? "owner") !== "owner" || (m.ownerId && m.ownerId !== m.userId)) return { error: "Only the owner's own AI buys on the owner's card: give the founder buyUrl (domainStatus price) instead." };
  const userId = m.userId;
  if (!userId || !ctx.userEmail) return { error: "The founder's account couldn't be read. Try again in a minute." };
  return agentBuyDomain(ctx.env, { userId, userEmail: ctx.userEmail, companyId: ctx.companyId, domain: name, years, origin: platformOrigin(ctx), brand: await companyBrand(ctx.db, ctx.companyId) });
}

/** whoami (MCP only): the company this session works on, its plan,
 *  addresses, this month's app budget, its stage and the skill for it
 *  (mcp-stage.ts), and its documents (ids for readFile). */
export function whoamiTool(ctx: ToolContext) {
  return tool({
    description:
      "The company at a glance: name, slug, addresses (website, email), the founder's email, this month's app budget, its stage with the skill that fits (nextSkill), the founder's one next step in this company (nextStep), and its documents (ids for readFile).",
    inputSchema: z.object({}),
    execute: async () => {
      const apps = ctx.apps;
      const site = apps?.list(ctx.companySlug).find((a) => a.main);
      const liveWebsite = !!site?.production;
      // A preview that never went live (Firmkit company files: research/drop-off.md): say so
      const previewOnly = !liveWebsite && !!site?.preview;
      const [usage, own, signups, live, context] = await Promise.all([
        apps ? apps.usageStatus().catch(() => null) : null,
        apps ? apps.ownDomains().catch(() => ({})) : {},
        apps && liveWebsite ? apps.signupSummary(MAIN_APP).catch(() => null) : null,
        getAccount(ctx.db, ctx.companyId, "live").catch(() => null),
        readContexts(ctx.db, [ctx.companyId])
      ]);
      let forms = 0;
      try {
        forms = recentTotals(ctx.sql, MAIN_APP, 30).forms;
      } catch {}
      const timeZone = knownTimeZone(ctx.sql);
      const stage: StageFacts = { liveWebsite, signUps: signups ? signups.total : forms, livePayments: !!live?.charges_enabled || (await isSharing(ctx.db, ctx.companyId)), ...(previewOnly ? { previewOnly: true as const } : {}) };
      const docs = [...ctx.sql.exec("SELECT id, title FROM document ORDER BY title ASC LIMIT 501")] as { id: string; title: string }[];
      const notOwner = !!ctx.mcp?.role && ctx.mcp.role !== "owner";
      const ownerId = ctx.mcp?.ownerId || ctx.mcp?.userId;
      // No plan and no trial (pricing.ts): the owner's card, limits and allowance
      const account = ctx.env && ownerId && !notOwner && !ctx.mcp?.chatgpt ? await accountView(ctx.env, ownerId, billingUrl(platformOrigin(ctx))).catch(() => null) : null;
      // The company's details are often a person's (the owner's name, phone,
      // address): only the owner sees them (members.ts)
      const identityNow = notOwner ? null : await getIdentity(ctx.db, ctx.companyId).catch(() => null);
      // In a client's name (setupPayments for; the domain page's registrant
      // choice): whose the live payments are, and domains that came with the
      // company and wait for the owner's card (migration 0073; none before)
      const client = clientOf(live);
      const needCard = notOwner
        ? []
        : ((
            await ctx.db
              .prepare(`SELECT domain FROM domain_registration WHERE company_id = ? AND state = 'registered' AND sandbox = 0 AND payment_method_id IS NULL AND auto_renew = 1 AND (handed_over_at IS NOT NULL OR imported_at IS NOT NULL) ORDER BY domain`)
              .bind(ctx.companyId)
              .all<{ domain: string }>()
              .catch(() => null)
          )?.results ?? []).map((r) => r.domain);
      return {
        company: { id: ctx.companyId, name: ctx.companyName, slug: ctx.companySlug },
        founder: { email: ctx.userEmail || null },
        // Someone in the team who isn't the owner (members.ts): who, and what
        // their role allows
        ...(notOwner ? { you: { email: ctx.mcp?.actor ?? null, role: ctx.mcp!.role, can: ROLE_NOTE[ctx.mcp!.role!], ...(await invitedFor(ctx.db, ctx.companyId, ctx.mcp!.userId)) } } : {}),
        // The company's saved details (company-identity.ts; updateCompany identity sets them)
        ...(identityNow ? { companyIdentity: { ...identityNow, missing: missingFields(identityNow) } } : {}),
        // The founder's time zone, once they gave one (post cards: post-schedule.ts)
        ...(timeZone ? { timeZone } : {}),
        // An EU company (research/eu-region.md), for the compliance-pack skill
        ...(apps?.region === "eu" ? { region: "EU: this company's own data, app databases and files are stored only in the EU", outsideEu: await outsideEuLine(ctx.db, ctx.companyId) } : {}),
        stage,
        // What it is, its stage, KPIs and this week's momentum (company-context.ts)
        context: contextShown(context.get(ctx.companyId)),
        ...(client ? { livePaymentsInNameOf: client.verified ? `${client.email} (verified with Stripe through our link)` : `${client.email} (Stripe's link sent, not done yet: stripeStatus)` } : {}),
        ...(needCard.length
          ? {
              domainRenewals: `${needCard.join(", ")} (came with the company or moved in) renew from the owner's usage wallet 35 days before they end, no card per domain: the wallet needs the money then (credit, or a card with auto-recharge); domainStatus price says the date.`
            }
          : {}),
        nextSkill: nextSkill(stage),
        plan: "free (companies are free; usage from the wallet above the allowance)",
        ...(account ?? {}),
        // The founder's billing page (not on ChatGPT: mcp-chatgpt.ts)
        ...(ctx.mcp && !ctx.mcp.chatgpt && !notOwner && !account ? { planSettings: billingUrl(platformOrigin(ctx)) } : {}),
        addresses: {
          website: websiteAddress(ctx.companySlug, own, sitesDomainOf(ctx)),
          email: await mailAddressOf(ctx)
        },
        appBudget: usage
          ? {
              month: usage.month,
              usedUsd: Math.round(usage.cost * 100) / 100,
              // (someone else pays: their limit is theirs, apps.ts usageReport)
              ...(usage.othersPay ? {} : { budgetUsd: Math.round(usage.cap * 100) / 100 }),
              includedUsd: usage.included,
              ...(usage.wallet ? { walletUsedUsd: Math.round(usage.wallet.used * 100) / 100, ...(usage.othersPay ? {} : { walletCapUsd: usage.wallet.cap }) } : {}),
              reached: usage.reached
            }
          : null,
        // app: what the connection proved to be (mcp-clients.ts), for the setup-routines skill
        connection: { client: String(ctx.runBy || "").replace(/^mcp:/, ""), app: await connectionApp(ctx.db, ctx.mcp?.grantId), access: "full" },
        workingOn: ctx.mcp?.companyArg
          ? `This call works on "${ctx.companyName}" (its company argument).`
          : ctx.mcp?.inSession === false
            ? `Calls without company work on "${ctx.companyName}". A new one: createCompany. With more than one company, every call names its company (this chat has no MCP session).`
            : `This session works on "${ctx.companyName}". Another company: pass its company (listCompanies) to every call. A new one: createCompany.`,
        companyArgument:
          ctx.mcp?.inSession === false
            ? `Pass company "${ctx.companyId}" to every company tool call for this company: with more than one company, a call without it is refused.`
            : `Every company tool takes an optional company (slug "${ctx.companySlug}" or id): that call works on it, whatever this session works on. Pass it when other chats or scheduled tasks share this connection.`,
        documents: docs.slice(0, 500).map((d) => ({ id: d.id, title: d.title })),
        ...(docs.length > 500 ? { documentsNote: "Only the first 500 documents (by title)." } : {})
      };
    }
  });
}

const levelInput = {
  level: z.string().optional().describe('"company" (default), "account" (owner only) or "app" (with app)'),
  app: z.string().optional().describe('The app, for level "app"')
};

/** deleteSecret: same names, checks and limits as before, at one level; a
 *  value is never in an answer. */
export function deleteSecretTool(ctx: ToolContext) {
  return tool({
    description: "Delete a secret at one level (default the company's), right away; apps that list it then get it from the next level, else not at all.",
    inputSchema: z.object({ name: z.string().describe("The secret's name, e.g. RESEND_KEY"), ...levelInput }),
    execute: async ({ name, level: rawLevel, app }) => {
      const n = String(name).trim().toUpperCase();
      if (!/^[A-Z0-9_]{1,64}$/.test(n)) return { error: "Not a secret name: capital letters, digits and _." };
      const level = parseLevel(rawLevel, app);
      if (typeof level !== "string") return level;
      let ownerId: string | undefined;
      if (level === "account") {
        const account = await accountOf(ctx);
        if (!callerOwns(ctx, account)) return { error: ACCOUNT_OWNER_ONLY };
        ownerId = account.ownerId!;
      }
      const deleted = ownerId ? await deleteAccountSecret(ctx.db, ownerId, n) : deleteSecret(ctx.sql, n, level);
      if (!deleted) return { error: `There is no secret called ${n} at ${levelText(level)} (listSecrets).` };
      try {
        await ctx.mcp?.onSecretChange?.(n, false, ownerId);
      } catch (e) {
        console.error("secret change hook failed", String((e as Error)?.message || e).slice(0, 200));
      }
      ctx.onDataChange?.("secrets");
      return { deleted: true, name: n, ...(level === "company" ? {} : { level }) };
    }
  });
}

/** cancelSecretLink: an open link (uploadSecretLink open) nobody used yet,
 *  by the secret's name; the link itself is never needed. */
export function cancelSecretLinkTool(ctx: ToolContext) {
  return tool({
    description: "Cancel an open link (uploadSecretLink open) before it is used: listSecrets has those that wait (openLinks).",
    inputSchema: z.object({ name: z.string().describe("The secret's name, e.g. RESEND_KEY"), level: z.string().optional().describe('"company" (default) or "app" (with app)'), app: levelInput.app }),
    execute: async ({ name, level: rawLevel, app }) => {
      const level = parseLevel(rawLevel, app);
      if (typeof level !== "string") return level;
      const n = String(name).trim().toUpperCase().slice(0, 64);
      const out = await cancelOpenLinks(ctx.db, ctx.companyId, n, level);
      if (!out.cancelled) return { error: noOpenLink(n, out.used) };
      return { cancelled: true, name: n, ...(level === "company" ? {} : { level }), ...(out.used ? { note: noOpenLink(n, out.used) } : {}) };
    }
  });
}

/** moveSecret: a secret to another level (or a copy there), decrypted and
 *  sealed again inside the platform (secrets.ts moveSecret); never a value
 *  in the call or the answer. */
export function moveSecretTool(ctx: ToolContext) {
  return tool({
    description:
      'Move or copy (copy: true) a secret to another level without its value: "account" (the owner\'s, for all their companies; owner only), "company" or "app:<name>". The most specific level wins (app > company > account). Another value at the target is never overwritten.',
    inputSchema: z.object({
      name: z.string().describe("The secret's name, e.g. OPENAI_API_KEY"),
      from: z.string().describe("Its level now (listSecrets)"),
      to: z.string().describe('"account", "company" or "app:<name>"'),
      app: z.string().optional().describe('The app, where from or to is just "app"'),
      copy: z.boolean().optional().describe("Keep it at from too")
    }),
    execute: async ({ name, from: rawFrom, to: rawTo, app, copy }) => {
      const from = parseLevel(rawFrom, app);
      if (typeof from !== "string") return { error: `from: ${from.error}` };
      const to = parseLevel(rawTo, app);
      if (typeof to !== "string") return { error: `to: ${to.error}` };
      const account = await accountOf(ctx);
      const withAccount = from === "account" || to === "account";
      if (withAccount && !callerOwns(ctx, account)) return { error: ACCOUNT_OWNER_ONLY };
      const out = await moveSecret({
        sql: ctx.sql,
        db: ctx.db,
        authSecret: ctx.env?.BETTER_AUTH_SECRET || "",
        companyId: ctx.companyId,
        ownerId: account.ownerId,
        name,
        from,
        to,
        copy: copy === true
      });
      if ("error" in out) return out;
      try {
        await ctx.mcp?.onSecretChange?.(out.name, true, withAccount ? account.ownerId! : undefined);
      } catch (e) {
        console.error("secret change hook failed", String((e as Error)?.message || e).slice(0, 200));
      }
      ctx.onDataChange?.("secrets");
      const reach = to === "account" && !account.on ? " Account secrets don't reach this company's apps until the owner turns them on here (updateCompany accountSecrets)." : "";
      return {
        ...out,
        note: `${out.name} is ${out.copied ? "also" : "now"} at ${levelText(to)}${out.alreadyThere ? " (it was there already, with the same value)" : ""}${out.copied ? `, and still at ${levelText(from)}` : ""}. Apps that list it get it from the most specific level that has it; those whose level changed start again with it.${reach}`
      };
    }
  });
}
