// Inbound routing on a company's own email domains, like Cloudflare Email
// Routing (migration 0064). Mail reaches us for every address on a verified,
// receiving own domain (Resend's MX, inbound-mail.ts); what happens to it:
//
// - A rule for the exact address (mail_route; sales@ also matches
//   sales+anything@): "inbox" (the company inbox, as before), "forward" (to
//   one confirmed outside address), "app" (a live worker app's
//   email(message, env, ctx) handler, app-email.ts; migration 0182) or
//   "drop" (not kept).
// - No rule: the domain's catch-all (mail_domain.catch_all): inbox (the
//   default for every domain), forward, app or drop.
// Resend accepts every message at its MX, so nothing can be refused while
// the sender waits: "drop" is the only way to refuse, and it sends no
// bounce (a bounce to a forged sender is backscatter, which hurts the
// shared sending account). Jan asked for "reject" and "off" too: both are
// "drop" here, and so is an app's message.setReject.
//
// Forwarding (forwardInbound in inbound-mail.ts sends it): only to an
// address that confirmed it (mail_forward_dest): setMailRoute emails it a
// link (from noreply@, the brand's; it names only the verified domain,
// never text the founder wrote such as the company's name), and the
// destination's owner opens it and clicks Confirm (a GET only shows the
// button: link scanners don't confirm). Forwards are set only on verified
// domains. Until the confirmation, and whenever a forward can't go, the
// mail goes to the company inbox instead, so nothing is lost. Forwarded
// mail goes out from the address it was sent to (our DKIM), so it is
// guarded: only mail that passed SPF or DKIM and didn't fail DMARC, never
// automated mail or mail from the company's own addresses (auto-replies,
// bounces, lists, what it sent itself: no loops), never mail from its own
// domains, never while the shared account's breaker is tripped, plain text
// only (never the sender's HTML or attachments), Reply-To the original
// sender, Auto-Submitted: auto-forwarded, at most FORWARDS_PER_DAY per
// company. A hard bounce (Resend's "Suppressed" too), a suppression or a
// spam complaint of a forward sets its destination back to unconfirmed
// (forwardBounced, from the Resend webhook). Caps: MAIL_ROUTES_PER_DOMAIN rules per domain,
// FORWARD_DESTS_PER_COMPANY destinations, FORWARD_CONFIRMS_PER_DAY
// confirmation emails per company (one per address every 10 minutes) and
// a platform-wide daily cap (caps.ts mail_forward_confirm).

import { escapeHtml, type Env } from "../../platform/types";
import { b64url, sha256Hex } from "../../platform/encode";
import { reserveDailyCap, reserveDailyLimit } from "../../platform/caps";
import { companyBrand } from "../../platform/brand";
import { forwardWaits, rulesSeen } from "../../platform/customer-data";
import { recordAudit, type AuditActorKind, type SignIn } from "../../platform/audit";
import { MAIN_APP } from "../hosting/app-serve";
import { isSharedMailDomain, sendPlatformEmail, singleAddress } from "./mail";
import { getMailDomain, listMailDomains, pruneForwardDests, type MailDomainRow } from "./mail-domain";

export const ROUTE_ACTIONS = ["inbox", "forward", "app", "drop"] as const;
export type RouteAction = (typeof ROUTE_ACTIONS)[number];

/** Rules per domain */
export const MAIL_ROUTES_PER_DOMAIN = 50;
/** Outside addresses (confirmed or not) per company */
export const FORWARD_DESTS_PER_COMPANY = 5;
/** Confirmation emails per company and UTC day */
export const FORWARD_CONFIRMS_PER_DAY = 5;
/** One confirmation email per address this often */
export const FORWARD_CONFIRM_EVERY_MS = 10 * 60_000;
/** A confirmation link works this long */
export const FORWARD_CONFIRM_TTL_MS = 7 * 86400_000;
/** Forwarded emails per company and UTC day (the rest goes to the inbox) */
export const FORWARDS_PER_DAY = 100;
/** Emails to apps per company and UTC day (the rest goes to the inbox) */
export const APP_MAILS_PER_DAY = 1000;
export const FORWARD_CONFIRM_PATH = "/mail-forward/confirm";

export interface MailRouteRow {
  domain: string;
  local_part: string;
  company_id: string;
  action: RouteAction;
  forward_to: string | null;
  /** With app: its name */
  app: string | null;
  created_at: string;
}

export interface ForwardDestRow {
  company_id: string;
  address: string;
  status: "pending" | "verified";
  token_hash: string | null;
  created_at: string;
  sent_at: string | null;
  verified_at: string | null;
  /** The verified own domain its confirmation email named */
  domain: string | null;
}

type Fail = { ok: false; error: string; status: number };

/** The part before the @ of a rule: as checkLocalPart's characters (a-z,
 *  0-9, . _ -), but the reserved ones are fine here (postmaster@ may be
 *  forwarded); no +tag (sales@ matches sales+x@ by itself). */
export function cleanRouteLocal(input: string): { localPart: string } | { error: string } {
  const s = input.trim().toLowerCase();
  if (!s || s.length > 64 || !/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/.test(s) || s.includes("..")) {
    return { error: "Use letters, numbers, dots or hyphens before the @ (no +tag), or \"*\" for every other address." };
  }
  return { localPart: s };
}

/** "sales", "sales@example.com" or "*" on `domain`: the rule's part before
 *  the @ ("*": the catch-all), or why not. */
export function routeKey(address: unknown, domain: string): { localPart: string } | { error: string } {
  const a = typeof address === "string" ? address.trim().toLowerCase() : "";
  if (a === "*" || a === `*@${domain}`) return { localPart: "*" };
  const at = a.lastIndexOf("@");
  if (at >= 0 && a.slice(at + 1) !== domain) return { error: `${a} isn't an address on ${domain}.` };
  return cleanRouteLocal(at >= 0 ? a.slice(0, at) : a);
}

/** What happens to mail for `address` (on one of the company's own
 *  domains): its rule (the exact part before the @, else without its
 *  +tag), else the domain's catch-all. forward: the destination and
 *  whether it confirmed; app: the app's name. null: not one of the company's domains. */
export async function routeFor(
  db: D1Database,
  companyId: string,
  address: string
): Promise<{ action: RouteAction; forwardTo: string | null; confirmed: boolean; app: string | null; rule: string } | null> {
  const a = String(address || "").trim().toLowerCase();
  const at = a.lastIndexOf("@");
  if (at < 1) return null;
  const domain = a.slice(at + 1);
  const local = a.slice(0, at);
  const row = await getMailDomain(db, companyId, domain);
  if (!row) return null;
  const plain = local.includes("+") ? local.slice(0, local.indexOf("+")) : local;
  const { results } = await db
    .prepare(`SELECT local_part, action, forward_to, app FROM mail_route WHERE company_id = ? AND domain = ? AND local_part IN (?, ?)`)
    .bind(companyId, domain, local, plain)
    .all<{ local_part: string; action: string; forward_to: string | null; app: string | null }>();
  const rule = results.find((r) => r.local_part === local) || results.find((r) => r.local_part === plain);
  const action = (rule ? rule.action : row.catch_all) as RouteAction;
  const forwardTo = rule ? rule.forward_to : row.catch_all_forward;
  const known = (ROUTE_ACTIONS as readonly string[]).includes(action) ? action : "inbox";
  let confirmed = false;
  if (known === "forward" && forwardTo) {
    const d = await db.prepare(`SELECT status FROM mail_forward_dest WHERE company_id = ? AND address = ?`).bind(companyId, forwardTo).first<{ status: string }>();
    confirmed = d?.status === "verified";
  }
  return { action: known, forwardTo: known === "forward" ? forwardTo : null, confirmed, app: known === "app" ? (rule ? rule.app : row.catch_all_app) : null, rule: rule ? `${rule.local_part}@${domain}` : `*@${domain}` };
}

/** Whether an app's live version can take email (CompanyApps.mailTarget) */
export type AppCheck = (app: string) => { note?: string } | { error: string };

/** What an AI hears while the rules' forwards wait for the owner's yes (customer-data.ts forwardWaits) */
export const FORWARDS_PAUSED = "This company only uses providers with a data processing agreement: its rules forward nothing (that mail stays in the inbox) until its owner turns on \"Forward by rule\" on the company's page, under Addresses.";
const rulesWait = (db: D1Database, companyId: string) => forwardWaits(db, companyId).then((w) => w.rules, () => false);

/** The company page's switch "Forward by rule", for the owner of a company
 *  that holds customer data: the rules that forward (a catch-all as *@domain),
 *  and whether they run. null: no such rule, or the switch is off (they run). */
export async function forwardRules(db: D1Database, companyId: string): Promise<{ on: boolean; rules: { address: string; to: string; confirmed: boolean }[] } | null> {
  const w = await forwardWaits(db, companyId);
  if (!w.on) return null;
  const { results } = await db
    .prepare(
      `SELECT x.address, x.dest AS "to", COALESCE(d.status, '') = 'verified' AS confirmed FROM (
         SELECT local_part || '@' || domain AS address, forward_to AS dest FROM mail_route WHERE company_id = ?1 AND action = 'forward' AND forward_to IS NOT NULL
         UNION ALL SELECT '*@' || domain, catch_all_forward FROM mail_domain WHERE company_id = ?1 AND catch_all = 'forward' AND catch_all_forward IS NOT NULL
       ) x LEFT JOIN mail_forward_dest d ON d.company_id = ?1 AND d.address = x.dest ORDER BY x.address`
    )
    .bind(companyId)
    .all<{ address: string; to: string; confirmed: number }>();
  return results?.length ? { on: !w.rules, rules: results.map((r) => ({ ...r, confirmed: !!r.confirmed })) } : null;
}

/** Turn it on or off (the caller checked that it is the owner). On: a yes to
 *  the rules they saw (`seen`, rulesSeen); others by now: nothing changes, the
 *  new list (409). A rule changed later doesn't wait again: admins' to change,
 *  a new address confirms first, and each change is in the company's activity. */
export async function setForwardRules(db: D1Database, companyId: string, on: boolean, seen: unknown, who: { kind: AuditActorKind; userId: string | null; label?: string | null; via: string; signedIn: SignIn | null }): Promise<{ on: boolean } | { error: string; rules?: { address: string; to: string; confirmed: boolean }[] }> {
  const w = await forwardWaits(db, companyId);
  if (!w.on) return { error: "Only for a company that only uses providers with a data processing agreement; elsewhere the rules always run." };
  if (w.rules === on) {
    const rules = (await forwardRules(db, companyId))?.rules ?? [];
    if (on && seen !== rulesSeen(rules)) return { error: "The rules changed since you opened this page. Look at them again, then turn it on.", rules };
    try {
      await db.prepare(`UPDATE "company" SET forward_rules_wait_at = ? WHERE id = ?`).bind(on ? null : new Date().toISOString(), companyId).run();
    } catch (e) {
      if (/no such column/i.test(String(e))) return { error: "This setting isn't available yet. Try again later." };
      throw e;
    }
    await recordAudit(db, { companyId, kind: who.kind, actorId: who.userId, label: who.label ?? null, via: who.via, signedIn: who.signedIn, action: "company.forwardRules", detail: on ? `on: ${rules.map((r) => `${r.address} to ${r.to}`).join(", ")}` : "off" });
  }
  return { on };
}

/** The rules of the company's domains (or one), for listMailRoutes. */
export async function listMailRoutes(db: D1Database, companyId: string, domain?: string | null, appCheck?: AppCheck) {
  const rows = (await listMailDomains(db, companyId)).filter((r) => r.status !== "failed" && (!domain || r.domain === String(domain).toLowerCase()));
  const { results: routes } = await db
    .prepare(`SELECT * FROM mail_route WHERE company_id = ? ORDER BY domain, local_part LIMIT 1000`)
    .bind(companyId)
    .all<MailRouteRow>();
  const dests = await forwardDests(db, companyId);
  const destStatus = (a: string | null) => (a ? (dests.find((d) => d.address === a)?.status === "verified" ? "confirmed" : "waiting for its confirmation (mail goes to the inbox until then)") : undefined);
  // An app that can't take its mail now: the inbox gets it
  const toApp = (app: string | null) => {
    const c = app && appCheck ? appCheck(app) : {};
    const why = "error" in c ? `${c.error} Its mail goes to the inbox until then.` : c.note;
    return { app, ...(why ? { note: why } : {}) };
  };
  return {
    domains: rows.map((r) => ({
      domain: r.domain,
      receiving: r.status === "verified" && r.receiving === 1,
      catchAll: { action: r.catch_all, ...(r.catch_all_forward ? { forwardTo: r.catch_all_forward, forward: destStatus(r.catch_all_forward) } : {}), ...(r.catch_all === "app" ? toApp(r.catch_all_app) : {}) },
      rules: routes
        .filter((x) => x.domain === r.domain)
        .map((x) => ({ address: `${x.local_part}@${x.domain}`, action: x.action, ...(x.forward_to ? { forwardTo: x.forward_to, forward: destStatus(x.forward_to) } : {}), ...(x.action === "app" ? toApp(x.app) : {}) }))
    })),
    forwardAddresses: dests.map((d) => ({ address: d.address, confirmed: d.status === "verified" })),
    ...((await rulesWait(db, companyId)) ? { forwardingPaused: FORWARDS_PAUSED } : {})
  };
}

export async function forwardDests(db: D1Database, companyId: string): Promise<ForwardDestRow[]> {
  const { results } = await db.prepare(`SELECT * FROM mail_forward_dest WHERE company_id = ? ORDER BY created_at`).bind(companyId).all<ForwardDestRow>();
  return results || [];
}

export type RouteEnv = Pick<Env, "DB" | "RESEND_API_KEY"> & { BETTER_AUTH_URL?: string };

/** Set the rule of one address on one of the company's domains ("*": the
 *  catch-all). forward: to an outside address, which gets a confirmation
 *  email when it hasn't confirmed yet (until then mail goes to the inbox).
 *  app: to a live worker app (default the website, "site"). */
export async function setMailRoute(
  env: RouteEnv,
  companyId: string,
  input: { domain: unknown; address: unknown; action: unknown; forwardTo?: unknown; app?: unknown },
  appCheck?: AppCheck
): Promise<({ ok: true; rule: string; action: RouteAction; forwardTo?: string; confirmation?: string; app?: string; note?: string }) | Fail> {
  const domain = typeof input.domain === "string" ? input.domain.trim().toLowerCase().replace(/^www\./, "") : "";
  const row = domain ? await getMailDomain(env.DB, companyId, domain) : null;
  if (!row || row.status === "failed") return { ok: false, error: `${domain || "That"} isn't one of this company's email domains (emailSetupStatus lists them).`, status: 404 };
  const key = routeKey(input.address, row.domain);
  if ("error" in key) return { ok: false, error: key.error, status: 400 };
  const action = String(input.action || "").toLowerCase();
  if (!(ROUTE_ACTIONS as readonly string[]).includes(action)) return { ok: false, error: "action is inbox, forward, app or drop.", status: 400 };
  let forwardTo: string | null = null;
  if (action === "forward") {
    // Only once the domain is proven (verified): a confirmation email names it
    if (row.status !== "verified") return { ok: false, error: `${row.domain} isn't verified yet: forwards can be set once it is (emailSetupStatus).`, status: 409 };
    forwardTo = singleAddress(typeof input.forwardTo === "string" ? input.forwardTo : "");
    if (!forwardTo || forwardTo.length > 254 || !/^[\x21-\x7e]+$/.test(forwardTo)) return { ok: false, error: "forward needs forwardTo: one outside email address.", status: 400 };
    const fd = forwardTo.slice(forwardTo.lastIndexOf("@") + 1);
    if (isSharedMailDomain(fd)) return { ok: false, error: "Forward to an outside address, not to one on a shared domain.", status: 400 };
    // Never back to one of the company's own domains (a loop)
    if ((await listMailDomains(env.DB, companyId)).some((r) => r.domain === fd)) return { ok: false, error: `${fd} is one of this company's own email domains: give it its own rule instead of a forward.`, status: 400 };
  }
  let app: string | null = null;
  let note: string | undefined;
  if (action === "app") {
    app = (typeof input.app === "string" && input.app.trim().toLowerCase()) || MAIN_APP;
    const c = appCheck ? appCheck(app) : { error: "Apps aren't available here." };
    if ("error" in c) return { ok: false, error: c.error, status: 409 };
    note = c.note;
  }
  const rule = key.localPart === "*" ? `*@${row.domain}` : `${key.localPart}@${row.domain}`;

  if (key.localPart !== "*") {
    // Rules an earlier owner of the domain left (removing a domain deletes
    // them; this is the safety net): never kept, never updated
    await env.DB.prepare(`DELETE FROM mail_route WHERE domain = ? AND company_id != ?`).bind(row.domain, companyId).run();
    // The rules cap before anything is sent (a confirmation email)
    const exists = await env.DB.prepare(`SELECT 1 AS ok FROM mail_route WHERE domain = ? AND local_part = ?`).bind(row.domain, key.localPart).first();
    if (!exists) {
      const n = await env.DB.prepare(`SELECT COUNT(*) AS n FROM mail_route WHERE domain = ?`).bind(row.domain).first<{ n: number }>();
      if ((n?.n ?? 0) >= MAIL_ROUTES_PER_DOMAIN) return { ok: false, error: `${row.domain} has ${MAIL_ROUTES_PER_DOMAIN} rules, the most it can. Remove one first, or use the catch-all ("*").`, status: 409 };
    }
  }

  // The destination (its caps and confirmation), then the rule
  let confirmation: string | undefined;
  if (forwardTo) {
    const dest = await env.DB.prepare(`SELECT * FROM mail_forward_dest WHERE company_id = ? AND address = ?`).bind(companyId, forwardTo).first<ForwardDestRow>();
    if (!dest) {
      const n = await env.DB.prepare(`SELECT COUNT(*) AS n FROM mail_forward_dest WHERE company_id = ?`).bind(companyId).first<{ n: number }>();
      if ((n?.n ?? 0) >= FORWARD_DESTS_PER_COMPANY) {
        return { ok: false, error: `This company forwards to ${FORWARD_DESTS_PER_COMPANY} outside addresses already, the most it can. Remove a forward first.`, status: 409 };
      }
      await env.DB.prepare(`INSERT INTO mail_forward_dest (company_id, address, status, created_at) VALUES (?, ?, 'pending', ?) ON CONFLICT DO NOTHING`)
        .bind(companyId, forwardTo, new Date().toISOString())
        .run();
    }
    if (dest?.status !== "verified") confirmation = await sendForwardConfirm(env, companyId, forwardTo, row.domain);
  }
  if (key.localPart === "*") {
    await env.DB.prepare(`UPDATE mail_domain SET catch_all = ?, catch_all_forward = ?, catch_all_app = ? WHERE company_id = ? AND domain = ?`).bind(action, forwardTo, app, companyId, row.domain).run();
  } else {
    await env.DB.prepare(
      `INSERT INTO mail_route (domain, local_part, company_id, action, forward_to, app, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(domain, local_part) DO UPDATE SET action = excluded.action, forward_to = excluded.forward_to, app = excluded.app WHERE mail_route.company_id = excluded.company_id`
    )
      .bind(row.domain, key.localPart, companyId, action, forwardTo, app, new Date().toISOString())
      .run();
  }
  await pruneForwardDests(env.DB, companyId).catch(() => null);
  if (forwardTo && (await rulesWait(env.DB, companyId))) note = FORWARDS_PAUSED;
  return { ok: true, rule, action: action as RouteAction, ...(forwardTo ? { forwardTo } : {}), ...(confirmation ? { confirmation } : {}), ...(app ? { app } : {}), ...(note ? { note } : {}) };
}

/** Remove the rule of one address (its mail follows the catch-all again);
 *  "*" sets the catch-all back to the inbox. */
export async function removeMailRoute(db: D1Database, companyId: string, input: { domain: unknown; address: unknown }): Promise<{ ok: true; removed: string } | Fail> {
  const domain = typeof input.domain === "string" ? input.domain.trim().toLowerCase().replace(/^www\./, "") : "";
  const row = domain ? await getMailDomain(db, companyId, domain) : null;
  if (!row) return { ok: false, error: `${domain || "That"} isn't one of this company's email domains.`, status: 404 };
  const key = routeKey(input.address, row.domain);
  if ("error" in key) return { ok: false, error: key.error, status: 400 };
  if (key.localPart === "*") {
    await db.prepare(`UPDATE mail_domain SET catch_all = 'inbox', catch_all_forward = NULL, catch_all_app = NULL WHERE company_id = ? AND domain = ?`).bind(companyId, row.domain).run();
  } else {
    const r = await db.prepare(`DELETE FROM mail_route WHERE company_id = ? AND domain = ? AND local_part = ?`).bind(companyId, row.domain, key.localPart).run();
    if (!r.meta.changes) return { ok: false, error: `${key.localPart}@${row.domain} has no rule (its mail follows the catch-all).`, status: 404 };
  }
  await pruneForwardDests(db, companyId).catch(() => null);
  return { ok: true, removed: key.localPart === "*" ? `*@${row.domain}` : `${key.localPart}@${row.domain}` };
}

// --- Confirming a destination ---

/** Email the destination a confirmation link (caps permitting); what the
 *  agent tells the founder. Also for a domain's move (mail-move.ts): the
 *  company it went to asks for its own confirmation. */
export async function sendForwardConfirm(env: RouteEnv, companyId: string, address: string, domain: string): Promise<string> {
  const waiting = `Mail for it goes to the company inbox until ${address} confirms.`;
  const dest = await env.DB.prepare(`SELECT sent_at FROM mail_forward_dest WHERE company_id = ? AND address = ?`).bind(companyId, address).first<{ sent_at: string | null }>();
  if (dest?.sent_at && Date.now() - Date.parse(dest.sent_at) < FORWARD_CONFIRM_EVERY_MS) {
    return `A confirmation email went to ${address} at ${dest.sent_at}: its owner clicks Confirm in it. ${waiting}`;
  }
  if (!(await reserveDailyLimit(env.DB, `mail_forward_confirm:${companyId}`, FORWARD_CONFIRMS_PER_DAY)) || !(await reserveDailyCap(env.DB, "mail_forward_confirm"))) {
    return `No confirmation email could go out today (the daily limit): set the rule again tomorrow to send one. ${waiting}`;
  }
  const token = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const hash = await sha256Hex(token);
  const now = new Date().toISOString();
  // The domain it names: verified (setMailRoute checks), never text a founder wrote
  await env.DB.prepare(`UPDATE mail_forward_dest SET token_hash = ?, sent_at = ?, domain = ? WHERE company_id = ? AND address = ? AND status = 'pending'`)
    .bind(hash, now, domain, companyId, address)
    .run();
  const base = (env.BETTER_AUTH_URL || "https://openpolsia.com").replace(/\/$/, "");
  const link = `${base}${FORWARD_CONFIRM_PATH}?t=${token}`;
  const sent = await sendPlatformEmail(
    env.RESEND_API_KEY,
    {
      brand: await companyBrand(env.DB, companyId),
      to: address,
      subject: `Confirm forwarding of email for ${domain}`,
      text: [
        "Hi,",
        "",
        `The owner of ${domain} wants email sent to addresses at ${domain} forwarded to you (${address}).`,
        "",
        `To accept, open this link and click Confirm (it works for 7 days): ${link}`,
        "",
        "If you don't know why you got this, ignore it: nothing is forwarded to you without your click.",
        "",
        "OpenPolsia"
      ].join("\n"),
      look: { links: [{ url: link, button: "Review and confirm", full: true }] }
    },
    `mail-forward-confirm-${companyId}-${hash.slice(0, 16)}`
  );
  return sent ? `A confirmation email went to ${address}: its owner clicks Confirm in it. ${waiting}` : `The confirmation email to ${address} couldn't be sent: set the rule again in a while. ${waiting}`;
}

function confirmPage(status: number, title: string, body: string): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#111}button{font:inherit;padding:.5rem 1rem;cursor:pointer}</style></head>
<body><h1 style="font-size:1.3rem">${escapeHtml(title)}</h1>${body}</body></html>`;
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-frame-options": "DENY",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'"
    }
  });
}

/** GET (a page with a Confirm button) and POST (the button) on
 *  FORWARD_CONFIRM_PATH?t=<token>: no session, the token is the proof that
 *  the destination got our email. The confirmed row keeps its token's hash,
 *  so a link opened again says "Already confirmed"; a spam complaint
 *  (mail-forward.ts) clears it, so an old link never confirms again. */
export async function handleForwardConfirm(request: Request, env: Pick<Env, "DB">): Promise<Response> {
  const url = new URL(request.url);
  const token = url.searchParams.get("t") || "";
  const invalid = () => confirmPage(400, "Link not valid", "<p>This link was used already, or it is too old. If your email isn't forwarded yet, ask the sender to set up the forward again for a new link.</p>");
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) return invalid();
  const hash = await sha256Hex(token);
  const find = () => env.DB.prepare(`SELECT * FROM mail_forward_dest WHERE token_hash = ?`).bind(hash).first<ForwardDestRow>();
  // Names no address or domain: a used link has no end date, and the domain may have left since
  const already = () => confirmPage(200, "Already confirmed", "<p>You confirmed this forward before, so there is nothing left to do. You can close this page.</p>");
  const dest = await find();
  if (dest?.status === "verified") return already();
  if (!dest || dest.status !== "pending" || !dest.sent_at || Date.now() - Date.parse(dest.sent_at) > FORWARD_CONFIRM_TTL_MS) return invalid();
  // Only the verified domain is named (never the company's name: founder text)
  const where = dest.domain ? `addresses at ${escapeHtml(dest.domain)}` : "a domain";
  if (request.method === "POST") {
    const done = await env.DB.prepare(
      `UPDATE mail_forward_dest SET status = 'verified', verified_at = ? WHERE company_id = ? AND address = ? AND token_hash = ? AND status = 'pending' RETURNING address`
    )
      .bind(new Date().toISOString(), dest.company_id, dest.address, hash)
      .first();
    if (!done) {
      // Two clicks at once: the other one confirmed it
      const now = await find();
      return now?.status === "verified" ? already() : invalid();
    }
    return confirmPage(200, "Confirmed", `<p>Email to ${where} may now be forwarded to ${escapeHtml(dest.address)}.</p>`);
  }
  return confirmPage(
    200,
    "Confirm forwarding",
    `<p>Forward email sent to ${where} to ${escapeHtml(dest.address)}?</p><form method="post"><button type="submit">Confirm</button></form>`
  );
}

/** The routing of a row as the domain page and mailDomainStatus show it. */
export function catchAllText(row: Pick<MailDomainRow, "catch_all" | "catch_all_forward" | "catch_all_app">): string {
  if (row.catch_all === "app") return `app ${row.catch_all_app}`;
  return row.catch_all === "forward" && row.catch_all_forward ? `forward to ${row.catch_all_forward}` : row.catch_all || "inbox";
}
