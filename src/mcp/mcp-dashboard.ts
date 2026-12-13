// What the dashboard did that no other MCP tool does (MCP only, step 7:
// research/mcp-only.md), for outside agents, with the dashboard routes'
// own checks and effects:
//
// - setAppEnabled: turn an app off and on again (apps.ts setDisabled). The
//   dashboard had no such button, only OpenPolsia's kill switch
//   (/apps/:id/disable, admin API): the founder turns off and on only what
//   they turned off themselves; an app OpenPolsia turned off stays off.
//   signOutUsers also signs everyone out of the app's customer login in one
//   environment (apps.ts signOutUsers: a new session key, app-auth.ts).
// - listRepos: the repos the dashboard's documents pane listed (GET /repos).
// - domainSteps: the domain page's steps and status of one domain, as text
//   (status route, domain-setup.ts and domain-guide.ts): its addresses, the
//   records to add, what DNS shows now, "*" and email on it; the Connect
//   with Cloudflare and share links.
// - setupDomain, removeDomain: the domain page's set-up (what the founder
//   ticked) and its Remove buttons (an address, the bare domain, "*").
// - setupMailDomain, mailDomainStatus, removeMailDomain: email on the
//   company's own domains (mail-domain-routes.ts; several per company, one
//   the default), each by its domain.
// - listMailRoutes, setMailRoute, removeMailRoute: where inbound mail to
//   each address on them goes (mail-routes.ts): inbox, forward or drop.
// - setReplyCopy: on an own domain that keeps its own mailbox, replies to
//   mail from one address also go to that address (mail.ts).
// Files (listFiles, fileLink, copyFile, deleteFile) are in mcp-files.ts.
//
// The domain and email tools need the Company plan and an active company,
// as the routes do (companyPassesGate); reading a
// status works on any plan (the routes only don't refresh it then). Every
// tool works on this session's company only: rows of another company are
// never found. Each write is a note in the company chat (DASHBOARD_NOTES).
import { tool } from "ai";
import { z } from "zod/v4";
import { companyPassesGate } from "../platform/plan";
import { paywall, paywallError, type PaywallFeature } from "../platform/paywall";
import { addRecordCall, ownDns } from "../capabilities/domains/domain-own-dns";
import { MAIN_APP, boughtHere, boughtSettling, cleanAppName, domainStatus, getAlias, getAppDomain, liveHere, otherAddress, previewHere, releaseAlias, setupDomain, shareToken, type DomainRow, type DomainStatus } from "../capabilities/domains/domain-setup";
import { diagnosisText, guideText } from "../capabilities/domains/domain-guide";
import { moveText } from "../capabilities/domains/domain-move";
import { releaseDomain } from "../capabilities/domains/domains";
import { companyWildcards, removeWildcard, wildcardStatus } from "../capabilities/domains/domain-wildcard";
import { catchallView, companyCatchalls, removeCatchall } from "../capabilities/domains/domain-catchall";
import { dnsMoveView, getDnsMove, startDnsMove } from "../capabilities/domains/domain-dns-move";
import { getDomain } from "tldts";
import { cloudflareConnectAvailable } from "../capabilities/domains/domain-cloudflare";
import { checkMailDomain, createMailDomain, getMailDomain, listMailDomains, mailDomainCap, mailDomainView, mailRemoveOn, removeMailDomain, setDefaultMailDomain, setLocalPart, type MailDomainRow } from "../capabilities/email/mail-domain";
import { catchAllText, listMailRoutes, removeMailRoute, setMailRoute } from "../capabilities/email/mail-routes";
import { ownDomainAddress, replyCopyList, setReplyCopy, verifiedMailDomains } from "../capabilities/email/mail";
import { companyAddress } from "../platform/hosts";
import { companyBrand, linkSite } from "../platform/brand";
import { usesCloudflare } from "../capabilities/domains/domain-cloudflare";
import { mailRecordsForBought } from "../capabilities/domains/domain-sales";
import { listRepos, refreshRepos, repoPageUrl } from "../capabilities/git/repos";
import { mcpFileTools } from "./mcp-files";
import { noteValue } from "./mcp-tools";
import type { ToolContext } from "./tools/context";
import type { Company } from "../platform/types";

/** The tools mcpDashboardTools makes (MCP_TOOL_NAMES in src/tools/index.ts). */
export const MCP_DASHBOARD_TOOLS = [
  "setAppEnabled",
  "listRepos",
  "domainSteps",
  "setupDomain",
  "removeDomain",
  "setupMailDomain",
  "mailDomainStatus",
  "removeMailDomain",
  "listMailRoutes",
  "setMailRoute",
  "removeMailRoute",
  "setReplyCopy",
  "listFiles",
  "fileLink",
  "copyFile",
  "deleteFile"
] as const;

/** The chat note of each write here (mcp-tools.ts mcpWriteNote). */
export const DASHBOARD_NOTES: Record<string, (a: any, out: any) => string | null> = {
  setAppEnabled: (a, out) =>
    [out?.unchanged ? null : `turned ${noteValue(a.app)} ${a.enabled ? "back on" : "off"}`, out?.signOut?.signedOut ? `signed everyone out of ${noteValue(a.app)} (${out.signOut.signedOut})` : null].filter(Boolean).join("; ") || null,
  setupDomain: (a, out) => (a.env === "preview" && !a.firmkitDns ? `put the preview of ${noteValue(a.app)} on ${noteValue(a.domain)}` : `set up the domain ${noteValue(out?.zone || a.domain)} for ${noteValue(a.app)}`),
  removeDomain: (a, out) => (out?.removed ? `removed ${noteValue(out.removed)} (${String(out.what || "domain").slice(0, 20)})` : null),
  setupMailDomain: (a, out) =>
    out?.error
      ? null
      : out?.localPartChanged
        ? out.default
          ? `changed the company's email address to ${noteValue(out.address)}`
          : `changed the address on ${noteValue(out.domain)} to ${noteValue(out.address)}`
        : out?.madeDefault
          ? `made ${noteValue(out.domain)} the company's email domain (${noteValue(out.address)})`
          : `set up email on ${noteValue(a.domain)}`,
  removeMailDomain: (_a, out) => (out?.removed ? `removed email on ${noteValue(out.removed)}` : null),
  setMailRoute: (_a, out) => (out?.rule ? `set mail to ${noteValue(out.rule)} to ${noteValue(out.forwardTo ? `forward to ${out.forwardTo}` : out.action)}` : null),
  removeMailRoute: (_a, out) => (out?.removed ? `removed the mail rule of ${noteValue(out.removed)}` : null),
  setReplyCopy: (_a, out) => (out?.address ? (out.on ? `replies to mail from ${noteValue(out.address)} also go to that mailbox` : `replies to mail from ${noteValue(out.address)} go only to the company inbox`) : null),
  copyFile: (a, out) => (out?.copied && !out.unchanged ? `copied the ${out.copied.kind === "document" ? "document" : "file"} ${noteValue(a.from)} to ${noteValue(a.to)}` : null),
  deleteFile: (a, out) => `deleted the ${out?.kind === "document" ? "document" : "file"} ${noteValue(a.path)} (in the trash)`,
  // The tools the company AI had, now over MCP too
  restoreAppDb: (a) => `asked you to put the live database of ${noteValue(a.app)} back to before run ${noteValue(a.run, 12)} (a card)`,
  deleteRepo: (a) => `deleted the repo ${noteValue(a.repo)} (in the trash)`
};

/** The domain and email routes' rule (pricing.ts): an own domain for every
 *  company; email on it behind the gate. refusal: the tool's answer, with
 *  its paywall (paywall.ts). */
async function planOf(ctx: ToolContext, feature: "own_domain" | "mail_domain" = "own_domain"): Promise<{ eligible: boolean; refusal: { error: string; paywall: PaywallFeature } }> {
  const company = await ctx.db.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(ctx.companyId).first<{ user_id: string }>();
  const eligible = !!company && (feature === "own_domain" || (await companyPassesGate(ctx.env!, ctx.companyId, company.user_id)));
  return { eligible, refusal: paywallError(feature) };
}

/** A domain as typed: lowercase, no scheme, path or trailing dot. "*." is
 *  kept (removeDomain tells "*" apart). */
function cleanDomain(input: unknown): string | null {
  const d = String(input ?? "")
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, "")
    .split(/[/?#]/)[0]
    .replace(/:\d+$/, "")
    .replace(/\.$/, "");
  return /^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d) && d.length <= 253 ? d : null;
}

/** One address as the domain page shows it, in text. */
function addressView(s: DomainStatus, links: { cloudflare?: string; share?: string }) {
  return {
    app: s.app,
    env: s.env,
    hostname: s.hostname,
    live: s.live,
    status: s.live ? "live" : s.stageLabel,
    provider: s.provider.name,
    problem: s.problem || undefined,
    ...otherAddress(s, { hostname: s.bare.hostname, added: s.bare.added, live: s.bare.live, note: s.bare.note || undefined }),
    // Still serving a site elsewhere: move without downtime (records first, then the switch)
    steps: s.live ? undefined : s.move ? moveText(s.hostname, s.move, s.guide.labels, s.guide.proxy) : guideText(s.guide),
    dns: s.live || s.move || !s.diagnosis ? undefined : diagnosisText(s.diagnosis),
    connectWithCloudflare: links.cloudflare,
    shareLink: links.share
  };
}

async function stepsOf(ctx: ToolContext, input: unknown, share: boolean) {
  const env = ctx.env!;
  const d = cleanDomain(input);
  if (!d) return { error: "Give a domain, e.g. example.com or www.example.com." };
  const host = d.replace(/^\*\./, "");
  const { eligible } = await planOf(ctx);
  const origin = ctx.mcp?.origin || "https://openpolsia.com";
  const cf = cloudflareConnectAvailable(env) && eligible;
  // Its addresses: the hostname itself, every address in the zone, or the
  // address that www or the bare domain redirects to
  const { results } = await ctx.db
    .prepare(`SELECT * FROM custom_domain WHERE company_id = ?1 AND (hostname = ?2 OR zone = ?2 OR hostname IN (SELECT primary_hostname FROM domain_alias WHERE hostname = ?2 AND company_id = ?1)) ORDER BY created_at`)
    .bind(ctx.companyId, host)
    .all<DomainRow>();
  // An app with several addresses: which one is its main address
  const { results: counts } = await ctx.db
    .prepare(
      `SELECT d.app_name, d.env, COUNT(*) AS n,
         (SELECT m.hostname FROM custom_domain m WHERE m.company_id = d.company_id AND m.app_name = d.app_name AND m.env = d.env ORDER BY COALESCE(m.is_primary, 0) DESC, m.created_at, m.hostname LIMIT 1) AS main
       FROM custom_domain d WHERE d.company_id = ? GROUP BY d.app_name, d.env`
    )
    .bind(ctx.companyId)
    .all<{ app_name: string; env: string; n: number; main: string }>();
  const mainOf = (r: DomainRow) => (counts || []).find((c) => c.app_name === r.app_name && c.env === r.env && c.n > 1)?.main;
  const addresses = [];
  for (const row of results || []) {
    const s = await domainStatus(env, row, { refresh: eligible });
    if (!s) continue;
    const main = mainOf(row);
    const role = main ? { main: main === row.hostname } : {};
    const bought = await boughtHere(ctx.db, ctx.companyId, row);
    if (bought) {
      // Bought here: its records are ours, there are no steps for anyone
      const v = addressView(s, {});
      addresses.push({
        ...v,
        ...role,
        boughtHere: true,
        steps: undefined,
        dns: undefined,
        problem: undefined,
        status: s.live ? v.status : boughtSettling(s.hostname, bought.at, !!row.active_at),
        // (Not used: nothing is being set up)
        ...otherAddress(s, {
          hostname: s.bare.hostname,
          added: s.bare.added,
          live: s.bare.live,
          note: s.bare.live ? undefined : !s.bare.added ? s.bare.note || undefined : boughtSettling(s.bare.hostname || s.hostname, bought.at)
        })
      });
      continue;
    }
    // Its DNS is here (bought or moved here): no provider, no Connect with Cloudflare
    const now = (await ctx.db.prepare(`SELECT * FROM custom_domain WHERE hostname = ?`).bind(row.hostname).first<DomainRow>()) || row;
    const preview = s.live ? null : await previewHere(env, now);
    if (preview) {
      addresses.push({ ...addressView(s, {}), ...role, dnsHere: true, ...preview, dns: undefined, problem: undefined });
      continue;
    }
    const v = addressView(s, {});
    const here = s.live ? null : await liveHere(env, now, v.steps || "");
    if (here) {
      addresses.push({ ...v, ...role, dnsHere: true, ...here, ...(here.status ? { dns: undefined, problem: undefined } : {}) });
      continue;
    }
    const q = new URLSearchParams({ company: ctx.companyId, app: s.app, env: s.env, host: s.hostname });
    addresses.push({
      ...addressView(s, {
        cloudflare: cf && !s.live && s.provider.key === "cloudflare" ? `${origin}/api/domains/cloudflare/start?${q}` : undefined,
        share: share ? `${origin}/domain-steps/${await shareToken(ctx.db, row)}` : undefined
      }),
      ...role
    });
  }
  const zones = new Set([host, ...(results || []).map((r) => r.zone).filter((z): z is string => !!z)]);
  const wildcards = [];
  // Only "*" asked for, and the DNS is here
  let here = false;
  for (const w of (await companyWildcards(ctx.db, ctx.companyId)).filter((w) => zones.has(w.zone) || host.endsWith("." + w.zone))) {
    const s = await wildcardStatus(env, w, { refresh: eligible });
    const own = s.live ? null : await ownDns(env, { hostname: w.zone, company_id: ctx.companyId });
    here ||= !!own && !addresses.length;
    wildcards.push({
      name: s.name,
      live: s.live,
      status: s.live ? "live: setupDomain address puts apps on subdomains here" : s.verified ? "waiting for the record" : "waiting for the ownership record",
      records: s.live
        ? undefined
        : own
          ? s.records.map((r) => addRecordCall(w.zone, r.type, r.name, r.value.replace(/\.$/, "")))
          : s.records.map((r) => `${s.labels.type}: ${r.type} | ${s.labels.name}: ${r.name} | ${s.labels.value}: ${r.value}${s.proxy && r.type === "CNAME" ? " | Proxy status: DNS only" : ""}`)
    });
  }
  const m = (await listMailDomains(ctx.db, ctx.companyId)).find((r) => zones.has(r.domain) || host.endsWith("." + r.domain));
  const mail = m ? await mailView(ctx, m) : undefined;
  // The catch-all of the domain (domain-catchall.ts): every subdomain to one app
  const c = (await companyCatchalls(ctx.db, ctx.companyId)).filter((x) => zones.has(x.zone) || host.endsWith("." + x.zone)).map(catchallView)[0];
  const catchAll = c && { ...c, status: c.live ? `live: every subdomain of ${c.zone} (one level) goes to ${c.app}` : `not live yet${c.problem ? `: ${c.problem}` : ""} (we retry by ourselves)` };
  // Use Firmkit DNS (domain-dns-move.ts): the move of the domain's DNS here
  const moveRow = await getDnsMove(ctx.db, getDomain(host) || host);
  const dnsMove = moveRow && moveRow.company_id === ctx.companyId ? dnsMoveView(moveRow) : undefined;
  if (!addresses.length && !wildcards.length && !mail && !catchAll && !dnsMove) {
    const { results: own } = await ctx.db.prepare(`SELECT hostname FROM custom_domain WHERE company_id = ? ORDER BY created_at`).bind(ctx.companyId).all<{ hostname: string }>();
    return {
      domain: host,
      connected: false,
      note: `${host} isn't connected to this company. setupDomain connects it.`,
      companyDomains: (own || []).map((r) => r.hostname)
    };
  }
  return {
    domain: host,
    addresses,
    ...(wildcards.length ? { wildcard: wildcards } : {}),
    ...(catchAll ? { catchAll } : {}),
    ...(dnsMove ? { firmkitDns: dnsMove } : {}),
    ...(mail ? { email: mail } : {}),
    note:
      (addresses.some((a) => "boughtHere" in a) ? "An address with boughtHere: bought here, we manage its DNS: never ask the founder to change its records. Others: " : "") +
      (addresses.some((a) => "dnsHere" in a) ? "An address with dnsHere: the domain's DNS is here, its steps say what is left; nobody goes to a provider. Others: " : "") +
      (here || (addresses.length && addresses.every((a) => "dnsHere" in a || "boughtHere" in a))
        ? "Changes usually show within minutes."
        : "The founder (or whoever manages the domain) adds the records at the domain's provider; you can't. Changes usually show within minutes. " +
          "Connect with Cloudflare adds them in one click: the founder opens the link in the browser where they are signed in to OpenPolsia. " +
          (share ? "The share link shows only the steps (nothing about the company) to whoever manages the domain." : "share: true gives a link with only the steps, for whoever manages the domain."))
  };
}

/** The address the company sends from when it asks for none: its own
 *  domain's once verified, else its brand address (<slug>@firmkit.cloud
 *  for a Firmkit company). */
async function ownDomainAddressOf(ctx: ToolContext): Promise<string> {
  return (await ownDomainAddress(ctx.db, ctx.companyId)) || companyAddress(ctx.companySlug, await companyBrand(ctx.db, ctx.companyId));
}

async function mailView(ctx: ToolContext, row: MailDomainRow) {
  const v = await mailDomainView(row, ctx.companySlug, await mailRemoveOn(ctx.db, ctx.companyId));
  return {
    domain: v.domain,
    address: v.address,
    default: v.isDefault,
    status: v.removeOn
      ? `paused: no saved card with auto-recharge or a monthly top-up, so the company sends from its shared address; back within 15 minutes once the founder adds one on /billing, else removed on ${v.removeOn.slice(0, 10)}`
      : v.status === "verified"
        ? `verified: the company sends from any address at ${v.domain}${v.isDefault ? `, by default from ${v.address}` : ""}`
        : v.status === "pending"
          ? "waiting for the records"
          : "failed: set it up again",
    receiving: v.receiving,
    ...(v.receiving ? { catchAll: catchAllText(row) } : {}),
    provider: v.provider.name,
    records: v.status === "verified" ? undefined : v.records.map((r) => ({ ok: r.ok, purpose: r.purpose, type: r.type, name: r.name, value: r.value, ...(r.priority !== undefined ? { priority: r.priority } : {}), ...(r.note ? { note: r.note } : {}) })),
    giveUpAt: v.giveUpAt || undefined,
    checkedAt: v.checkedAt || undefined
  };
}

export function mcpDashboardTools(ctx: ToolContext) {
  const noEnv = { error: "This can't be changed from here." };
  return {
    setAppEnabled: tool({
      description:
        "Turn an app off (visitors get \"This app is turned off\", its crons and payment keys stop; nothing is deleted) or back on. Only an app the founder turned off can be turned back on here; one OpenPolsia turned off stays off. signOutUsers also signs everyone out of the app's customer login (\"auth\" in its openpolsia.json) in that environment: every session and unused email link stops working.",
      inputSchema: z.object({
        app: z.string().describe('App name ("site" is the website)'),
        enabled: z.boolean().describe("false: turn it off; true: turn it back on (or keep it on)"),
        signOutUsers: z.enum(["preview", "production"]).optional().describe("Also sign out everyone signed in to the app in this environment")
      }),
      execute: async ({ app, enabled, signOutUsers }) => {
        if (!ctx.apps?.hasApp(app)) return { error: `No app named "${app}".` };
        const out = ctx.apps.setDisabled(app, !enabled, enabled ? undefined : "Turned off by the founder", "founder");
        if (out.error) return out;
        const signedOut = signOutUsers ? ctx.apps.signOutUsers(app, signOutUsers) : null;
        await ctx.apps.ownDomains(true).catch(() => null);
        ctx.onDataChange?.("app");
        return { app, enabled, ...(out.unchanged ? { unchanged: true, note: `It was already ${enabled ? "on" : "off"}.` } : {}), ...(signedOut ? { signOut: signedOut } : {}) };
      }
    }),

    listRepos: tool({
      description: "The company's Git repos: name, folder, last commit, public or private, and its page (where the founder revokes links or deletes it at once). listRepos history lists a repo's commits; manageRepo visibility makes one public or private.",
      inputSchema: z.object({}),
      execute: async () => {
        const site = linkSite(ctx.mcp?.origin).brand.siteDomain;
        // What came in by git push or importRepo since the last read
        await refreshRepos(ctx);
        return {
          repos: listRepos(ctx.sql).map((r) => ({ ...r, page: repoPageUrl(ctx.companySlug, r.name, site) })),
          reposPage: repoPageUrl(ctx.companySlug, undefined, site)
        };
      }
    }),

    domainSteps: tool({
      description:
        "The domain page for one of the company's own domains, as text: each address on it (app, live or not, what is wrong), the records to add at the domain's provider (steps), what DNS shows now, the other one of www and the bare domain (bareDomain or wwwAddress: it redirects to the address), \"*\" and email on it, and a Connect with Cloudflare link when the domain is at Cloudflare. Use it after setupDomain and whenever the founder asks how to connect a domain or why it isn't live.",
      inputSchema: z.object({
        domain: z.string().optional().describe("e.g. example.com or www.example.com; leave out when the company has one domain"),
        share: z.boolean().default(false).describe("Also a link with only the steps, for whoever manages the domain")
      }),
      execute: async ({ domain, share }) => {
        if (!ctx.env) return noEnv;
        if (domain) return stepsOf(ctx, domain, share);
        // No domain: the company's only one, else which ones it has
        const { results } = await ctx.db.prepare(`SELECT DISTINCT COALESCE(zone, hostname) AS d FROM custom_domain WHERE company_id = ? ORDER BY 1 LIMIT 20`).bind(ctx.companyId).all<{ d: string }>();
        const zones = (results || []).map((r) => r.d);
        if (zones.length === 1) return stepsOf(ctx, zones[0], share);
        return { error: zones.length ? `Pass domain: one of ${zones.join(", ")}.` : "This company has no domain yet: setupDomain connects one." };
      }
    }),

    setupDomain: tool({
      description:
        "Connect the company's own domain to an app, as the founder's domain page does (Company plan, active company): www.example.com, the bare example.com, preview.example.com (the app's preview), \"*\" (setupDomain address then puts apps on subdomains by itself) and email (website only: hello@example.com). Each part on its own; a subdomain typed (shop.example.com) is that address. env: \"preview\" puts the app's preview on exactly the subdomain typed (test.example.com) and sets up nothing else: no www, bare domain or email; whoever has that address sees the preview. An app can have several addresses, as a Cloudflare Worker has several custom domains: a new one is added next to the ones it has and serves the same app directly (GET and POST, no redirect: e.g. api.example.com for webhooks next to example.com); the first is its main address (links, emails; the others name it as canonical), primary: true makes this one main; setupDomain remove removes one. www.example.com and example.com on one app: a page load on the one that isn't main goes on to the main one (301), anything else is served there; never a separate www app. A domain bought here is set up on example.com, with www.example.com redirecting to it; a domain from elsewhere on www.example.com, with example.com redirecting. To choose www for a bought one, on the founder's word: domain www.example.com (already redirecting? setupDomain remove www.example.com first), primary: true. A domain that should only send visitors to another site: an app whose openpolsia.json is {\"redirect\": \"https://example.com\"}, with the domain connected to it. Answers with the steps (domainStatus steps): the founder adds the records at the provider. When the domain's DNS is here (bought here, or firmkitDns active) nobody goes to a provider: we make the record of a preview (env preview) ourselves, and the records of the others go in with setupDomain addRecord.",
      inputSchema: z.object({
        app: z.string().default(MAIN_APP).describe('App name ("site" is the website)'),
        domain: z.string().describe("e.g. example.com, or shop.example.com for an app"),
        env: z
          .enum(["production", "preview"])
          .default("production")
          .describe("production (the live version, default), or preview: the app's preview on exactly the subdomain in domain, e.g. test.example.com (not example.com or www); www, bare, preview, wildcard and email don't count then"),
        www: z.boolean().default(true),
        bare: z.boolean().default(true).describe("example.com itself. With www: one redirects to the other (example.com to www; www to example.com for a domain bought here)"),
        preview: z.boolean().default(false).describe("Also the preview, on a name we pick: preview.example.com (preview-shop.example.com next to shop.example.com). For a name of your own: env preview"),
        wildcard: z.boolean().default(false).describe('"*": apps on subdomains without a step for the founder'),
        email: z.boolean().default(false).describe("Email on the domain (website only); setupEmail domain does the same with a chosen address"),
        primary: z.boolean().default(false).describe("Make this the app's main address (default: only when it has none yet); its other addresses keep serving it"),
        firmkitDns: z
          .boolean()
          .default(false)
          .describe(
            "Only this: move the DNS of a domain registered elsewhere to Firmkit. We make its zone, copy the records public DNS shows (MX, SPF, DKIM, DMARC, www, usual names, the addresses connected here) and answer with 2 nameservers: the founder sets those at the registrar, nothing else changes. Once active (minutes to a day) the domain is the company's here: the catch-all (setupDomain address *.example.com) works on it. Asked again: the status"
          )
      }),
      execute: async ({ app, domain, env: version, www, bare, preview, wildcard, email, primary, firmkitDns }) => {
        if (!ctx.env) return noEnv;
        const p = await planOf(ctx);
        if (!p.eligible) return p.refusal;
        if (firmkitDns) {
          const m = await startDnsMove(ctx.env, ctx.companyId, domain, { actor: ctx.runBy || "chat" });
          if (!m.ok) return { error: m.error };
          const { ok: _ok, ...rest } = m;
          return rest;
        }
        const name = cleanAppName(app);
        if (!name) return { error: "Unknown app name." };
        if (name !== MAIN_APP && !ctx.apps?.hasApp(name)) return { error: `There is no app called ${name}.` };
        const r = await setupDomain(ctx.env, ctx.companyId, name, domain, { www, bare, preview, wildcard, email: email && name === MAIN_APP }, { primary, env: version });
        if (!r.ok) return { error: r.error };
        // Nothing set up because of a daily limit: an error, its reason first
        if (r.limited) return { error: `Nothing was set up: ${r.limited}`, zone: r.zone, ...(r.errors.length > 1 ? { notSetUp: r.errors } : {}) };
        await ctx.apps?.ownDomains(true).catch(() => null);
        ctx.onDataChange?.("app");
        return { zone: r.zone, ...(r.notice ? { notice: r.notice } : {}), ...(r.errors.length ? { notSetUp: r.errors } : {}), ...(await stepsOf(ctx, version === "preview" ? domain : r.zone, false)) };
      }
    }),

    removeDomain: tool({
      description:
        "Remove an address the company's own domain gives an app, as the domain page's Remove does: an address (www.example.com: the app keeps its other addresses, the oldest becoming main when this was the main one; with none left it goes back to its openpolsia.app address), only the one that redirects (example.com of a www address, or www.example.com of a bare one), or \"*\" (*.example.com: apps already on subdomains keep them; it also stops the catch-all, setupDomain address's *.example.com). Right away, no trash: setupDomain connects it again.",
      inputSchema: z.object({ hostname: z.string().describe("www.example.com, example.com, or *.example.com") }),
      execute: async ({ hostname }) => {
        if (!ctx.env) return noEnv;
        const h = cleanDomain(hostname);
        if (!h) return { error: "Give the address, e.g. www.example.com or *.example.com." };
        const done = async (out: Record<string, unknown>) => {
          await ctx.apps?.ownDomains(true).catch(() => null);
          ctx.onDataChange?.("app");
          return out;
        };
        if (h.startsWith("*.")) {
          const zone = h.slice(2);
          // The catch-all (every subdomain to one app) and "*" (the AI's single subdomains): both go
          const catchall = (await companyCatchalls(ctx.db, ctx.companyId)).some((c) => c.zone === zone);
          const wildcard = (await companyWildcards(ctx.db, ctx.companyId)).some((w) => w.zone === zone);
          if (!catchall && !wildcard) return { error: `"*" (or a catch-all) isn't set up on ${zone} for this company.` };
          if (catchall) {
            const r = await removeCatchall(ctx.env, ctx.companyId, zone);
            if (!r.ok) return { error: r.error };
          }
          if (wildcard) await removeWildcard(ctx.db, ctx.companyId, zone);
          return done({ removed: h, what: catchall && wildcard ? 'catch-all and "*"' : catchall ? "catch-all" : '"*"', ...(catchall ? { note: `Subdomains of ${zone} no longer go to an app; addresses given to an app keep working.` } : {}) });
        }
        const row = await ctx.db.prepare(`SELECT * FROM custom_domain WHERE hostname = ? AND company_id = ?`).bind(h, ctx.companyId).first<DomainRow>();
        if (row) {
          const r = await releaseDomain(ctx.env, row, false);
          if (!r.ok) return { error: "Couldn't remove the domain: " + r.error };
          const app = row.app_name || MAIN_APP;
          const main = await getAppDomain(ctx.db, ctx.companyId, app, row.env === "preview" ? "preview" : "production");
          const left = await ownDns(ctx.env, row);
          return done({
            removed: h,
            what: "address",
            app,
            env: row.env || "production",
            ...(main ? { mainAddress: main.hostname } : {}),
            ...(left?.state === "there" ? { note: `Its record stays in ${left.zone}'s DNS here: delete it too when nothing should answer there, or when the catch-all should (domainStatus records, setupDomain deleteRecord).` } : {})
          });
        }
        const alias = await ctx.db.prepare(`SELECT * FROM domain_alias WHERE hostname = ? AND company_id = ?`).bind(h, ctx.companyId).first<{ primary_hostname: string }>();
        if (alias) {
          const a = await getAlias(ctx.db, alias.primary_hostname);
          const r = a ? await releaseAlias(ctx.env, a, false) : { ok: true as const };
          if (!r.ok) return { error: "Couldn't remove the domain: " + r.error };
          return done({ removed: h, what: h.startsWith("www.") ? "www address" : "bare domain", stillUsed: alias.primary_hostname });
        }
        return { error: `${h} isn't one of this company's domains (domainStatus steps shows them).` };
      }
    }),

    setupMailDomain: tool({
      description:
        "Email on one of the company's own domains (Company plan, active company; a few domains per company, emailSetupStatus says how many), as the domain page does: once the records are in, the company sends from any address at the domain and receives mail to every address there (emailSetupStatus addresses decides where it goes). Answers with the records the founder adds at the provider (emailSetupStatus checks them). The first domain is the default: sendMail and apps send from <localPart>@<default domain> when they ask for no other address. For a domain already set up: localPart changes its default address, makeDefault makes it the default domain.",
      inputSchema: z.object({
        domain: z.string().describe("e.g. example.com"),
        localPart: z.string().optional().describe('The default part before the @ on this domain (default "hello")'),
        makeDefault: z.boolean().optional().describe("Make this the company's default sending domain")
      }),
      execute: async ({ domain, localPart, makeDefault }) => {
        if (!ctx.env) return noEnv;
        const p = await planOf(ctx, "mail_domain");
        if (!p.eligible) return p.refusal;
        const d = cleanDomain(domain)?.replace(/^\*\./, "").replace(/^www\./, "");
        const mine = d ? await getMailDomain(ctx.db, ctx.companyId, d) : null;
        if (mine && mine.status !== "failed") {
          if (localPart === undefined && !makeDefault) return { error: `Email on ${mine.domain} is already set up (emailSetupStatus shows it).` };
          if (localPart !== undefined) {
            const r = await setLocalPart(ctx.db, ctx.companyId, localPart, mine.domain);
            if (!r.ok) return { error: r.error };
          }
          if (makeDefault) {
            const r = await setDefaultMailDomain(ctx.db, ctx.companyId, mine.domain);
            if (!r.ok) return { error: r.error };
          }
          const now = (await getMailDomain(ctx.db, ctx.companyId, mine.domain))!;
          return { ...(localPart !== undefined ? { localPartChanged: true } : {}), ...(makeDefault ? { madeDefault: true } : {}), ...(await mailView(ctx, now)) };
        }
        const r = await createMailDomain(ctx.env, ctx.companyId, { domain, localPart });
        if (r.ok && makeDefault) await setDefaultMailDomain(ctx.db, ctx.companyId, r.row.domain);
        if (!r.ok) {
          // Another company's claim that never finished: proving the zone with Cloudflare takes it over
          if ("takeover" in r && r.takeover && d && cloudflareConnectAvailable(ctx.env) && (await usesCloudflare(d))) {
            const q = new URLSearchParams({ company: ctx.companyId, domain: d, local: localPart || "" });
            return { error: r.error, takeover: `${ctx.mcp?.origin || "https://openpolsia.com"}/api/domains/cloudflare/mail-claim?${q}`, note: "The founder opens the takeover link in the browser where they are signed in to OpenPolsia." };
          }
          return { error: r.error };
        }
        // A domain bought here: its zone is ours, the records are made now (domain-sales.ts)
        const bought = await mailRecordsForBought(ctx.env, ctx.companyId, r.row.domain);
        const fresh = (await getMailDomain(ctx.db, ctx.companyId, r.row.domain)) || r.row;
        if (bought) return { ...(await mailView(ctx, fresh)), recordsAdded: bought.done ? "all" : bought.error || `${bought.left} left` };
        return mailView(ctx, fresh);
      }
    }),

    mailDomainStatus: tool({
      description:
        "The company's own email domains (or one): for each the default address, whether it is the default domain, verified, receiving, and each record (ok or not) the founder adds at the provider; and the address the company sends from when it asks for none. Checks the records at the mail provider first (at most every 20 seconds per domain). Includes a Connect with Cloudflare link when that adds them.",
      inputSchema: z.object({ domain: z.string().optional().describe("One domain, e.g. example.com; leave out for all") }),
      execute: async ({ domain }) => {
        if (!ctx.env) return noEnv;
        const env = ctx.env;
        const want = domain ? cleanDomain(domain)?.replace(/^\*\./, "").replace(/^www\./, "") : null;
        const rows = want ? [await getMailDomain(ctx.db, ctx.companyId, want)].filter((r): r is MailDomainRow => !!r) : await listMailDomains(ctx.db, ctx.companyId);
        if (!rows.length) {
          return want
            ? { error: `${want} isn't one of this company's email domains (emailSetupStatus without a domain lists them).` }
            : { set: false, address: ctx.mailFrom || undefined, note: "No email domain yet: setupEmail domain sets one up (Company plan)." };
        }
        const { eligible } = await planOf(ctx);
        const out = [];
        for (let row of rows.slice(0, 10)) {
          // At most every 20 seconds (the mail provider's rate limit is for the whole account)
          if (!row.last_checked_at || Date.now() - Date.parse(row.last_checked_at) > 20_000) row = (await checkMailDomain(env, row)) || row;
          const cf = eligible && row.status === "pending" && !!row.resend_domain_id && cloudflareConnectAvailable(env);
          out.push({
            ...(await mailView(ctx, row)),
            ...(cf ? { connectWithCloudflare: `${ctx.mcp?.origin || "https://openpolsia.com"}/api/domains/cloudflare/mail-start?${new URLSearchParams({ company: ctx.companyId, domain: row.domain })}` } : {})
          });
        }
        const sendsFrom = await ownDomainAddressOf(ctx);
        // One domain: as before (its fields at the top)
        if (out.length === 1 && (want || rows.length === 1)) return { set: true, sendsFrom, ...out[0], ...(want ? {} : { most: mailDomainCap(env) }) };
        return { set: true, sendsFrom, domains: out, most: mailDomainCap(env) };
      }
    }),

    removeMailDomain: tool({
      description:
        "Stop email on one of the company's own domains, with its routing rules. Right away; when it was the default, the oldest other domain becomes the default (with none left, the company sends from its shared address again). setupEmail domain sets it up again (the records are checked again).",
      inputSchema: z.object({ domain: z.string().optional().describe("e.g. example.com; may be left out only when the company has one email domain") }),
      execute: async ({ domain }) => {
        if (!ctx.env) return noEnv;
        const rows = await listMailDomains(ctx.db, ctx.companyId);
        if (!rows.length) return { error: "There is no email domain to remove." };
        const want = domain ? cleanDomain(domain)?.replace(/^\*\./, "").replace(/^www\./, "") : null;
        const row = want ? rows.find((r) => r.domain === want) : rows.length === 1 ? rows[0] : null;
        if (!row) return { error: want ? `${want} isn't one of this company's email domains (${rows.map((r) => r.domain).join(", ")}).` : `Say which domain: ${rows.map((r) => r.domain).join(", ")}.` };
        const r = await removeMailDomain(ctx.env, ctx.companyId, false, { domain: row.domain });
        return r.ok ? { removed: row.domain, sendsFrom: await ownDomainAddressOf(ctx) } : { error: r.error };
      }
    }),

    listMailRoutes: tool({
      description:
        "Where inbound mail to each address on the company's own email domains goes, like Cloudflare Email Routing: the rules (an exact address: inbox, forward to an outside address, or drop) and each domain's catch-all for every other address (inbox by default). Also the outside addresses mail is forwarded to, and whether each confirmed. Mail arrives only on domains that are receiving (emailSetupStatus).",
      inputSchema: z.object({ domain: z.string().optional().describe("One domain; leave out for all") }),
      execute: async ({ domain }) => listMailRoutes(ctx.db, ctx.companyId, domain ? cleanDomain(domain)?.replace(/^www\./, "") : null)
    }),

    setMailRoute: tool({
      description:
        'Set where inbound mail to one address on an own email domain goes: inbox (the company inbox), forward (to one outside address: it first gets an email with a link its owner must click to confirm; until then the mail goes to the inbox) or drop (not kept, no bounce). address "*" sets the catch-all for every address without a rule. Up to 5 outside addresses per company; forwarded mail is plain text, sent only for mail that passed the sender checks, at most 100 a day (the rest goes to the inbox). Replies from the inbox go out from the address the mail was sent to.',
      inputSchema: z.object({
        domain: z.string().describe("One of the company's email domains, e.g. example.com"),
        address: z.string().describe('The address (sales@example.com or just sales), or "*" for every address without a rule'),
        action: z.enum(["inbox", "forward", "drop"]),
        forwardTo: z.string().optional().describe("With forward: the outside address")
      }),
      execute: async ({ domain, address, action, forwardTo }) => {
        if (!ctx.env) return noEnv;
        const p = await planOf(ctx);
        if (!p.eligible) return { error: p.refusal };
        const r = await setMailRoute(ctx.env, ctx.companyId, { domain, address, action, forwardTo });
        if (!r.ok) return { error: r.error };
        const { ok: _ok, ...rest } = r;
        return rest;
      }
    }),

    setReplyCopy: tool({
      description:
        "For an address on an own email domain that keeps its own mailbox (not receiving here, e.g. Google Workspace or Microsoft 365, such as each salesperson's lisa@example.com): replies to mail sent from it also go to that mailbox itself, besides the company inbox (two Reply-To addresses; the recipient sees both). The company inbox keeps the reply. Off by default.",
      inputSchema: z.object({
        address: z.string().describe("The sending address, e.g. lisa@example.com"),
        on: z.boolean().describe("true: replies also to this address; false: only the company inbox")
      }),
      execute: async ({ address, on }) => {
        const p = await planOf(ctx);
        if (!p.eligible) return p.refusal;
        const r = setReplyCopy(ctx.sql, ctx.companySlug, await verifiedMailDomains(ctx.db, ctx.companyId), address, on, await companyBrand(ctx.db, ctx.companyId));
        return "error" in r ? r : { ...r, all: replyCopyList(ctx.sql) };
      }
    }),

    removeMailRoute: tool({
      description: 'Remove the rule of one address on an own email domain: its mail follows the domain\'s catch-all again. address "*" sets the catch-all back to the inbox.',
      inputSchema: z.object({
        domain: z.string().describe("e.g. example.com"),
        address: z.string().describe('sales@example.com, sales, or "*"')
      }),
      execute: async ({ domain, address }) => {
        const r = await removeMailRoute(ctx.db, ctx.companyId, { domain, address });
        return r.ok ? { removed: r.removed } : { error: r.error };
      }
    }),

    ...mcpFileTools(ctx)
  };
}
