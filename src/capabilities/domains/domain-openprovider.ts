// What Openprovider's domains (openprovider.ts; .nl) need besides what every
// domain here has (domain-sales.ts):
//
// Moving one in from another registrar (startTransferIn, transferInTick):
// the owner gives the domain, the transfer code of their registrar and their
// agreement on the domains page (?transfer=<domain>). Only once its DNS is
// here (Use Firmkit DNS, domain-dns-move.ts): the old registrar may stop
// answering for the domain the moment it leaves. The holder's details and
// the nameservers come along from the registry, so nothing changes for the
// website, the email or the holder. Free; the paid period stays; from then
// on it renews from the wallet like any domain here (importRegistration).
// The code goes to Openprovider once: never stored, logged or shown again.
//
// A request is its own row (domain_transfer_in), never a domain_registration
// in a purchase state: those get registered (and billed) by the tick.
//
// Renewals (carryOutRenewals): what the founder paid is renewed at once by
// call, not left to auto-renew on the last day (see openprovider.ts, Money).
import { adminEmails, escapeHtml, type Env } from "../../platform/types";
import { alertOwner } from "../../platform/owner-alert";
import { recordAudit } from "../../platform/audit";
import { reserveDailyLimit } from "../../platform/caps";
import { importRegistration } from "./domain-admin";
import { cleanBuyName, emailFounder, isoOf, liveReg, transferringOut, usd, withMargin, type RegRow } from "./domain-sales";
import { OP_ENDINGS, OP_NO_BALANCE, OP_TOO_EARLY, atOpenprovider, opBalance, openproviderConfigured, opRenew, opTransferIn } from "./openprovider";
import { domainRenewalFee, getRegistrarDomain, getRegistration, registrarConfigured } from "./registrar";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const iso = (now = Date.now()) => new Date(now).toISOString();

/** SIDN's terms between the holder of a .nl domain, its registrar and SIDN */
export const NL_TERMS_URL = "https://www.sidn.nl/en/nl-domain-name/general-terms-and-conditions-for-nl-registrants";
export const TRANSFER_IN_AGREEMENT = `${NL_TERMS_URL} + transfer-in-2026-12-20`;
/** Requests a company may send a day (a wrong code is asked again) */
export const TRANSFERS_IN_PER_DAY = 10;
/** Asked without an answer: after this long, not found at Openprovider means it didn't start */
const NO_ANSWER_MS = 15 * 60_000;
/** Below this balance (in the account's currency) the owner hears of it */
const LOW_BALANCE = 25;

const configured = (env: Env): boolean => registrarConfigured(env) && openproviderConfigured(env);
/** Who may move a domain in: OPENPROVIDER_OPEN=1 everyone; before that only
 *  our own people (ADMIN_EMAILS). Open to founders only once the terms, the
 *  privacy page and the list of providers name Openprovider (30 days'
 *  notice): it receives the holder's details. */
export function transferInOpen(env: Env, userEmail: string): boolean {
  if (!configured(env)) return false;
  return env.OPENPROVIDER_OPEN === "1" || (!!userEmail && adminEmails(env).includes(userEmail.toLowerCase()));
}
/** ".nl", for the page */
export const transferInEndings = [...OP_ENDINGS].map((e) => `.${e}`).join(", ");

export interface TransferInRow {
  id: string;
  domain: string;
  company_id: string;
  user_id: string;
  state: "started" | "requested" | "done" | "failed";
  renewal_cents: number;
  agreed_at: string;
  agreed_version: string;
  agreed_ip: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export interface TransferInView {
  domain: string;
  /** Why it can't move in now, or null */
  problem: string | null;
  /** Its DNS isn't here yet: that first */
  needsDns?: boolean;
  renewalCents?: number;
}

/** Whether the domain can move in to this company now, and what a year costs then. */
export async function transferInView(env: Env, companyId: string, input: unknown): Promise<TransferInView> {
  const c = cleanBuyName(input);
  if ("error" in c) return { domain: String(input ?? "").slice(0, 100), problem: c.error };
  const domain = c.domain;
  if (!atOpenprovider(domain)) return { domain, problem: `Only ${transferInEndings} domains can move in here for now.` };
  const live = await liveReg(env.DB, domain);
  if (live) return { domain, problem: live.company_id === companyId ? `${domain} is registered here already.` : `${domain} can't be moved to this company.` };
  const open = await env.DB.prepare(`SELECT company_id FROM domain_transfer_in WHERE domain = ? AND state IN ('started', 'requested')`).bind(domain).first<{ company_id: string }>();
  if (open) return { domain, problem: open.company_id === companyId ? `${domain} is moving already: this page shows it when it's done.` : `${domain} can't be moved to this company.` };
  const dns = await env.DB.prepare(`SELECT 1 AS x FROM owned_zone WHERE zone = ? AND company_id = ? AND account = 'registrar'`).bind(domain, companyId).first();
  if (!dns) return { domain, needsDns: true, problem: `Move the DNS of ${domain} here first, so the website and email keep working when it leaves your registrar.` };
  if (!(await reserveDailyLimit(env.DB, `domain_transfer_check:${companyId}`, 50))) return { domain, problem: "Limit: checks for today are used up. Try again tomorrow (UTC)." };
  const g = await getRegistrarDomain(env, false, domain);
  const fee = g.ok ? domainRenewalFee(g.result) : null;
  if (!fee) return { domain, problem: "The renewal price isn't known right now. Try again in a few minutes." };
  return { domain, problem: null, renewalCents: withMargin(fee.cents) };
}

/** What Openprovider's refusal means for the founder (the code, the lock). */
function refusal(domain: string, code: number | undefined): { text: string; ours?: boolean } {
  switch (code) {
    case 317:
    case 318:
    case 358:
      return { text: `The transfer code for ${domain} isn't right. Copy it again from your registrar, or ask them for a new one.` };
    case 352:
      return { text: `The transfer code for ${domain} has ended. Ask your registrar for a new one.` };
    case 328:
    case 369:
      return { text: `${domain} is locked at your registrar. Turn off the transfer lock (or .nl Control) there, then try again.` };
    case 312:
    case 313:
    case 353:
      return { text: `${domain} isn't registered, so there is nothing to move.` };
    case 514:
      return { text: `${domain} is being moved somewhere already.` };
    case 542:
      return { text: `${domain} ends too soon to move. Renew it at your registrar first, then try again.` };
    default:
      return { text: `${domain} couldn't be moved right now. Nothing changed, and we are looking at it.`, ours: true };
  }
}

export type TransferInResult = { ok: true; state: "done" | "moving" } | { ok: false; error: string };

/** The form on the domains page. The caller checked that the user owns the company. */
export async function startTransferIn(
  env: Env,
  o: { companyId: string; userId: string; userEmail: string; form: Record<string, unknown>; ip?: string | null },
  now = Date.now()
): Promise<TransferInResult> {
  if (!transferInOpen(env, o.userEmail)) return { ok: false, error: "Moving a domain in isn't available yet." };
  const code = String(o.form.code ?? "").trim();
  if (!/^[\x21-\x7e]{4,128}$/.test(code)) return { ok: false, error: "Paste the transfer code from your registrar (also called auth code or verhuiscode)." };
  if (o.form.agree !== "1") return { ok: false, error: "Tick the box to agree." };
  const v = await transferInView(env, o.companyId, o.form.domain);
  if (v.problem) return { ok: false, error: v.problem };
  const { domain } = v;
  const cents = v.renewalCents!;
  // They agreed to the price the page showed: never to a higher one
  const shown = Number(o.form.price);
  if (!Number.isInteger(shown) || cents > shown) return { ok: false, error: `The renewal of ${domain} now costs ${usd(cents)} a year. Check it and send the form again.` };
  if (!(await reserveDailyLimit(env.DB, `domain_transfer_in:${o.companyId}`, TRANSFERS_IN_PER_DAY))) return { ok: false, error: `Limit: ${TRANSFERS_IN_PER_DAY} tries a day. Try again tomorrow (UTC).` };

  const id = `dt_${crypto.randomUUID()}`;
  const at = iso(now);
  try {
    await env.DB.prepare(
      `INSERT INTO domain_transfer_in (id, domain, company_id, user_id, state, renewal_cents, agreed_at, agreed_version, agreed_ip, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, 'started', ?5, ?6, ?7, ?8, ?6, ?6)`
    )
      .bind(id, domain, o.companyId, o.userId, cents, at, TRANSFER_IN_AGREEMENT, (o.ip || "").slice(0, 64) || null)
      .run();
  } catch (e) {
    if (/UNIQUE|constraint/i.test(String(e))) return { ok: false, error: `${domain} is moving already.` };
    throw e;
  }
  const r = await opTransferIn(env, domain, code);
  const audit = (ok: boolean, detail: string) => recordAudit(env.DB, { companyId: o.companyId, kind: "user", actorId: o.userId, label: o.userEmail, via: "page", action: "domain.transferIn", detail, ok });
  // No clear answer: it may have started. The tick looks for it at Openprovider
  if (!r.ok && (r.status === 0 || r.status === 408 || r.status >= 500)) {
    await audit(true, `${domain}: asked, no answer yet`);
    return { ok: true, state: "moving" };
  }
  if (!r.ok) {
    const why = r.status === 429 ? { text: "Too many requests right now. Try again in half an hour.", ours: false } : refusal(domain, r.error?.code);
    await fail(env, id, why.text);
    await audit(false, `${domain}: ${why.text}`);
    if (why.ours) await alertOwner(env, `domain_transfer_in:${domain}`, `Move in of ${domain} refused`, `<p>Openprovider: ${r.error?.code ?? r.status} ${escapeHtml(r.error?.message || "")}</p>`, HOUR);
    return { ok: false, error: why.text };
  }
  await audit(true, `${domain}: moving in`);
  const row = await env.DB.prepare(`UPDATE domain_transfer_in SET state = 'requested', updated_at = ? WHERE id = ? AND state = 'started' RETURNING *`).bind(iso(), id).first<TransferInRow>();
  return { ok: true, state: row && (await finish(env, row)) === "done" ? "done" : "moving" };
}

async function fail(env: Env, id: string, why: string): Promise<TransferInRow | null> {
  return env.DB.prepare(`UPDATE domain_transfer_in SET state = 'failed', error = ?, updated_at = ? WHERE id = ? AND state IN ('started', 'requested') RETURNING *`).bind(why.slice(0, 300), iso(), id).first<TransferInRow>();
}

/** A request looked up at Openprovider: active there, it becomes a domain of
 *  the company (once); still busy or unclear, nothing yet. */
async function finish(env: Env, row: TransferInRow, now = Date.now()): Promise<"done" | "busy" | "missing"> {
  const g = await getRegistration(env, false, row.domain);
  if (g.status === 404) return "missing";
  if (!g.ok || g.result?.status !== "active") return "busy";
  const live = await liveReg(env.DB, row.domain);
  // Made by a run that stopped before it marked the request done
  const mine = live?.company_id === row.company_id && !!live.imported_at;
  if (!mine) {
    const r = await importRegistration(env, { domain: row.domain, company: row.company_id, autoRenew: true }, now);
    if (!r.ok) {
      await env.DB.prepare(`UPDATE domain_transfer_in SET error = ?, updated_at = ? WHERE id = ?`).bind(r.error.slice(0, 300), iso(), row.id).run();
      await alertOwner(env, `domain_transfer_in_import:${row.id}`, `${row.domain} moved in, but isn't on its company yet`, `<p>It is in our Openprovider account (company ${escapeHtml(row.company_id)}), and the import says: ${escapeHtml(r.error)}. Tried again every 15 minutes.</p>`, DAY);
      return "busy";
    }
  }
  const done = await env.DB.prepare(`UPDATE domain_transfer_in SET state = 'done', error = NULL, updated_at = ? WHERE id = ? AND state IN ('started', 'requested') RETURNING *`).bind(iso(), row.id).first<TransferInRow>();
  if (!done) return "done";
  // What they agreed to; on the website already when an address of it is
  const reg = await env.DB.prepare(
    `UPDATE domain_registration SET agreed_at = ?1, agreed_version = ?2, agreed_ip = ?3,
       connected_at = COALESCE(connected_at, (SELECT ?4 FROM custom_domain d WHERE d.company_id = domain_registration.company_id AND d.hostname IN (domain_registration.domain, 'www.' || domain_registration.domain) LIMIT 1)), updated_at = ?4
     WHERE domain = ?5 AND company_id = ?6 AND state = 'registered' RETURNING *`
  )
    .bind(row.agreed_at, row.agreed_version, row.agreed_ip, iso(), row.domain, row.company_id)
    .first<RegRow>();
  if (reg)
    await emailFounder(
      env,
      reg,
      `${row.domain} has moved in`,
      [
        `${row.domain} is now registered through us, at Openprovider. Its holder, website, email and DNS stay as they were.`,
        `It is paid until ${reg.expires_at?.slice(0, 10)}. It then renews every year for ${usd(withMargin(reg.renewal_cost_cents, reg.margin_bps ?? undefined))}, from your usage wallet about 35 days before that date. You can turn that off on the domain page.`,
        `You can now cancel ${row.domain} at your old registrar, if they still show it.`
      ],
      `domain-moved-in-${row.id}`
    ).catch(() => false);
  return "done";
}

/** Every 15 minutes: requests not finished yet. */
export async function transferInTick(env: Env, now = Date.now()): Promise<void> {
  if (!configured(env)) return;
  const { results } = await env.DB.prepare(`SELECT * FROM domain_transfer_in WHERE state IN ('started', 'requested') AND updated_at < ? ORDER BY created_at LIMIT 20`)
    .bind(iso(now - 60_000))
    .all<TransferInRow>();
  for (const row of results || []) {
    const r = await finish(env, row, now);
    const age = now - Date.parse(row.created_at);
    if (r === "missing" && age > NO_ANSWER_MS) {
      const text = `The move of ${row.domain} didn't go through. Nothing changed: it is still at your old registrar. Check the transfer code there and try again.`;
      const f = await fail(env, row.id, text);
      if (f) await emailFounder(env, { domain: row.domain, company_id: row.company_id, user_id: row.user_id }, `${row.domain} didn't move`, [text], `domain-move-in-failed-${row.id}`).catch(() => false);
    } else if (r === "busy" && age > 2 * DAY) {
      await alertOwner(env, `domain_transfer_in_slow:${row.id}`, `Move in of ${row.domain} takes long`, `<p>Asked ${escapeHtml(row.created_at)}, still not active at Openprovider.${row.error ? ` ${escapeHtml(row.error)}` : ""}</p>`, DAY);
    }
  }
}

/** A company's requests that are open, or failed in the last week (the page). */
export async function companyTransfersIn(db: D1Database, companyId: string, now = Date.now()): Promise<TransferInRow[]> {
  const { results } = await db
    .prepare(
      `SELECT * FROM domain_transfer_in t WHERE company_id = ?1 AND (state IN ('started', 'requested') OR (state = 'failed' AND created_at > ?2))
         AND NOT EXISTS (SELECT 1 FROM domain_transfer_in n WHERE n.domain = t.domain AND n.company_id = t.company_id AND n.rowid > t.rowid) ORDER BY created_at DESC LIMIT 20`
    )
    .bind(companyId, iso(now - 7 * DAY))
    .all<TransferInRow>()
    .catch(() => ({ results: [] as TransferInRow[] }));
  return results || [];
}

// ---------- Renewals ----------

/**
 * Every 15 minutes: renewals paid for the domain's present end date that
 * Openprovider hasn't carried out. One try an hour per domain (claimed on
 * the row), and only while Openprovider still shows that end date, so a try
 * whose answer got lost never renews twice. Too early for the registry:
 * auto-renew (on) does it on the date.
 */
export async function carryOutRenewals(env: Env, now = Date.now()): Promise<number> {
  if (!openproviderConfigured(env)) return 0;
  const hourAgo = iso(now - HOUR);
  const endings = [...OP_ENDINGS].map((e) => `domain LIKE '%.${e}'`).join(" OR ");
  const { results } = await env.DB.prepare(
    `SELECT * FROM domain_registration WHERE state = 'registered' AND sandbox = 0 AND (${endings}) AND expires_at IS NOT NULL AND renewal_paid_for = expires_at AND (renew_sent_at IS NULL OR renew_sent_at < ?) ORDER BY expires_at LIMIT 20`
  )
    .bind(hourAgo)
    .all<RegRow>();
  let n = 0;
  for (const found of results || []) {
    if (!atOpenprovider(found.domain) || transferringOut(found, now)) continue;
    const row = await env.DB.prepare(
      `UPDATE domain_registration SET renew_sent_at = ?1 WHERE id = ?2 AND state = 'registered' AND expires_at = ?3 AND renewal_paid_for = expires_at AND (renew_sent_at IS NULL OR renew_sent_at < ?4) RETURNING *`
    )
      .bind(iso(now), found.id, found.expires_at, hourAgo)
      .first<RegRow>();
    if (!row) continue;
    const before = await endAt(env, row.domain);
    if (!before) continue;
    if (Date.parse(before) <= Date.parse(row.expires_at!) + DAY) {
      const r = await opRenew(env, row.domain);
      if (!r.ok) {
        if (r.error?.code === OP_TOO_EARLY) continue;
        const short = r.error?.code !== undefined && OP_NO_BALANCE.has(r.error.code);
        await alertOwner(
          env,
          `domain_op_renew:${row.id}:${row.expires_at}`,
          `Domain ${row.domain}: paid, not renewed at Openprovider${short ? " (balance too low)" : ""}`,
          `<p>The founder paid the renewal (ends ${escapeHtml(row.expires_at!.slice(0, 10))}). Openprovider: ${r.error?.code ?? r.status} ${escapeHtml(r.error?.message || "")}. ${short ? "Top up the balance. " : ""}Tried again every hour.</p>`,
          DAY
        );
        continue;
      }
    }
    const after = await endAt(env, row.domain);
    // Still the old date: the daily refresh reads the new one
    if (!after || Date.parse(after) <= Date.parse(row.expires_at!) + DAY) continue;
    await env.DB.prepare(`UPDATE domain_registration SET expires_at = ?1, checked_at = ?2, updated_at = ?2 WHERE id = ?3 AND expires_at = ?4`).bind(after, iso(now), row.id, row.expires_at).run();
    n++;
  }
  return n;
}

const endAt = async (env: Env, domain: string): Promise<string | null> => {
  const g = await getRegistration(env, false, domain);
  return g.ok ? isoOf(g.result?.expires_at) : null;
};

/** Daily: the prepaid balance is low (renewals then fail). */
export async function checkOpenproviderBalance(env: Env): Promise<void> {
  if (!openproviderConfigured(env)) return;
  const b = await opBalance(env);
  if (b !== null && b < LOW_BALANCE) await alertOwner(env, "openprovider_balance", "Openprovider balance is low", `<p>${b.toFixed(2)} left. Renewals of .nl domains fail without it: top it up in the Openprovider control panel.</p>`, 3 * DAY);
}
