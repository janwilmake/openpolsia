// The company: whoami, listTasks, listSecrets, deleteSecret, moveSecret,
// getAnalytics, checkDomain, assignDomain, updateCompany and sendMessage.
import { tool } from "ai";
import { z } from "zod/v4";
import {
  appSecretLevels,
  deleteAccountSecret,
  deleteSecret,
  levelText,
  listSecrets,
  moveSecret,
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
import { companyBrand } from "../../platform/brand";
import { pricingV3On } from "../../platform/pricing";
import { accountView } from "../../capabilities/payments/billing-cycle";
import { salesOnFor } from "../../capabilities/domains/registrar";
import { isReservedSlug, isValidSlug, toSlug, MAX_CHOSEN_SLUG_LENGTH } from "../../platform/slugs";
import { analyticsSummary, recentTotals, validAnalyticsApp } from "../../capabilities/analytics/analytics";
import { wrapUntrusted } from "../../platform/cards";
import { MAIN_APP } from "../../capabilities/hosting/apps";
import { PLATFORM_DOMAIN, SITES_DOMAIN } from "../../platform/hosts";
import { websiteAddress } from "../../capabilities/hosting/app-address";
import { chatAt } from "../../platform/chat-note";
import { nextSkill, type StageFacts } from "../mcp-stage";
import { getAccount } from "../../capabilities/payments/stripe-connect";
import { clientOf } from "../../capabilities/payments/stripe-client-setup";
import { billingUrl } from "../mcp-chatgpt";
import { FRESH_DAYS, weeklyReviewState } from "../../platform/weekly-review";
import { mailAddressOf, sitesDomainOf, type ToolContext } from "./context";
import { knownTimeZone } from "../../capabilities/social/post-schedule";
import { postalAddressOf } from "../../capabilities/email/newsletter";
import { STATE_HINT, clearIdentity as clearCompanyIdentity, getIdentity, mergedIdentity, missingFields, saveIdentity, type CompanyIdentity } from "../../platform/company-identity";
import { ROLE_NOTE } from "../../platform/members";
import { MAX_NESTING, checkPlacement, savePlacement } from "../../platform/company-tree";
import { paywall, trialFirstDay, trialEndsIn, trialLink, subscribeLink, PLAN_PRICE, TRIAL_DAYS, TRIAL_UNLOCKS, TRIAL_END_STOPS, planState, type PlanState } from "../../platform/paywall";
import { planPriceText } from "../../capabilities/payments/stripe";

/** The site the founder's agent came through (firmkit.cc or openpolsia.com:
 *  their session is there), for links to the founder's pages. */
const platformOrigin = (ctx: ToolContext) => ctx.mcp?.origin || `https://${PLATFORM_DOMAIN}`;

/** The owner's account secrets as this company sees them now (secrets.ts). */
const accountOf = async (ctx: ToolContext): Promise<AccountSecrets> => (ctx.apps ? await ctx.apps.accountSecrets(true).catch(() => NO_ACCOUNT_SECRETS) : NO_ACCOUNT_SECRETS);
/** The caller is the company's owner (the account level is theirs). */
const callerOwns = (ctx: ToolContext, account: AccountSecrets) => !!account.ownerId && (ctx.mcp?.userId ?? "") === account.ownerId;
const ACCOUNT_OWNER_ONLY = "Account secrets are the owner's own (every company they own): only the owner sets, moves or deletes them.";

export function companyInfoTools(ctx: ToolContext) {
  const sql = ctx.sql;
  return {
    listSecrets: tool({
      description:
        "List the secrets (API keys) apps here can get, never a value: each with its level (\"account\": the owner's own, for every company they own; \"company\"; \"app:<name>\": one app's), its date and the apps that get it from there; and per app, the level each name it lists comes from (missing: none). " +
        'A worker app names the ones it needs in its openpolsia.json ({"secrets": ["NAME"]}) and reads env.NAME; the same name may be on several levels, the most specific wins (app > company > account). uploadSecretLink adds or replaces one, moveSecret moves or copies one to another level.',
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
        return {
          secrets: secrets.map((s) => ({ name: s.name, level: s.level, setAt: s.setAt, ...(s.apps.length ? { apps: s.apps } : {}) })),
          ...(apps.length ? { apps: apps.map((a) => ({ app: a.app, secrets: Object.fromEntries(Object.entries(a.secrets).map(([n, l]) => [n, l ?? "missing"])) })) } : {}),
          accountSecrets: account.on
            ? `on: the owner's account secrets reach this company's apps${account.shared ? " (the owner turned them on here)" : " (the owner made it and nobody else was ever in it)"}`
            : `off: others are or were in this company (or it changed owner), so the owner's account secrets don't reach its apps${owner ? '. Turn them on here with updateCompany {"accountSecrets": true} (then everyone who can deploy here can read the ones an app lists), or copy one here with moveSecret' : ""}`,
          howTo: 'In a worker app: apps/<app>/openpolsia.json {"secrets": ["NAME"]}, then env.NAME.',
          note: "A key that isn't here: uploadSecretLink (a one-time link where the founder pastes it). Never ask for a key in the chat, never print or store one."
        };
      }
    }),

    listTasks: tool({
      description: "The company's older tasks, newest first, optionally by status: a record only, nothing runs them now. Recurring ones can become Claude scheduled tasks (the setup-routines skill).",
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

    // A note in the company's internal log, labelled as the outside agent's
    sendMessage: tool({
      description: "Keep a note in the company's internal log (for OpenPolsia support; the founder doesn't see it). To tell the founder something, say it in your answer.",
      inputSchema: z.object({
        content: z.string().describe("Message content")
      }),
      execute: async ({ content }) => {
        const id = crypto.randomUUID();
        sql.exec("INSERT INTO chat_message (id, role, content, source, created_at) VALUES (?, 'assistant', ?, 'mcp', ?)", id, `An outside agent (MCP) wrote:\n\n${String(content)}`, chatAt(sql));
        ctx.onDataChange?.("chat");
        return { id, sent: true };
      }
    }),

    // With DOMAIN_SALES on (domain-sales.ts), also a name to buy: the tool
    // list stays the same, only this tool's text and schema grow
    checkDomain: ctx.env && salesOnFor(ctx.env, { id: ctx.companyId, slug: ctx.companySlug })
      ? tool({
          description:
            "Check the founder's own domain (e.g. www.mybusiness.com) for an app: whether it's live, and if not, what DNS shows now and exactly what to change at their domain provider. Use it when the founder asks why their domain isn't working or how to connect it. Explain the result in plain words; the founder makes the DNS change, you can't. " +
            `With name (e.g. mybakery.com): whether that domain can be bought here and its price (Cloudflare's + 10% a year), free alternatives when it's taken, and buyUrl: give it to the founder, who pays on that page${pricingV3On(ctx.env) ? ". With buy: true (after the founder said yes to the name, years and price), you buy it yourself on the founder's saved card (auto-charge, within their limits; a receipt is emailed); above a limit or when the card is refused, the answer gives Stripe's page for the founder instead and says why" : " (you can't buy)"}. For a domain bought here: its registration, expiry, renewal and transfer state. Offer a domain when the founder has none and wants one.`,
          // Pricing v3 only: buy (the schema stays as it was before)
          inputSchema: ((base) => (pricingV3On(ctx.env) ? base.extend({ buy: z.boolean().optional().describe("With name: buy it now on the founder's saved card (only after they said yes)") }) : base) as ReturnType<typeof withBuy>)(
            z.object({
              app: z.string().optional().describe('App name; leave out for the main website ("site")'),
              env: z.enum(["production", "preview"]).optional().describe("production (default) or the app's preview address"),
              name: z.string().max(253).optional().describe("A domain to buy or one bought here, e.g. mybakery.com"),
              years: z.number().int().min(1).max(10).optional().describe("With name: years to price (default 1)")
            })
          ),
          execute: async ({ app, env, name, years, buy }: { app?: string; env?: "production" | "preview"; name?: string; years?: number; buy?: boolean }) =>
            name && buy === true
              ? buyAsAgent(ctx, name, years ?? 1)
              : name ? checkNameForAi(ctx.env!, { companyId: ctx.companyId, name, years, origin: platformOrigin(ctx), chatgpt: !!ctx.mcp?.chatgpt }) : checkDomainForAi(ctx.db, ctx.companyId, app, env)
        })
      : tool({
          description:
            "Check the founder's own domain (e.g. www.mybusiness.com) for an app: whether it's live, and if not, what DNS shows now and exactly what to change at their domain provider. Use it when the founder asks why their domain isn't working or how to connect it. Explain the result in plain words; the founder makes the DNS change, you can't.",
          inputSchema: z.object({
            app: z.string().optional().describe('App name; leave out for the main website ("site")'),
            env: z.enum(["production", "preview"]).optional().describe("production (default) or the app's preview address")
          }),
          execute: async ({ app, env }) => checkDomainForAi(ctx.db, ctx.companyId, app, env)
        }),

    assignDomain: tool({
      description:
        'Put an app (not the website) on a subdomain of the company\'s own domain, e.g. app "shop" on shop.example.com, with no step for the founder. Works only under a domain where "*" is set up (domainSteps says whether it is). Without asking only for the live version of a new app the founder approved to go live; then tell the founder the address. The address is secured within minutes; then it is the app\'s only address (its openpolsia.app address redirects there). Without "*" on that domain it says so: then ask the founder whether to add it (setupDomain wildcard, then the records they add at the provider). ' +
        'Catch-all: hostname "*.example.com" sends EVERY subdomain of a domain bought or moved here (anything.example.com, one level deep only: not a.b.example.com, not www, not example.com itself) to this app\'s live version, at once; an address given to an app of its own still goes there. The app reads which subdomain was asked from request.url or the Host header. Only on the founder\'s word; again with another app switches it; removeDomain "*.example.com" stops it.',
      inputSchema: z.object({
        app: z.string().describe('App name ("site" is the website)'),
        hostname: z.string().describe("The full address, e.g. shop.example.com; *.example.com for the catch-all"),
        env: z.enum(["production", "preview"]).default("production").describe("production (the live app, default) or its preview address"),
        replace: z.boolean().default(false).describe("Move the app away from an address assignDomain gave it before: only after the founder said yes")
      }),
      execute: async ({ app, hostname, env, replace }) => {
        if (!ctx.env) return { error: "Domains can't be changed from here." };
        if (/^\s*\*\./.test(hostname)) {
          if (env !== "production") return { error: "The catch-all serves the live version only: leave env out." };
          if (app !== MAIN_APP && !ctx.apps?.hasApp(app)) return { error: `There is no app called ${app}. Deploy it first (deployApp).` };
          const c = await setCatchall(ctx.env, ctx.companyId, hostname, app, { actor: ctx.runBy || "chat" });
          if (!c.ok) return /Company plan/.test(c.error) ? { error: c.error, ...paywall("own_domain") } : { error: c.error };
          ctx.onDataChange?.("app");
          return {
            ok: true,
            catchAll: `*.${c.zone}`,
            app: c.app,
            live: c.live,
            note: c.live
              ? `Every subdomain of ${c.zone} (one level, e.g. https://anything.${c.zone}) now goes to ${c.app}, within a minute; addresses given to other apps keep theirs.`
              : `Saved, not live yet: ${c.problem} We retry by ourselves; checkDomain or domainSteps shows when it is live.`
          };
        }
        if (!ctx.apps?.hasApp(app)) return { error: `There is no app called ${app}. Deploy it first (deployApp).` };
        const r = await assignSubdomain(ctx.env, ctx.companyId, app, env, hostname, { replace, dashboardUrl: `${platformOrigin(ctx)}/dashboard/${ctx.companyId}/domain` });
        // Not on the Company plan: the paywall (paywall.ts)
        if (!r.ok) return /Company plan/.test(r.error) ? { error: r.error, ...paywall("own_domain") } : { error: r.error };
        await ctx.apps.ownDomains(true).catch(() => null);
        ctx.onDataChange?.("app");
        return {
          ok: true,
          hostname: r.hostname,
          app: r.app,
          env: r.env,
          note: r.live
            ? `https://${r.hostname} is live.`
            : `https://${r.hostname} is being secured (padlock), usually a few minutes. Until it is live, the app keeps its ${sitesDomainOf(ctx) || SITES_DOMAIN} address; check with checkDomain.`
        };
      }
    }),

    getAnalytics: tool({
      description:
        'Real traffic numbers of the company website (app "site") or one of its apps, for the last 7 or 30 days (UTC days, today included), with the same numbers for the period before: page views, unique visitors, form submissions and API calls (per path), top sources, top pages, countries, which AI crawlers and assistants read it and which pages, search engines, other bots, the errors visitors got (5xx, app crashes included, are the real errors; 4xx such as 404s, per path) and app crashes, and scanner probes (requests for /.env, /wp-admin and the like: never visitors or errors). Use it when the founder asks how the website or an app is doing, and for updates. The sign-ups themselves: queryAppDb. Never invent or estimate numbers: if there is no traffic, say so.',
      inputSchema: z.object({
        app: z.string().default(MAIN_APP).describe('App name; "site" is the company website'),
        range: z.enum(["7d", "30d"]).default("7d"),
        env: z.enum(["production", "preview"]).default("production").describe("Keep production: the live app. preview = its test version; only when the founder asks about the preview")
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
          searchEngines: s.search.map((a) => ({ name: a.name, what: a.what, requests: a.n })),
          sources: list("traffic sources", s.sources),
          pages: list("top pages", s.pages),
          formSubmissions: list("form submissions per path", s.forms),
          apiCalls: list("API calls per method and path", s.apiCalls),
          aiCrawlerPages: block("pages AI crawlers read", s.ai.flatMap((a) => a.pages.map((p) => `${a.name} ${cut(p.path)}: ${p.n}`))),
          errors: list("errors visitors got, status and path", s.errors.map((e) => ({ key: `${e.status ?? ""} ${e.path}`.trim(), n: e.n }))),
          appCrashes: list("paths where the app crashed", s.exceptions),
          scannerProbes: list("paths scanners probed", s.probes),
          otherBots: list("other bot names", s.bots)
        };
      }
    }),

    updateCompany: tool({
      description:
        "Update the company's name, slug (URL handle), description and/or postal address (every newsletter's footer shows it). " +
        `The slug must be unique across all companies (lowercase letters and digits, words joined by single hyphens like "acme-bakery", max ${MAX_CHOSEN_SLUG_LENGTH} chars; no underscores). It changes the website's address and the email address at once; the old ones stop working. ` +
        "If the requested slug is already taken, the tool returns all existing slugs containing the requested slug so you can pick an alternative. " +
        "identity: the company's details (the registrant of domains bought here; later ads and invoices): fields given replace the saved ones; the result must be complete (name, email, phone with country code, street, city, postalCode, state or province, two-letter country). Only from what the founder told you. clearIdentity deletes them. " +
        `parent: put this company under another of the founder's (a client under their agency, a sub-company; id or slug; null or "": the top) on their own dashboard only, up to ${MAX_NESTING} levels deep; any member may, for themselves.`,
      inputSchema: z.object({
        name: z.string().optional().describe("New company name"),
        slug: z
          .string()
          .optional()
          .describe(
            `New URL slug (lowercase letters and digits, words joined by single hyphens, max ${MAX_CHOSEN_SLUG_LENGTH} chars). Must be unique.`
          ),
        description: z
          .string()
          .optional()
          .describe("New company description"),
        postalAddress: z.string().optional().describe("The company's postal address (street and number, postcode, city, country), from the founder"),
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
          .describe("The company's details, from the founder: the registrant of new domains"),
        clearIdentity: z.boolean().optional().describe("Delete the saved company details"),
        accountSecrets: z
          .boolean()
          .optional()
          .describe("The owner only, given alone: true lets the owner's account secrets reach this company's apps although others are or were in it, or it changed owner (everyone who can deploy here can then read the ones an app lists); false: only in a company the owner made and always had alone"),
        parent: z
          .string()
          .nullable()
          .optional()
          .describe('Another company of the founder\'s (id or slug) to show this one under on their dashboard; null or "": at the top. Only the calling founder\'s view')
      }),
      execute: async ({ name, slug, description, postalAddress, identity, clearIdentity: clear, accountSecrets, parent }) => {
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
          return { updated: true, companyId: ctx.companyId, ...out };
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
          return { error: "At least one of name, slug, description, postalAddress, identity, clearIdentity or parent is required" };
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
            return { identity: null, identityCleared: true };
          }
          if (nextIdentity) {
            await saveIdentity(ctx.db, ctx.companyId, nextIdentity, "agent");
            return { identity: nextIdentity };
          }
          return {};
        };
        if (!name && !slug && !description && !postalAddress) return { updated: true, companyId: ctx.companyId, ...(await applyIdentity()), ...(await applyPlacement()) };
        let postal: string | undefined;
        if (postalAddress) {
          const p = postalAddressOf(postalAddress);
          if ("error" in p) return p;
          postal = p.address;
        }

        // Validate and check slug uniqueness
        if (slug) {
          const sanitized = toSlug(slug, MAX_CHOSEN_SLUG_LENGTH);
          if (sanitized !== slug || !isValidSlug(slug)) {
            return {
              error: `Invalid slug. Use lowercase letters and digits, words joined by single hyphens (no underscores, no hyphen at the start or end, no "--"), at most ${MAX_CHOSEN_SLUG_LENGTH} chars.`,
              ...(sanitized ? { suggested: sanitized } : {}),
            };
          }

          if (isReservedSlug(slug)) {
            return { error: `The slug "${slug}" is reserved for OpenPolsia's own addresses. Pick another one.` };
          }

          const existing = await ctx.db
            .prepare(`SELECT slug FROM "company" WHERE slug = ? AND id != ?`)
            .bind(slug, ctx.companyId)
            .first();

          if (existing) {
            // Slug taken — return similar slugs so the AI can choose
            const { results: similar } = await ctx.db
              .prepare(
                `SELECT slug FROM "company" WHERE slug LIKE ? ORDER BY slug`
              )
              .bind(`%${slug}%`)
              .all();
            return {
              error: "Slug is already taken",
              requested: slug,
              existing_similar_slugs: similar.map((r: any) => r.slug),
            };
          }
        }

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

        await ctx.db
          .prepare(`UPDATE "company" SET ${updates.join(", ")} WHERE id = ?`)
          .bind(...values)
          .run();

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
          description: description || undefined,
          ...(postal ? { postalAddress: postal } : {}),
          ...identityOut,
          ...placementOut
        };
      }
    }),
  };
}

/** whoami's trial line (paywall.ts): while trialing, when it ends, what
 *  stops then and the three day-1 steps; on the free plan, the offer (not
 *  for ChatGPT: mcp-chatgpt.ts); a failed payment, the billing page. */
async function trialView(
  ctx: ToolContext,
  tier: string | null,
  plan: PlanState | null,
  done: { ownDomain: boolean; signup: boolean }
): Promise<Record<string, unknown> | null> {
  // ChatGPT: no billing; an agent trial: its claim link comes first (mcp.ts withTrial)
  if (!plan || ctx.mcp?.chatgpt || ctx.mcp?.trial) return null;
  const origin = platformOrigin(ctx);
  // The price Stripe charges (stripe.ts planPriceText)
  const price = ctx.env ? await planPriceText(ctx.env) : PLAN_PRICE;
  if (tier === "paid" && plan.trialEndsAt) {
    const test = await ctx.db
      .prepare(`SELECT 1 AS x FROM stripe_charge WHERE company_id = ? AND mode = 'test' AND captured > 0 LIMIT 1`)
      .bind(ctx.companyId)
      .first()
      .catch(() => null);
    const firstDay = trialFirstDay({ ownDomain: done.ownDomain, testPayment: !!test, signup: done.signup });
    return {
      endsAt: plan.trialEndsAt,
      endsIn: trialEndsIn(plan.trialEndsAt),
      atEnd: `Then ${price}. ${TRIAL_END_STOPS}`,
      firstDay,
      ...(firstDay.some((s) => !s.done) ? { next: "Do the open firstDay steps with the founder now: they make the trial worth keeping. Mention endsIn once when under 24 hours are left." } : {})
    };
  }
  if (tier !== "free") return null;
  if (plan.status === "past_due" || plan.status === "unpaid") {
    return { paymentFailed: true, link: billingUrl(origin), note: "The plan's last payment failed: give the founder this link to update their card." };
  }
  // One trial per founder: after one, the plan itself
  if (plan.trialUsed) {
    return {
      available: false,
      subscribe: { link: subscribeLink(origin), price },
      unlocks: TRIAL_UNLOCKS,
      when: `Their free trial was used. Once the website is live, propose the next step the business needs (payments, an own domain, an app with data) and offer the Company plan for it (subscribe: ${price}) in the same session.`
    };
  }
  return {
    available: true,
    days: TRIAL_DAYS,
    price,
    link: trialLink(origin),
    unlocks: TRIAL_UNLOCKS,
    when: "Once the website is live, propose the next step the business needs (payments, an own domain, an app with data) and offer the trial for it in the same session."
  };
}

/** checkDomain's schema with buy (its type) */
const withBuy = () =>
  z.object({
    app: z.string().optional(),
    env: z.enum(["production", "preview"]).optional(),
    name: z.string().optional(),
    years: z.number().optional(),
    buy: z.boolean().optional()
  });

/** checkDomain buy: the agent buys on the owner's saved card (pricing v3,
 *  domain-sales.ts agentBuyDomain); only the owner's own agent: the card is theirs. */
async function buyAsAgent(ctx: ToolContext, name: string, years: number): Promise<Record<string, unknown>> {
  if (!ctx.env) return { error: "Domains can't be bought from here." };
  // Only the owner's own connection: the purchase goes on the owner's card
  const m = ctx.mcp;
  if (!m?.userId || (m.role ?? "owner") !== "owner" || (m.ownerId && m.ownerId !== m.userId)) return { error: "Only the owner's own AI buys on the owner's card: give the founder buyUrl (checkDomain with name) instead." };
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
      "The company this session works on: name, slug, plan, the founder's email, its addresses (website, email), this month's app budget, its stage (live website, sign-ups, live payments) with the skill that fits it (nextSkill), whether its weekly review emails the founder (weeklyReview), and its documents (id and title, for readFile). Call it first. listCompanies and switchCompany change the company.",
    inputSchema: z.object({}),
    execute: async () => {
      const apps = ctx.apps;
      const site = apps?.list(ctx.companySlug).find((a) => a.main);
      const liveWebsite = !!site?.production;
      // A preview that never went live (research/drop-off.md): say so
      const previewOnly = !liveWebsite && !!site?.preview;
      const [tier, usage, own, signups, live, weekly, planNow] = await Promise.all([
        apps ? apps.tier().catch(() => null) : null,
        apps ? apps.usageStatus().catch(() => null) : null,
        apps ? apps.ownDomains().catch(() => ({})) : {},
        apps && liveWebsite ? apps.signupSummary(MAIN_APP).catch(() => null) : null,
        getAccount(ctx.db, ctx.companyId, "live").catch(() => null),
        weeklyReviewState(ctx.db, ctx.companyId),
        // The company's plan is its owner's (members.ts)
        ctx.mcp?.ownerId || ctx.mcp?.userId ? planState(ctx.db, (ctx.mcp.ownerId || ctx.mcp.userId)!, ctx.companyId).catch(() => null) : null
      ]);
      let forms = 0;
      try {
        forms = recentTotals(ctx.sql, MAIN_APP, 30).forms;
      } catch {}
      const timeZone = knownTimeZone(ctx.sql);
      const stage: StageFacts = { liveWebsite, signUps: signups ? signups.total : forms, livePayments: !!live?.charges_enabled, ...(previewOnly ? { previewOnly: true as const } : {}) };
      // Pricing v3 (pricing.ts): no plan and no trial; the owner's card, limits and allowance instead
      const v3 = pricingV3On(ctx.env);
      const trial = v3 ? null : await trialView(ctx, tier, planNow, { ownDomain: Object.keys(own || {}).length > 0, signup: !!signups && signups.total > 0 });
      const docs = [...ctx.sql.exec("SELECT id, title FROM document ORDER BY title ASC LIMIT 501")] as { id: string; title: string }[];
      const notOwner = !!ctx.mcp?.role && ctx.mcp.role !== "owner";
      const ownerId = ctx.mcp?.ownerId || ctx.mcp?.userId;
      const account = v3 && ctx.env && ownerId && !notOwner && !ctx.mcp?.chatgpt ? await accountView(ctx.env, ownerId, billingUrl(platformOrigin(ctx))).catch(() => null) : null;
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
        ...(notOwner ? { you: { email: ctx.mcp?.actor ?? null, role: ctx.mcp!.role, can: ROLE_NOTE[ctx.mcp!.role!] } } : {}),
        // The company's saved details (company-identity.ts; updateCompany identity sets them)
        ...(identityNow ? { companyIdentity: { ...identityNow, missing: missingFields(identityNow) } } : {}),
        // The founder's time zone, once they gave one (post cards: post-schedule.ts)
        ...(timeZone ? { timeZone } : {}),
        stage,
        ...(client ? { livePaymentsInNameOf: client.verified ? `${client.email} (verified with Stripe through our link)` : `${client.email} (Stripe's link sent, not done yet: stripeStatus)` } : {}),
        ...(needCard.length
          ? {
              domainRenewals: v3
                ? `${needCard.join(", ")} (came with the company or moved in) renew from the owner's usage wallet 35 days before they end, no card per domain: the wallet needs the money then (credit, or a card with auto-recharge); checkDomain with the name says the date.`
                : `No card is saved for the renewal of ${needCard.join(", ")} (came with the company or moved in): add one on the domains page (checkDomain with the name says by when), or auto-renew turns off then.`
            }
          : {}),
        nextSkill: nextSkill(stage),
        ...(weekly
          ? {
              weeklyReview: weekly.setUp
                ? { setUp: true, lastUpdate: weekly.lastUpdateAt }
                : {
                    setUp: false,
                    lastUpdate: weekly.lastUpdateAt,
                    // Claude's scheduled tasks: not offered to a ChatGPT connection
                    ...(ctx.mcp?.chatgpt ? {} : { next: `No weekly update reached the founder in the last ${FRESH_DAYS} days. Once the work at hand is done, offer to set up the weekly review (the setup-routines skill): a Claude scheduled task that emails the founder with sendWeeklyUpdate. Until it does, the founder gets reminders by email.` })
                  }
            }
          : {}),
        plan: v3 ? "free (companies are free; usage from the wallet above the allowance)" : tier === "paid" ? (planNow ? (planNow.trialEndsAt ? "trial" : "paid") : "trial or paid") : tier === "free" ? "free" : "unknown",
        ...(account ?? {}),
        // The trial: its end and day-1 steps, or the offer (paywall.ts); the
        // plan is the owner's, so only for them
        ...(trial && !notOwner ? { trial } : {}),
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
              budgetUsd: Math.round(usage.cap * 100) / 100,
              includedUsd: usage.included,
              ...(usage.wallet ? { walletUsedUsd: Math.round(usage.wallet.used * 100) / 100, walletCapUsd: usage.wallet.cap } : {}),
              reached: usage.reached
            }
          : null,
        connection: { client: String(ctx.runBy || "").replace(/^mcp:/, ""), access: "full" },
        workingOn: ctx.mcp?.companyArg
          ? `This call works on "${ctx.companyName}" (its company argument).`
          : ctx.mcp?.inSession === false
            ? `This connection (no MCP session) works on "${ctx.companyName}" for calls without company, in every chat on it. Another company: listCompanies, then pass its company to each call. A new one: createCompany.`
            : `This session works on "${ctx.companyName}". Another company: listCompanies, then switchCompany. A new one: createCompany.`,
        companyArgument: `Every company tool takes an optional company (slug "${ctx.companySlug}" or id): that call works on it, whatever this ${ctx.mcp?.inSession === false ? "connection" : "session"} works on. Pass it when other chats or scheduled tasks share this connection.`,
        documents: docs.slice(0, 500).map((d) => ({ id: d.id, title: d.title })),
        ...(docs.length > 500 ? { documentsNote: "Only the first 500 documents (by title)." } : {})
      };
    }
  });
}

const levelInput = {
  level: z.string().optional().describe('"company" (default), "account" (the owner\'s own, for every company they own) or "app" (with app)'),
  app: z.string().optional().describe('The app, for level "app"')
};

/** deleteSecret: same names, checks and limits as before, at one level; a
 *  value is never in an answer. */
export function deleteSecretTool(ctx: ToolContext) {
  return tool({
    description: "Delete a secret by name at one level (default the company's; listSecrets shows each one's level), right away. Apps that list it then get it from the next level that has it, else not at all.",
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

/** moveSecret: a secret to another level (or a copy there), decrypted and
 *  sealed again inside the platform (secrets.ts moveSecret); never a value
 *  in the call or the answer. */
export function moveSecretTool(ctx: ToolContext) {
  return tool({
    description:
      'Move a secret to another level, or copy it there (copy: true), without its value: it is never shown or typed again. Levels: "account" (the owner\'s own, for every company they own; the owner only), "company", "app:<name>" (one app\'s; or "app" with app). ' +
      "Apps keep getting only the names their openpolsia.json lists; the most specific level that has a name wins (app > company > account). A secret of that name at the target with another value is never overwritten.",
    inputSchema: z.object({
      name: z.string().describe("The secret's name, e.g. OPENAI_API_KEY"),
      from: z.string().describe('Its level now: "account", "company" or "app:<name>" (listSecrets)'),
      to: z.string().describe('The level it goes to: "account", "company" or "app:<name>"'),
      app: z.string().optional().describe('The app, where from or to is just "app"'),
      copy: z.boolean().optional().describe("Keep it at from too (default: moved, gone from from)")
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
