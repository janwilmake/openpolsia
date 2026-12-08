// The founder manages the domains bought or imported here (domain-sales.ts,
// domain-admin.ts) without any other tool: the domains MCP tool
// (mcp-domains.ts) and the domains page (domain-sales-routes.ts) call these.
// - listOwnerDomains: every live domain of the companies the founder owns,
//   with expiry, auto-renew, the renewal price and the addresses on apps.
// - setDomainAutoRenew: off any time ("cancel": the domain ends on its
//   date; Cloudflare's API can't delete a registration), except when this
//   year's renewal is paid already. On needs a card saved for the renewals
//   (the page's "Add a card for renewals"; never a card saved for something
//   else) and time for the charge (RENEW_DAYS before the end; later, the
//   renewal is paid by hand on the page, which turns it on).
// - moveDomain: to another company of the same owner (the card and the
//   registrant stay: they are the owner's). Only once no app address or
//   email of the old company runs on it.
// Owner only: the caller must own the company the domain is in (and the
// target company).
import type { Env } from "../../platform/types";
import { pricingV3BillingOn, pricingV3On } from "../../platform/pricing";
import { MAIN_APP } from "./domain-setup";
import { DOMAIN_SALES, connectBought, getReg, nextRenewalPriceCents, regView, type RegRow } from "./domain-sales";
import { setAutoRenew } from "./registrar";

const DAY = 86_400_000;
const nowIso = (now = Date.now()) => new Date(now).toISOString();
const day = (iso: string | null | undefined) => (iso ? iso.slice(0, 10) : null);

export function domainsPageUrl(origin: string, companyId: string): string {
  return `${origin.replace(/\/$/, "")}/dashboard/${encodeURIComponent(companyId)}/domains`;
}

/** A domain's live row in a company the user owns, with that company. */
export async function ownedReg(db: D1Database, userId: string, domain: string): Promise<{ row: RegRow; company: { id: string; slug: string; name: string } } | null> {
  const d = String(domain || "").trim().toLowerCase().replace(/^https?:\/\//, "").split(/[/?#]/)[0].replace(/^www\./, "").replace(/\.$/, "");
  if (!d) return null;
  const r = await db
    .prepare(
      `SELECT r.*, c.slug AS co_slug, c.name AS co_name FROM domain_registration r JOIN "company" c ON c.id = r.company_id
       WHERE r.domain = ? AND c.user_id = ? AND r.state IN ('paid', 'registering', 'registered') LIMIT 1`
    )
    .bind(d, userId)
    .first<RegRow & { co_slug: string; co_name: string }>();
  if (!r) return null;
  const { co_slug, co_name, ...row } = r;
  return { row: row as RegRow, company: { id: row.company_id, slug: co_slug, name: co_name } };
}

/** The app addresses of a company under a domain (custom hostnames and bare domains). */
async function appsOn(db: D1Database, companyId: string, domain: string): Promise<{ hostname: string; app: string; env: string }[]> {
  const { results } = await db
    .prepare(`SELECT hostname, app_name, env FROM custom_domain WHERE company_id = ?1 AND (hostname = ?2 OR hostname LIKE ?3) ORDER BY hostname`)
    .bind(companyId, domain, "%." + domain)
    .all<{ hostname: string; app_name: string | null; env: string | null }>()
    .catch(() => ({ results: [] as { hostname: string; app_name: string | null; env: string | null }[] }));
  return (results || []).map((r) => ({ hostname: r.hostname, app: r.app_name || MAIN_APP, env: r.env || "production" }));
}

/** Every live domain of the companies the user owns (bought or imported here). */
export async function listOwnerDomains(env: Env, userId: string, origin: string) {
  const { results } = await env.DB.prepare(
    `SELECT r.*, c.slug AS co_slug, c.name AS co_name FROM domain_registration r JOIN "company" c ON c.id = r.company_id
     WHERE c.user_id = ? AND r.state IN ('paid', 'registering', 'registered') ORDER BY COALESCE(r.expires_at, '9999'), r.domain LIMIT 500`
  )
    .bind(userId)
    .all<RegRow & { co_slug: string; co_name: string }>();
  const out = [];
  for (const r of results || []) {
    const v = regView(r, Date.now(), pricingV3On(env), pricingV3BillingOn(env));
    const apps = await appsOn(env.DB, r.company_id, r.domain);
    out.push({
      domain: r.domain,
      company: r.co_slug,
      state: r.state,
      ...(v.sandbox ? { sandbox: true } : {}),
      expiresAt: v.expiresAt,
      autoRenew: v.autoRenew,
      renewalPerYearUsd: nextRenewalPriceCents(r) / 100,
      renewal: v.renewal,
      ...(v.needsCard ? { needsCard: true } : {}),
      ...(r.imported_at ? { imported: day(r.imported_at) } : {}),
      apps: apps.length ? apps.map((a) => `${a.hostname} -> ${a.app}${a.env === "preview" ? " (preview)" : ""}`) : [],
      ...(v.transferOut ? { transferOut: v.transferOut } : {}),
      page: domainsPageUrl(origin, r.company_id)
    });
  }
  return out;
}

export type ManageResult = { ok: true; [k: string]: unknown } | { ok: false; error: string; [k: string]: unknown };

/** Auto-renew on or off at Cloudflare, and on the row. */
export async function setDomainAutoRenew(env: Env, row: RegRow, on: boolean, origin: string, now = Date.now()): Promise<ManageResult> {
  if (row.state !== "registered") return { ok: false, error: `${row.domain} isn't registered yet (${row.state}).` };
  const page = domainsPageUrl(origin, row.company_id);
  const exp = row.expires_at;
  const paid = !!exp && row.renewal_paid_for === exp;
  if (!on) {
    if (paid) return { ok: false, error: `This year's renewal of ${row.domain} is paid already: it renews at Cloudflare. Turn auto-renew off after it renewed (the end date moves on), or reply to one of our emails to cancel it with a refund.` };
  } else {
    if (row.transfer_state === "requested") return { ok: false, error: "A transfer to another registrar was requested: the new registrar renews it." };
    if (exp && Date.parse(exp) <= now) return { ok: false, error: `${row.domain} ended on ${day(exp)}: reply to one of our emails to get it back.` };
    if (!row.sandbox) {
      if (exp && row.renewal_failed_for === exp && !paid) return { ok: false, error: `This year's renewal charge failed: pay it on the domains page (it turns auto-renew on again).`, payUrl: `${page}?renew=${encodeURIComponent(row.domain)}` };
      // The card on the row must be the owner's (an old payer's card never
      // starts charging again for someone else's company)
      const owner = await env.DB.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(row.company_id).first<{ user_id: string }>();
      // Pricing v3: no card per domain (the owner's wallet pays the renewal)
      if (!pricingV3On(env) && (!row.payment_method_id || row.card_gone_at || owner?.user_id !== row.user_id)) {
        return {
          ok: false,
          error: `No card is saved for the renewals of ${row.domain}. The founder adds one on the domains page ("Add a card for renewals": nothing is charged then), then auto-renew can go on.`,
          needsCard: true,
          page
        };
      }
      // Too late for the automatic charge: by hand on the page (that turns it on)
      if (exp && !paid && Date.parse(exp) - now <= DOMAIN_SALES.autoRenewOffDays * DAY) {
        return { ok: false, error: `${row.domain} ends ${day(exp)}: too close for the automatic charge. Pay the renewal on the domains page; that turns auto-renew on.`, payUrl: `${page}?renew=${encodeURIComponent(row.domain)}` };
      }
    }
  }
  // The owner's choice is kept (auto_renew_off_at): the daily refresh sends
  // an off again if it didn't stick at Cloudflare, and the renewal cron
  // never charges it
  const offAt = on ? null : row.auto_renew_off_at || nowIso(now);
  if ((row.auto_renew === 1) === on && (row.auto_renew_off_at || null) === offAt) return { ok: true, domain: row.domain, autoRenew: on, unchanged: true };
  const r = await setAutoRenew(env, row.sandbox === 1, row.domain, on);
  if (!r.ok && on) return { ok: false, error: `Cloudflare didn't change it (${r.error?.message || r.status}). Try again in a minute.` };
  await env.DB.prepare(`UPDATE domain_registration SET auto_renew = ?, auto_renew_off_at = ?, updated_at = ? WHERE id = ?`).bind(on ? 1 : 0, offAt, nowIso(now), row.id).run();
  const fresh = (await getReg(env.DB, row.id)) || row;
  const v = regView(fresh, now, pricingV3On(env), pricingV3BillingOn(env));
  return {
    ok: true,
    domain: row.domain,
    autoRenew: on,
    expiresAt: v.expiresAt,
    renewal: v.renewal,
    note: on
      ? `It renews every year: ${v.renewal}.`
      : `Auto-renew is off: ${row.domain} ends on ${v.expiresAt} and isn't renewed (website and email on it stop then; after the registry's grace period anyone can register it). Turning it on again is possible until ${exp ? day(new Date(Date.parse(exp) - DOMAIN_SALES.autoRenewOffDays * DAY).toISOString()) : "near its end"} with a card saved, later by paying the renewal on the page.`
  };
}

/** What of the company still runs on the domain: app addresses, the bare
 *  domain, "*", email. */
async function usesIn(db: D1Database, companyId: string, domain: string): Promise<string[]> {
  const like = "%." + domain;
  const list = async (sql: string, f: (r: any) => string) => ((await db.prepare(sql).bind(companyId, domain, like).all<any>().catch(() => null))?.results || []).map(f);
  return [
    ...(await list(`SELECT hostname, app_name FROM custom_domain WHERE company_id = ?1 AND (hostname = ?2 OR hostname LIKE ?3)`, (r) => `${r.hostname} (app ${r.app_name || MAIN_APP}: removeDomain)`)),
    ...(await list(`SELECT hostname FROM domain_alias WHERE company_id = ?1 AND (hostname = ?2 OR hostname LIKE ?3)`, (r) => `${r.hostname} (bare domain: removeDomain)`)),
    ...(await list(`SELECT zone FROM domain_wildcard WHERE company_id = ?1 AND (zone = ?2 OR zone LIKE ?3)`, (r) => `*.${r.zone} (removeDomain)`)),
    ...(await list(`SELECT domain FROM mail_domain WHERE company_id = ?1 AND (domain = ?2 OR domain LIKE ?3) AND status != 'failed'`, (r) => `email on ${r.domain} (removeMailDomain)`))
  ];
}

/** The domain to another company of the same owner; with app, put on that
 *  app there (as after a purchase: www and the bare domain). */
export async function moveDomain(env: Env, o: { userId: string; row: RegRow; to: { id: string; slug: string; owner_id: string }; app?: string | null }, now = Date.now()): Promise<ManageResult> {
  const { row, to } = o;
  if (row.state !== "registered") return { ok: false, error: `${row.domain} isn't registered yet (${row.state}).` };
  if (to.owner_id !== o.userId) return { ok: false, error: "Only to a company the founder owns. Handing a company (with its domains) to someone else: members invite with role owner." };
  if (to.id === row.company_id) return { ok: false, error: `${row.domain} is in that company already.` };
  // The card and the registrant are the domain's payer's: the same person only
  if (row.user_id !== o.userId) return { ok: false, error: "This domain's renewals are paid by someone else: it can't move between companies here." };
  const app = o.app ? String(o.app).trim().toLowerCase() : null;
  if (app !== null && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(app)) return { ok: false, error: "Unknown app name." };
  const uses = await usesIn(env.DB, row.company_id, row.domain);
  if (uses.length) return { ok: false, error: `${row.domain} is still in use by its company: ${uses.join("; ")}. Remove those there first (switchCompany to it), then move it.`, inUse: uses };
  const moved = await env.DB.prepare(
    `UPDATE domain_registration SET company_id = ?1, app_name = ?2, connected_at = NULL, connect_error = NULL, updated_at = ?3 WHERE id = ?4 AND company_id = ?5 AND state = 'registered' RETURNING *`
  )
    .bind(to.id, app || MAIN_APP, nowIso(now), row.id, row.company_id)
    .first<RegRow>();
  if (!moved) return { ok: false, error: "It changed meanwhile: try again." };
  let connected: { ok: true } | { ok: false; error: string } | null = null;
  if (app && !moved.sandbox) connected = await connectBought(env, moved);
  return {
    ok: true,
    domain: row.domain,
    from: row.company_id,
    to: to.slug,
    ...(connected ? (connected.ok ? { app: `being put on ${app}: live within minutes (checkDomain)` } : { appNotConnected: connected.error }) : { app: "none: setupDomain in that company connects it (or move again with app)" })
  };
}
