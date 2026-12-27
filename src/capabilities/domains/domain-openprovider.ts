// What Openprovider's domains (openprovider.ts; .nl) need besides what every
// domain here has (domain-sales.ts):
//
// Moving one in from another registrar (startTransferIn, transferInTick):
// the owner gives the domain, the transfer code of their registrar and their
// agreement on the domains page (?transfer=<domain>). Only once its DNS is
// here (Use Firmkit DNS, domain-dns-move.ts): the old registrar may stop
// answering for the domain the moment it leaves. The holder's details and
// the nameservers come along from the registry, so nothing changes for the
// website, the email or the holder. Free; the registry's end date stays; from then
// on it renews from the wallet like any domain here (importRegistration).
// The code goes to Openprovider once: never stored, logged or shown again.
//
// A request is its own row (domain_transfer_in), never a domain_registration
// in a purchase state: those get registered (and billed) by the tick. While
// it is open, the company can't be handed over or deleted, nor the account.
// Before we ask, the domain must not be in our account: so one that shows up
// there after a lost answer came by this request, not by anyone's wrong code.
//
// Renewals (carryOutRenewals): what the founder paid is renewed at once by
// call, not left to auto-renew on the last day (see openprovider.ts, Money).
import { escapeHtml, type Env } from "../../platform/types";
import { alertOwner } from "../../platform/owner-alert";
import { recordAudit } from "../../platform/audit";
import { reserveDailyLimit } from "../../platform/caps";
import { importRegistration } from "./domain-admin";
import { cleanBuyName, emailFounder, isoOf, liveReg, RENEWED_DAYS, runDomainRenewals, transferringOut, usd, withMargin, DOMAIN_SALES, type RegRow } from "./domain-sales";
import { ENDINGS, OP_AGREEMENT, endingOf, OP_ENDINGS, OP_NO_BALANCE, OP_NO_CONTRACT, OP_NOT_SENT, OP_TOO_EARLY, SIGN_CONTRACT, atOpenprovider, opBalance, openproviderConfigured, openproviderOpen, opRenew, opTransferIn } from "./openprovider";
import { domainRenewalFee, getRegistrarDomain, getRegistration, registrarConfigured } from "./registrar";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const iso = (now = Date.now()) => new Date(now).toISOString();

export const TRANSFER_IN_AGREEMENT = `${ENDINGS.nl.termsUrl} + ${OP_AGREEMENT.url} (${OP_AGREEMENT.changed}) + transfer-in-2026-12-22`;
/** Requests a company may send a day (a wrong code is asked again) */
export const TRANSFERS_IN_PER_DAY = 10;
/** Asked without an answer: after this long, not found at Openprovider means it didn't start */
const NO_ANSWER_MS = 15 * 60_000;
/** ... and this much longer it is still looked for, in case it arrives late */
const LATE_MS = 7 * DAY;
/** Below this balance (in the account's currency) the owner hears of it */
const LOW_BALANCE = 25;

const configured = (env: Env): boolean => registrarConfigured(env) && openproviderConfigured(env);
const MOVE_IN = Object.keys(ENDINGS).filter((e) => ENDINGS[e].moveIn);
/** The endings this person may move in (openproviderOpen): ["nl"] */
export const transferInEndings = (env: Env, userEmail: string | null | undefined): string[] => MOVE_IN.filter((e) => openproviderOpen(env, userEmail, `a.${e}`));
/** ".nl", for texts */
export const dotted = (endings: string[]): string => endings.map((e) => `.${e}`).join(", ");

export interface TransferInRow {
  id: string;
  domain: string;
  company_id: string;
  user_id: string;
  state: "started" | "requested" | "done" | "failed";
  renewal_cents: number;
  cost_cents: number;
  agreed_at: string;
  agreed_version: string;
  agreed_ip: string | null;
  error: string | null;
  no_answer: number;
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
  /** The registrar's fee under it */
  costCents?: number;
}

/** Whether the domain can move in to this company now, and what a year
 *  costs then. endings: the ones this person may move in (transferInEndings). */
export async function transferInView(env: Env, companyId: string, input: unknown, endings: string[] = MOVE_IN, now = Date.now()): Promise<TransferInView> {
  const c = cleanBuyName(input);
  if ("error" in c) return { domain: String(input ?? "").slice(0, 100), problem: c.error };
  const domain = c.domain;
  if (!endings.includes(domain.split(".").at(-1)!) || !atOpenprovider(domain)) return { domain, problem: `Only ${dotted(endings)} domains can move in here for now.` };
  const live = await liveReg(env.DB, domain);
  if (live) return { domain, problem: live.company_id === companyId ? `${domain} is registered here already.` : `${domain} can't be moved to this company.` };
  const open = await env.DB.prepare(`SELECT company_id FROM domain_transfer_in t WHERE domain = ?1 AND (state IN ('started', 'requested') OR (state = 'failed' AND no_answer = 1 AND created_at > ?2 AND company_id != ?3 AND ${ZONE_STILL_THEIRS})) LIMIT 1`).bind(domain, iso(now - LATE_MS), companyId).first<{ company_id: string }>();
  if (open) return { domain, problem: open.company_id === companyId ? `${domain} is moving already: this page shows it when it's done.` : `${domain} can't be moved to this company.` };
  const dns = await env.DB.prepare(`SELECT 1 AS x FROM owned_zone WHERE zone = ? AND company_id = ? AND account = 'registrar'`).bind(domain, companyId).first();
  if (!dns) return { domain, needsDns: true, problem: `Move the DNS of ${domain} here first, so the website and email keep working when it leaves your registrar.` };
  if (!(await reserveDailyLimit(env.DB, `domain_transfer_check:${companyId}`, 50))) return { domain, problem: "Limit: checks for today are used up. Try again tomorrow (UTC)." };
  const g = await getRegistrarDomain(env, false, domain);
  const fee = g.ok ? domainRenewalFee(g.result) : null;
  if (!fee) return { domain, problem: "The renewal price isn't known right now. Try again in a few minutes." };
  return { domain, problem: null, renewalCents: withMargin(fee.cents), costCents: fee.cents };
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
    case 326:
      return { text: `${domain} is in our registrar account already. We are looking at it.`, ours: true };
    case OP_NO_CONTRACT:
      return { text: `${domain} can't be moved yet: our own contract for ${endingOf(domain)?.ending} domains isn't signed. That is our mistake, your transfer code is fine. Nothing changed, and we are looking at it.`, ours: true };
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
  const endings = transferInEndings(env, o.userEmail);
  if (!endings.length) return { ok: false, error: "Moving a domain in isn't available yet." };
  const code = String(o.form.code ?? "").trim();
  if (!/^[\x21-\x7e]{4,128}$/.test(code)) return { ok: false, error: "Paste the transfer code from your registrar (also called auth code or verhuiscode)." };
  if (o.form.agree !== "1") return { ok: false, error: "Tick the box to agree." };
  const v = await transferInView(env, o.companyId, o.form.domain, endings, now);
  if (v.problem) return { ok: false, error: v.problem };
  const { domain } = v;
  const cents = v.renewalCents!;
  // They agreed to the price the page showed: never to a higher one
  const shown = Number(o.form.price);
  if (!Number.isInteger(shown) || cents > shown) return { ok: false, error: `The renewal of ${domain} now costs ${usd(cents)} a year. Check it and send the form again.` };
  if (!(await reserveDailyLimit(env.DB, `domain_transfer_in:${o.companyId}`, TRANSFERS_IN_PER_DAY))) return { ok: false, error: `Limit: ${TRANSFERS_IN_PER_DAY} tries a day. Try again tomorrow (UTC).` };

  // Not in our account now: so when the answer gets lost and it shows up there, this request brought it
  const there = await getRegistration(env, false, domain);
  if (there.status !== 404) {
    if (!there.ok) return { ok: false, error: "We can't reach the registrar right now. Try again in a few minutes." };
    // (an earlier request of theirs that arrived late: the tick finishes it)
    if (!(await lateRow(env.DB, domain, o.companyId, now)))
      await alertOwner(env, `domain_transfer_in_here:${domain}`, `${domain} is in our Openprovider account without a company`, `<p>Company ${escapeHtml(o.companyId)} asked to move it in. Check who it belongs to, then import it (POST /admin/api/domains/import).</p>`, DAY);
    return { ok: false, error: `${domain} is in our registrar account already. We are looking at it: check this page again in an hour.` };
  }

  const id = `dt_${crypto.randomUUID()}`;
  const at = iso(now);
  try {
    // (only while its DNS is still this company's: it may have moved to another one meanwhile)
    const r = await env.DB.prepare(
      `INSERT INTO domain_transfer_in (id, domain, company_id, user_id, state, renewal_cents, cost_cents, agreed_at, agreed_version, agreed_ip, created_at, updated_at)
       SELECT ?1, ?2, ?3, ?4, 'started', ?5, ?9, ?6, ?7, ?8, ?6, ?6 WHERE EXISTS (SELECT 1 FROM owned_zone WHERE zone = ?2 AND company_id = ?3 AND account = 'registrar')`
    )
      .bind(id, domain, o.companyId, o.userId, cents, at, TRANSFER_IN_AGREEMENT, (o.ip || "").slice(0, 64) || null, v.costCents!)
      .run();
    if (!r.meta.changes) return { ok: false, error: `The DNS of ${domain} isn't in this company any more. Nothing was sent.` };
  } catch (e) {
    if (/UNIQUE|constraint/i.test(String(e))) return { ok: false, error: `${domain} is moving already.` };
    throw e;
  }
  const r = await opTransferIn(env, domain, code);
  const audit = (ok: boolean, detail: string) => recordAudit(env.DB, { companyId: o.companyId, kind: "user", actorId: o.userId, label: o.userEmail, via: "page", action: "domain.transferIn", detail, ok });
  if (r.error?.code === OP_NOT_SENT) {
    const text = "We can't reach the registrar right now. Nothing was sent: try again in a few minutes.";
    await fail(env, id, text);
    await audit(false, `${domain}: not sent`);
    return { ok: false, error: text };
  }
  // No clear answer: it may have started. The tick looks for it at Openprovider
  if (!r.ok && (r.status === 0 || r.status === 408 || r.status >= 500)) {
    await audit(true, `${domain}: asked, no answer yet`);
    return { ok: true, state: "moving" };
  }
  if (!r.ok) {
    const why = r.status === 429 ? { text: "Too many requests right now. Try again in half an hour.", ours: false } : refusal(domain, r.error?.code);
    await fail(env, id, why.text);
    await audit(false, `${domain}: ${why.text}`);
    if (why.ours) await alertOwner(env, `domain_transfer_in:${domain}`, `Move in of ${domain} refused`, `<p>Openprovider: ${r.error?.code ?? r.status} ${escapeHtml(r.error?.message || "")}</p>${r.error?.code === OP_NO_CONTRACT ? `<p>Our contract for ${endingOf(domain)?.ending} isn't signed. ${SIGN_CONTRACT}</p>` : ""}`, HOUR);
    return { ok: false, error: why.text };
  }
  await audit(true, `${domain}: moving in`);
  const row = await env.DB.prepare(`UPDATE domain_transfer_in SET state = 'requested', updated_at = ? WHERE id = ? AND state = 'started' RETURNING *`).bind(iso(), id).first<TransferInRow>();
  return { ok: true, state: row && (await finish(env, row)) === "done" ? "done" : "moving" };
}

/** SQL: the domain's DNS here is still that company's (given to another one since: the owner decides) */
const ZONE_STILL_THEIRS = `EXISTS (SELECT 1 FROM owned_zone z WHERE z.zone = t.domain AND z.company_id = t.company_id AND z.account = 'registrar')`;
/** SQL: failed only because nothing was heard, lately, and no newer request
 *  that may have brought it (?1: since). A newer one that was refused
 *  changes nothing: refused because the first one is under way, maybe */
const LATE_SQL = `state = 'failed' AND no_answer = 1 AND created_at > ?1 AND NOT EXISTS (SELECT 1 FROM domain_transfer_in n WHERE n.domain = t.domain AND n.rowid > t.rowid AND (n.state != 'failed' OR n.no_answer = 1))`;
const lateRow = (db: D1Database, domain: string, companyId: string, now: number) =>
  db.prepare(`SELECT 1 AS x FROM domain_transfer_in t WHERE ${LATE_SQL} AND domain = ?2 AND company_id = ?3`).bind(iso(now - LATE_MS), domain, companyId).first();

async function fail(env: Env, id: string, why: string, noAnswer = false): Promise<TransferInRow | null> {
  return env.DB.prepare(`UPDATE domain_transfer_in SET state = 'failed', error = ?, updated_at = ?, no_answer = ? WHERE id = ? AND state IN ('started', 'requested') RETURNING *`).bind(why.slice(0, 300), iso(), noAnswer ? 1 : 0, id).first<TransferInRow>();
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
    // Put on another company by hand meanwhile: this request is over
    if (live?.state === "registered") {
      await fail(env, row.id, `${row.domain} couldn't be moved to this company.`);
      return "done";
    }
    if (row.state === "failed" && !(await env.DB.prepare(`SELECT 1 AS x FROM domain_transfer_in t WHERE id = ? AND ${ZONE_STILL_THEIRS}`).bind(row.id).first())) {
      await alertOwner(env, `domain_transfer_in_zone:${row.id}`, `${row.domain} is in our Openprovider account, and its DNS isn't that company's any more`, `<p>Company ${escapeHtml(row.company_id)} asked to move it in on ${escapeHtml(row.created_at)}. Check whose it is, then import it (POST /admin/api/domains/import).</p>`, 3 * DAY);
      return "busy";
    }
    // Only to the owner who asked, in the company they asked for
    const co = await env.DB.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(row.company_id).first<{ user_id: string }>();
    if (co?.user_id !== row.user_id) {
      await alertOwner(env, `domain_transfer_in_owner:${row.id}`, `${row.domain} moved in, but its company ${co ? "changed hands" : "is gone"}`, `<p>It is in our Openprovider account. User ${escapeHtml(row.user_id)} asked for it, for company ${escapeHtml(row.company_id)}. Ask them where it goes, then import it (POST /admin/api/domains/import).</p>`, 3 * DAY);
      return "busy";
    }
    const r = await importRegistration(env, { domain: row.domain, company: row.company_id, autoRenew: true }, now);
    if (!r.ok) {
      await alertOwner(env, `domain_transfer_in_import:${row.id}`, `${row.domain} moved in, but isn't on its company yet`, `<p>It is in our Openprovider account (company ${escapeHtml(row.company_id)}), and the import says: ${escapeHtml(r.error)}. Tried again every 15 minutes.</p>`, DAY);
      return "busy";
    }
  }
  const done = await env.DB.prepare(`UPDATE domain_transfer_in SET state = 'done', error = NULL, updated_at = ? WHERE id = ? AND state != 'done' RETURNING *`).bind(iso(), row.id).first<TransferInRow>();
  if (!done) return "done";
  // What they agreed to; on the website already when an address of it is
  const reg = await env.DB.prepare(
    `UPDATE domain_registration SET agreed_at = ?1, agreed_version = ?2, agreed_ip = ?3, renewal_confirmed_cents = ?7,
       connected_at = COALESCE(connected_at, (SELECT ?4 FROM custom_domain d WHERE d.company_id = domain_registration.company_id AND d.hostname IN (domain_registration.domain, 'www.' || domain_registration.domain) LIMIT 1)), updated_at = ?4
     WHERE domain = ?5 AND company_id = ?6 AND state = 'registered' RETURNING *`
  )
    .bind(row.agreed_at, row.agreed_version, row.agreed_ip, iso(), row.domain, row.company_id, row.cost_cents)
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
  // Ends soon: its renewal now, not at the next daily run (Openprovider may renew it on our balance before that)
  if (reg?.expires_at && Date.parse(reg.expires_at) - now < DOMAIN_SALES.renewDays * DAY) await runDomainRenewals(env, now, reg.id).catch((e) => console.log("domain renewals after a move in failed", String(e).slice(0, 120)));
  return "done";
}

/** Every 15 minutes: requests not finished yet. */
export async function transferInTick(env: Env, now = Date.now()): Promise<void> {
  if (!configured(env)) {
    // Our login went away with moves open: they hold up deleting and handing over their company
    const open = await env.DB.prepare(`SELECT COUNT(*) AS n FROM domain_transfer_in WHERE state IN ('started', 'requested')`).first<{ n: number }>();
    if (open?.n) await alertOwner(env, "domain_transfer_in_off", `${open.n} domain${open.n === 1 ? "" : "s"} moving in, and Openprovider's login isn't set`, `<p>Set OPENPROVIDER_USERNAME and OPENPROVIDER_PASSWORD again, or close them (POST /admin/api/domains/transfer-in-close).</p>`, DAY);
    return;
  }
  const { results } = await env.DB.prepare(`SELECT * FROM domain_transfer_in t WHERE (state IN ('started', 'requested') AND updated_at < ?2) OR (${LATE_SQL}) ORDER BY state = 'failed', created_at LIMIT 20`)
    .bind(iso(now - LATE_MS), iso(now - 60_000))
    .all<TransferInRow>();
  for (const row of results || []) {
    const r = await finish(env, row, now);
    if (row.state === "failed") continue;
    const age = now - Date.parse(row.created_at);
    if (r === "missing" && age > NO_ANSWER_MS) {
      // Accepted there and not to be seen: the registry refused it, as far as we know. Looked for a week more either way
      const heard = row.state === "requested";
      const text = heard
        ? `The registry didn't accept the move of ${row.domain}: as far as we can see it is still at your old registrar. Check the transfer code and the transfer lock there, then try again. If it arrives after all, we email you.`
        : `We got no answer about the move of ${row.domain}, and it isn't here: as far as we can see it is still at your old registrar. Check the transfer code there and try again. If it arrives after all, we email you.`;
      const f = await fail(env, row.id, text, true);
      if (f) await emailFounder(env, { domain: row.domain, company_id: row.company_id, user_id: row.user_id }, `${row.domain} didn't move`, [text], `domain-move-in-failed-${row.id}`).catch(() => false);
    } else if (r === "busy" && age > 2 * DAY) {
      await alertOwner(env, `domain_transfer_in_slow:${row.id}`, `Move in of ${row.domain} takes long`, `<p>Asked ${escapeHtml(row.created_at)}, still not on its company. Stuck for good: close it (POST /admin/api/domains/transfer-in-close).</p>`, DAY);
    }
  }
}

/** The platform's owner closes a request that will never end (it holds up
 *  deleting and handing over the company). Nothing changes at Openprovider. */
export async function closeTransferIn(env: Env, body: Record<string, unknown>): Promise<{ ok: true; closed: string; company: string; note: string } | { ok: false; error: string; status: number }> {
  const domain = String(body.domain ?? "").trim().toLowerCase();
  const row = await env.DB.prepare(`SELECT * FROM domain_transfer_in WHERE domain = ? AND state IN ('started', 'requested')`).bind(domain).first<TransferInRow>();
  const closed = row && (await fail(env, row.id, `The move of ${domain} was stopped. Ask us if you don't know why.`));
  return closed ? { ok: true, closed: domain, company: closed.company_id, note: "The founder got no email. Check that the domain isn't in our Openprovider account, now and in a week: if it is, import it or turn its auto-renew off there." } : { ok: false, error: "No open move of that domain.", status: 404 };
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
 * the row), and only while Openprovider still shows that end date. Accepted
 * once: never sent again for that date, the owner hears when the date
 * doesn't move within a day. No clear answer: a day's wait, so a try that
 * did go through shows in the date first. Too early for the registry: tried
 * again, and auto-renew (on) does it on the date.
 */
export async function carryOutRenewals(env: Env, now = Date.now()): Promise<number> {
  if (!openproviderConfigured(env)) return 0;
  const endings = [...OP_ENDINGS].map((e) => `domain LIKE '%.${e}'`).join(" OR ");
  const { results } = await env.DB.prepare(
    `SELECT * FROM domain_registration WHERE state = 'registered' AND sandbox = 0 AND (${endings}) AND expires_at IS NOT NULL AND renewal_paid_for = expires_at AND (renew_next_at IS NULL OR renew_next_at <= ?) ORDER BY expires_at LIMIT 20`
  )
    .bind(iso(now))
    .all<RegRow>();
  let n = 0;
  for (const found of results || []) {
    if (!atOpenprovider(found.domain) || transferringOut(found, now)) continue;
    const row = await env.DB.prepare(
      `UPDATE domain_registration SET renew_next_at = ?1 WHERE id = ?2 AND state = 'registered' AND expires_at = ?3 AND renewal_paid_for = expires_at AND (renew_next_at IS NULL OR renew_next_at <= ?4) RETURNING *`
    )
      .bind(iso(now + HOUR), found.id, found.expires_at, iso(now))
      .first<RegRow & { renew_accepted_for: string | null; renew_accepted_at: string | null }>();
    if (!row) continue;
    const before = await endAt(env, row.domain);
    if (!before) continue;
    if (!renewed(before, row)) {
      if (row.renew_accepted_for === row.expires_at) {
        if (now - Date.parse(row.renew_accepted_at || "") > DAY)
          await alertOwner(env, `domain_op_accepted:${row.id}:${row.expires_at}`, `Domain ${row.domain}: renewal accepted, the end date didn't move`, `<p>Openprovider accepted the renewal on ${escapeHtml(row.renew_accepted_at || "")} and still shows ${escapeHtml(before.slice(0, 10))}. It isn't sent again. Check it in the control panel.</p>`, 3 * DAY);
        continue;
      }
      const r = await opRenew(env, row.domain);
      if (r.ok) await env.DB.prepare(`UPDATE domain_registration SET renew_accepted_for = ?1, renew_accepted_at = ?2 WHERE id = ?3`).bind(row.expires_at, iso(now), row.id).run();
      else {
        if (r.error?.code !== undefined && OP_TOO_EARLY.has(r.error.code)) continue;
        const unclear = r.error?.code !== OP_NOT_SENT && (r.status === 0 || r.status === 408 || r.status >= 500);
        if (unclear) await env.DB.prepare(`UPDATE domain_registration SET renew_next_at = ?1 WHERE id = ?2`).bind(iso(now + DAY), row.id).run();
        const short = r.error?.code !== undefined && OP_NO_BALANCE.has(r.error.code);
        await alertOwner(
          env,
          `domain_op_renew:${row.id}:${row.expires_at}`,
          `Domain ${row.domain}: paid, not renewed at Openprovider${short ? " (balance too low)" : ""}`,
          `<p>The founder paid the renewal (ends ${escapeHtml(row.expires_at!.slice(0, 10))}). Openprovider: ${r.error?.code ?? r.status} ${escapeHtml(r.error?.message || "")}. ${short ? "Top up the balance. " : ""}${unclear ? "No clear answer: looked at again in a day, so it never renews twice." : "Tried again every hour."}</p>`,
          DAY
        );
        continue;
      }
    }
    const after = await endAt(env, row.domain);
    // Still the old date: the daily refresh reads the new one
    if (!after || !renewed(after, row)) continue;
    await env.DB.prepare(`UPDATE domain_registration SET expires_at = ?1, checked_at = ?2, updated_at = ?2 WHERE id = ?3 AND expires_at = ?4`).bind(after, iso(now), row.id, row.expires_at).run();
    n++;
  }
  return n;
}

/** A year on (a date that shifted a few days isn't a renewal) */
const renewed = (end: string, row: RegRow): boolean => Date.parse(end) - Date.parse(row.expires_at!) >= RENEWED_DAYS * DAY;

const endAt = async (env: Env, domain: string): Promise<string | null> => {
  const g = await getRegistration(env, false, domain);
  return g.ok ? isoOf(g.result?.expires_at) : null;
};

/** Daily: the prepaid balance is low (renewals then fail), or our login stopped working. */
export async function checkOpenproviderBalance(env: Env): Promise<void> {
  if (!openproviderConfigured(env)) return;
  const b = await opBalance(env);
  if (b === null) await alertOwner(env, "openprovider_silent", "Openprovider doesn't answer us", `<p>The daily look at the balance failed: renewals, purchases and moves of domains there wait. Check OPENPROVIDER_USERNAME and OPENPROVIDER_PASSWORD, and that API access of that contact is still on.</p>`, 2 * DAY);
  else if (b < LOW_BALANCE) await alertOwner(env, "openprovider_balance", "Openprovider balance is low", `<p>${b.toFixed(2)} left. Renewals and purchases there fail without it: top it up in the Openprovider control panel.</p>`, 3 * DAY);
}
