// A company's handover to a new owner in the database: what stops it, what
// comes along, and the one batch that moves it (the pages, the tool and what
// follows: src/mcp/mcp-members.ts; who is in a company: members.ts). A file
// of its own: only the second part of the Worker needs it (late.ts).
import { refusedBySharing, sharingBlocker } from "../capabilities/payments/stripe-sharing";
import { forgetCompanyCard } from "../capabilities/payments/company-card";
import { forgetCompanyIdeas } from "./ideas/forget";
import { NEW_OWNER_SQL } from "../capabilities/phone/texting-line";
import { signedInMissing, type SignIn } from "./audit";
import { PERSON_SQL } from "./claude-org";
import { movingSql } from "./company-lock";
import { companyMembersMax } from "./members";
import { monthBounds } from "./pricing";

// What a transfer may take along (the agency model, Jan, 8 Dec 2026:
// migration 0073). A live Stripe account and a domain's registrant are a
// person's identity and never change hands. Set up in the client's name from
// day 1 (setupPayments for: stripe-client-setup.ts; the purchase page's
// registrant choice: domain-sales.ts), they move with the company to that
// client: the new owner's verified Google email must be the one Stripe's
// link went to (onboarded_by_email) and the domain's registrant_email. In
// the maker's name they still block. Nothing changes at Stripe or the
// registrar; a domain's renewals then wait for the new owner's card.

/** SQL: the verified email of the new owner ?1 (lowercase), or NULL. */
const TO_EMAIL_SQL = `(SELECT lower(email) FROM "user" WHERE id = ?1 AND emailVerified = 1)`;
/** SQL: live payments of company ?2 that the new owner ?1 can't take: set
 *  up (Stripe verified someone) and not through the link to ?1's email. */
const LIVE_STRIPE_SQL = `EXISTS (SELECT 1 FROM stripe_account WHERE company_id = ?2 AND mode = 'live' AND (details_submitted = 1 OR charges_enabled = 1) AND NOT COALESCE(lower(onboarded_by_email) = ${TO_EMAIL_SQL}, 0))`;
/** SQL: a real domain of company ?2 bought here that the new owner ?1
 *  can't take (the Registrar's sandbox doesn't count): any but a registered
 *  one with ?1's email as its registrant. */
const BOUGHT_DOMAIN_SQL = `EXISTS (SELECT 1 FROM domain_registration WHERE company_id = ?2 AND sandbox = 0 AND state IN ('checkout', 'paid', 'registering', 'registered') AND NOT (state = 'registered' AND COALESCE(lower(registrant_email) = ${TO_EMAIL_SQL}, 0)))`;
/** SQL: a domain is on its way in from another registrar (domain-openprovider.ts):
 *  asked by the owner of now, it would land in the new owner's name. */
const MOVING_IN_SQL = `EXISTS (SELECT 1 FROM domain_transfer_in WHERE company_id = ?2 AND state IN ('started', 'requested'))`;
/** The same before migration 0073 (no client columns): any of them blocks. */
const LEGACY_LIVE_STRIPE_SQL = `EXISTS (SELECT 1 FROM stripe_account WHERE company_id = ?2 AND mode = 'live' AND (details_submitted = 1 OR charges_enabled = 1))`;
const LEGACY_BOUGHT_DOMAIN_SQL = `EXISTS (SELECT 1 FROM domain_registration WHERE company_id = ?2 AND sandbox = 0 AND state IN ('checkout', 'paid', 'registering', 'registered'))`;
/** AI on the phone (phone-ai-optin.ts) ends with the owner who turned it on, the same way */
const PHONE_AI_HANDOVER_SQL = `UPDATE phone_ai_optin SET off_at = ?3, off_by = 'handover' WHERE company_id = ?2 AND off_at IS NULL`;
/** "Show revenue publicly" (revenue-public.ts) goes off with a new owner, for
 *  good: handing the company back doesn't turn it on again (?2 the company,
 *  ?3 the time) */
export const REVENUE_HANDOVER_SQL = `UPDATE revenue_public SET on_at = NULL, off_at = ?3, off_by = 'handover' WHERE company_id = ?2 AND on_at IS NOT NULL`;

/** A query on migration 0073's columns before it is applied. */
const clientMissing = (e: unknown) => /no such (column|table): .*(onboarded_by|onboarding_for|registrant_email|handed_over|stripe_setup_link)/i.test(String((e as Error)?.message ?? e));

/** What stops a handover to toUser now (null: not known yet; then only
 *  what blocks anyone), in words for the owner; [] when nothing. An owner
 *  invite to someone without an account yet: toEmail, the invite's (they
 *  accept only signed in with Google as that email). The same conditions
 *  are in handOver's UPDATE (the page's check can't be raced). Fails
 *  closed: a query that fails is a blocker too. */
export async function transferBlockers(db: D1Database, companyId: string, toUser: string | null = null, inviteEmail: string | null = null): Promise<string[]> {
  const out: string[] = [];
  try {
    const sharing = await sharingBlocker(db, companyId);
    if (sharing) out.push(sharing);
    const owner = await db.prepare(`SELECT u.email, u.name FROM "company" c LEFT JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`).bind(companyId).first<{ email: string | null; name: string | null }>();
    const maker = owner?.name || owner?.email || "the owner";
    const to = toUser ? await db.prepare(`SELECT lower(email) AS email FROM "user" WHERE id = ? AND emailVerified = 1`).bind(toUser).first<{ email: string | null }>() : null;
    const toEmail = to?.email || inviteEmail?.toLowerCase() || null;
    let live: { who: string | null } | null;
    let regs: { domain: string; state: string; registrant: string | null }[];
    const LIVE = `FROM stripe_account WHERE company_id = ? AND mode = 'live' AND (details_submitted = 1 OR charges_enabled = 1)`;
    const REGS = `FROM domain_registration WHERE company_id = ? AND sandbox = 0 AND state IN ('checkout', 'paid', 'registering', 'registered')`;
    try {
      live = await db.prepare(`SELECT lower(onboarded_by_email) AS who ${LIVE}`).bind(companyId).first<{ who: string | null }>();
      regs = (await db.prepare(`SELECT domain, state, lower(registrant_email) AS registrant ${REGS}`).bind(companyId).all<{ domain: string; state: string; registrant: string | null }>()).results ?? [];
    } catch (e) {
      if (!clientMissing(e)) throw e;
      live = await db.prepare(`SELECT NULL AS who ${LIVE}`).bind(companyId).first<{ who: string | null }>();
      regs = (await db.prepare(`SELECT domain, state, NULL AS registrant ${REGS}`).bind(companyId).all<{ domain: string; state: string; registrant: string | null }>()).results ?? [];
    }
    if (live && !live.who) {
      out.push(`Live payments are in ${maker}'s name (Stripe verified them), and a Stripe account can't change hands: set them up again in the new owner's name, or ask support. Next time, setupPayments with for (the business owner's email) puts them in their name from day 1.`);
    } else if (live?.who && live.who !== toEmail) {
      out.push(`Live payments are in ${live.who}'s name (they verified with Stripe through our link): only they can take the company over with them, signed in with Google as ${live.who}. Otherwise ask support.`);
    }
    for (const d of regs) {
      if (!d.registrant) out.push(`${d.domain} is registered in ${maker}'s name (bought here, renewed from their card): a registrant change goes through support.`);
      else if (d.state !== "registered") out.push(`${d.domain} is still being bought: hand over once it is registered.`);
      else if (d.registrant !== toEmail) out.push(`${d.domain} is registered in ${d.registrant}'s name: only they can take the company over with it, signed in with Google as ${d.registrant}. Otherwise a registrant change goes through support.`);
    }
    const moving = (await db.prepare(`SELECT domain FROM domain_transfer_in WHERE company_id = ? AND state IN ('started', 'requested') ORDER BY domain`).bind(companyId).all<{ domain: string }>()).results ?? [];
    if (await db.prepare(`SELECT 1 AS x WHERE ${movingSql("?1", "?2")}`).bind(companyId, Date.now()).first()) out.push("Something is moving to or from the company right now (an app, a domain or its payments): hand over once that is done.");
    for (const d of moving) out.push(`${d.domain} is moving here from another registrar: hand over once it is here.`);
  } catch (e) {
    console.error("transfer blockers not read", String((e as Error)?.message || e).slice(0, 160));
    return ["We couldn't check the company's live payments and domains just now. Try again in a minute."];
  }
  return out;
}

/** What a handover to toUser takes along in their name (set up for them
 *  from day 1): live payments (verified, or a set-up link sent to them) and
 *  registered domains. An owner invite to someone without an account yet:
 *  inviteEmail. Empty before migration 0073, or on a failed read.
 *  catchalls: zones whose every subdomain goes to an app in another company
 *  of its owner (or the other way round): that stops with the handover
 *  (host-routes.ts OWNED_SQL).
 *  phone: it has a number (where calls go is in its app's code); mail: its
 *  email domains, and calls: its apps called other sites this month or last
 *  (with the phone, what pauses while the new owner has no card: mcp-members.ts
 *  withoutCard); ownKeys: its
 *  owner keeps account secrets, which stop reaching it (secrets.ts). */
export async function transferCarries(db: D1Database, companyId: string, toUser: string | null, inviteEmail: string | null = null): Promise<{ payments: "live" | "pending" | null; domains: string[]; catchalls: string[]; phone: boolean; mail: string[]; calls: boolean; ownKeys: boolean }> {
  const has = (sql: string) => db.prepare(sql).bind(companyId).first().then((r) => !!r, () => false);
  const split = db
    .prepare(
      `SELECT c.zone FROM domain_catchall c JOIN (SELECT domain AS zone, company_id FROM domain_registration WHERE state = 'registered' AND sandbox = 0 UNION ALL SELECT zone, company_id FROM owned_zone) z ON z.zone = c.zone
       WHERE c.state != 'removing' AND c.company_id != z.company_id AND ?1 IN (c.company_id, z.company_id) ORDER BY c.zone`
    )
    .bind(companyId)
    .all<{ zone: string }>()
    .then((r) => [...new Set((r.results ?? []).map((x) => x.zone))], () => [] as string[]);
  const lastMonth = monthBounds().last.slice(0, 7);
  const [catchalls, phone, mail, calls, ownKeys] = await Promise.all([
    split,
    has(`SELECT 1 AS x FROM phone_number WHERE company_id = ? AND released_at IS NULL LIMIT 1`),
    db
      .prepare(`SELECT domain FROM mail_domain WHERE company_id = ? ORDER BY domain`)
      .bind(companyId)
      .all<{ domain: string }>()
      .then((r) => (r.results ?? []).map((x) => x.domain), () => [] as string[]),
    db
      .prepare(`SELECT 1 AS x FROM company_usage WHERE company_id = ? AND metric = 'fetches' AND amount > 0 AND month >= ? LIMIT 1`)
      .bind(companyId, lastMonth)
      .first()
      .then((r) => !!r, () => false),
    has(`SELECT 1 AS x FROM account_secret s JOIN "company" c ON c.user_id = s.user_id WHERE c.id = ? LIMIT 1`)
  ]);
  try {
    const to = toUser ? await db.prepare(`SELECT lower(email) AS email FROM "user" WHERE id = ? AND emailVerified = 1`).bind(toUser).first<{ email: string | null }>() : null;
    const email = to?.email || inviteEmail?.toLowerCase() || null;
    if (!email) return { payments: null, domains: [], catchalls, phone, mail, calls, ownKeys };
    const acct = await db
      .prepare(`SELECT lower(onboarded_by_email) AS who, lower(onboarding_for_email) AS sent FROM stripe_account WHERE company_id = ? AND mode = 'live'`)
      .bind(companyId)
      .first<{ who: string | null; sent: string | null }>();
    const { results } = await db
      .prepare(`SELECT domain FROM domain_registration WHERE company_id = ? AND state = 'registered' AND sandbox = 0 AND lower(registrant_email) = ? ORDER BY domain`)
      .bind(companyId, email)
      .all<{ domain: string }>();
    return { payments: acct?.who === email ? "live" : !acct?.who && acct?.sent === email ? "pending" : null, domains: (results ?? []).map((r) => r.domain), catchalls, phone, mail, calls, ownKeys };
  } catch {
    return { payments: null, domains: [], catchalls, phone, mail, calls, ownKeys };
  }
}

// ---------- The plan in a handover ----------
// Pricing v3 (pricing.ts): no plan and no slots, so nothing here holds a
// handover back; the company is active with any owner. The words and the
// new owner's card: mcp-members.ts.
const HANDOVER_PLAN_SET = `active = 1, activated_at = COALESCE(activated_at, ?3)`;

// ---------- The handover itself: one batch for both ways ----------

/*
 * handOver: hand a company over, once: the result when this call did it, else null.
 * Two ways lead here, with one link each: a transfer (members transfer, to
 * someone in the team: completeTransfer) and an owner invite (manageTeam invite
 * with role owner, to anyone by email: completeOwnerInvite). One D1 batch (a
 * transaction), each step only where this very handover happened:
 * - the company's owner becomes the new one, only while nothing blocks it
 *   (no live payments or real domain bought here in anyone's name but the
 *   new owner's verified email, nothing moving in or out of it now: the same
 *   as transferBlockers, checked in the same statement);
 * - the new owner's member row goes (if any); the old owner becomes an admin
 *   when the new one ticked it (stays), else they are out of the team at once,
 *   and auto-connect doesn't bring them back (team_block: claude-org.ts);
 * - the company's saved details (company-identity.ts: usually the old
 *   owner's own name, phone and address) go, unless they are the new
 *   owner's (their email: a client's details entered for them);
 * - a live Stripe onboarding never finished goes (with its client link),
 *   so the new owner verifies in their own name; unless it was sent to the
 *   new owner's email (setupPayments for): they go on with it;
 * - the company's registered domains (all in the new owner's name by now,
 *   or sandbox) are theirs: renewals and emails go to them, and the old
 *   owner's saved card is cleared, so it is never charged again (the new
 *   owner adds one: domain-sales.ts);
 * - the wallet's month: a company that held nothing yet (no use, or under a
 *   cent: usage.ts USAGE_FREE_UNDER) has no row to close afterwards, and its
 *   next draw would open one in the new owner's name for the whole month. So
 *   a closed one is put there, in the old owner's: nothing is held, booked or
 *   given back on it, and the new owner pays from the next month on, as both
 *   were told. A month with a row is booked and closed by afterTransfer;
 * - the activity says who handed it to whom (audit): the proof that what the
 *   old owner put live was the owner's (app-trust.ts), so never without the
 *   move, and no move without it;
 * - any other open handover of the company goes; the link is used up.
 * The caller does the rest (the DO, the wallet, the emails: mcp-members.ts
 * afterTransfer). Before migration 0073: the same as before it (any live
 * payments or real domain blocks; nothing of the client's to keep).
 */
/** The new owner's click, for the activity (company_audit) */
export interface HandoverAudit {
  label: string;
  via: string;
  /** How their session signed in (audit.ts) */
  signedIn: SignIn;
  /** Beside from (the old owner) and stays */
  detail: Record<string, unknown>;
}

interface HandoverWay {
  /** SQL: this very handover's link is still open */
  pending: string;
  /** SQL: what else the move needs */
  gate: string;
  /** SQL: the statement that uses the link up (the batch's last) */
  consume: string;
}

// Every statement's parameters: ?1 new owner, ?2 company, ?3 now (ISO),
// ?4 old owner, ?5 the link's token hash, ?6 now (ms), ?7 the company's
// seat limit now (companyMembersMax: the old owner's, who pays until it moves)
const MOVED = `EXISTS (SELECT 1 FROM "company" WHERE id = ?2 AND user_id = ?1)`;
const TRANSFER_PENDING = `EXISTS (SELECT 1 FROM company_transfer WHERE company_id = ?2 AND token_hash = ?5 AND to_user = ?1 AND from_user = ?4 AND expires_at > ?6)`;
const INVITE_PENDING = `EXISTS (SELECT 1 FROM company_invite WHERE company_id = ?2 AND token_hash = ?5 AND role = 'owner' AND invited_by = ?4
  AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?6 AND lower(email) = ${TO_EMAIL_SQL})`;
const WAYS: Record<"transfer" | "invite", HandoverWay> = {
  // To someone in the team already
  transfer: {
    pending: TRANSFER_PENDING,
    gate: `EXISTS (SELECT 1 FROM company_member WHERE company_id = ?2 AND user_id = ?1)`,
    consume: `DELETE FROM company_transfer WHERE company_id = ?2 AND token_hash = ?5 AND ${MOVED}`
  },
  // To the invite's verified email; the old owner takes a seat as an admin
  invite: {
    pending: INVITE_PENDING,
    gate: `(SELECT COUNT(*) FROM company_member WHERE company_id = ?2 AND user_id != ?1) < ?7`,
    consume: `UPDATE company_invite SET accepted_at = ?6, accepted_by = ?1 WHERE company_id = ?2 AND token_hash = ?5 AND ${MOVED} AND ${INVITE_PENDING}`
  }
};

async function handOver(
  db: D1Database,
  way: HandoverWay,
  v: { companyId: string; fromUser: string; toUser: string; tokenHash: string; now: number; stays: boolean; audit?: HandoverAudit },
  legacy: boolean
): Promise<{ fromUser: string; at: string } | null> {
  // The steps after the move check only that ?1 owns it now (MOVED) and
  // the link is open: so never start when ?1 isn't moving in from ?4 (a
  // stale link to someone who owns it already). Every handover also drops
  // the company's other open handovers, so none outlives an owner change.
  const cur = await db.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(v.companyId).first<{ user_id: string }>();
  if (!cur || cur.user_id !== v.fromUser || v.fromUser === v.toUser) return null;
  const at = new Date(v.now).toISOString();
  const params = [v.toUser, v.companyId, at, v.fromUser, v.tokenHash, v.now, await companyMembersMax(db, v.companyId)];
  // Bind as many as the statement names (D1 refuses extra ones)
  const bind = (sql: string) => db.prepare(sql).bind(...params.slice(0, Math.max(...[...sql.matchAll(/\?(\d+)/g)].map((m) => Number(m[1])))));
  const here = `${MOVED} AND ${way.pending}`;
  // Before migration 0162 there is no auto-connect, and no such table
  const blocks = !v.stays && (await db.prepare(`SELECT 1 AS x FROM team_block LIMIT 1`).first().then(() => true, (e) => {
    if (/no such table/i.test(String((e as Error)?.message ?? e))) return false;
    throw e;
  }));
  // Before migration 0215 the activity has no signed_in
  const signIns = !!v.audit && (await db.prepare(`SELECT signed_in FROM company_audit LIMIT 1`).first().then(() => true, (e) => {
    if (signedInMissing(e)) return false;
    throw e;
  }));
  // Before migration 0190 there is no public revenue to turn off
  const revenue = await db.prepare(`SELECT 1 AS x FROM revenue_public LIMIT 1`).first().then(() => true, (e) => {
    if (/no such table/i.test(String((e as Error)?.message ?? e))) return false;
    throw e;
  });
  // Before migration 0210 there is no registration for texting US numbers
  const texting = await db.prepare(`SELECT 1 AS x FROM phone_texting LIMIT 1`).first().then(() => true, (e) => {
    if (/no such table/i.test(String((e as Error)?.message ?? e))) return false;
    throw e;
  });
  // Before migration 0217 nobody turned AI on the phone on
  const phoneAi = await db.prepare(`SELECT 1 AS x FROM phone_ai_optin LIMIT 1`).first().then(() => true, (e) => {
    if (/no such table/i.test(String((e as Error)?.message ?? e))) return false;
    throw e;
  });
  const [took] = await db.batch([
    bind(
      `UPDATE "company" SET user_id = ?1, ${HANDOVER_PLAN_SET}
        WHERE id = ?2 AND user_id = ?4 AND ${way.pending} AND ${way.gate}
          AND NOT ${legacy ? LEGACY_LIVE_STRIPE_SQL : LIVE_STRIPE_SQL} AND NOT ${legacy ? LEGACY_BOUGHT_DOMAIN_SQL : BOUGHT_DOMAIN_SQL} AND NOT ${MOVING_IN_SQL}
          AND NOT ${movingSql("?2", "?6")}`
    ),
    bind(`DELETE FROM company_member WHERE company_id = ?2 AND user_id = ?1 AND ${here}`),
    v.stays
      ? bind(`INSERT OR REPLACE INTO company_member (company_id, user_id, role, invited_by, created_at) SELECT ?2, ?4, 'admin', ?1, ?3 WHERE ${here}`)
      : bind(`DELETE FROM company_member WHERE company_id = ?2 AND user_id = ?4 AND ${here}`),
    ...(blocks ? [bind(`INSERT OR IGNORE INTO team_block (company_id, person, at) SELECT ?2, ${PERSON_SQL}, ?3 FROM "user" u WHERE u.id = ?4 AND u.email IS NOT NULL AND ${here}`)] : []),
    bind(`DELETE FROM company_identity WHERE company_id = ?2 AND NOT COALESCE(lower(email) = ${TO_EMAIL_SQL}, 0) AND ${here}`),
    ...(legacy
      ? [bind(`DELETE FROM stripe_account WHERE company_id = ?2 AND mode = 'live' AND details_submitted = 0 AND charges_enabled = 0 AND ${here}`)]
      : [
          bind(`DELETE FROM stripe_account WHERE company_id = ?2 AND mode = 'live' AND details_submitted = 0 AND charges_enabled = 0 AND NOT COALESCE(lower(onboarding_for_email) = ${TO_EMAIL_SQL}, 0) AND ${here}`),
          bind(`DELETE FROM stripe_setup_link WHERE company_id = ?2 AND NOT EXISTS (SELECT 1 FROM stripe_account WHERE company_id = ?2 AND mode = 'live') AND ${here}`),
          // The domains: the new owner's from now on; the old owner's card goes
          bind(
            `UPDATE domain_registration SET handed_over_from = user_id, handed_over_at = ?3, user_id = ?1, stripe_customer_id = NULL, payment_method_id = NULL, card_label = NULL, oneclick_at = NULL, updated_at = ?3
              WHERE company_id = ?2 AND state = 'registered' AND user_id != ?1 AND ${here}`
          )
        ]),
    bind(`DELETE FROM stripe_account_attempt WHERE company_id = ?2 AND mode = 'live' AND ${here}`),
    bind(`INSERT OR IGNORE INTO wallet_month (company_id, month, user_id, closed, updated_at) SELECT ?2, substr(?3, 1, 7), ?4, 1, ?3 WHERE ${here}`),
    ...(revenue ? [bind(`${REVENUE_HANDOVER_SQL} AND ${here}`)] : []),
    ...(phoneAi ? [bind(`${PHONE_AI_HANDOVER_SQL} AND ${here}`)] : []),
    // What the old owner filled in to text US numbers, and their yes to its price
    ...(texting ? NEW_OWNER_SQL.map((sql) => bind(`${sql} AND ${here}`)) : []),
    // Any other handover of the company (the old owner's) goes, and every open
    // invite link (invite-link.ts): the new owner didn't hand those out
    bind(`DELETE FROM company_transfer WHERE company_id = ?2 AND token_hash != ?5 AND ${here}`),
    bind(`UPDATE company_invite SET revoked_at = ?6 WHERE company_id = ?2 AND (role = 'owner' OR email = '') AND token_hash != ?5 AND accepted_at IS NULL AND revoked_at IS NULL AND ${here}`),
    ...(v.audit
      ? [
          db
            .prepare(
              `INSERT INTO company_audit (at, company_id, actor_kind, actor_id, actor_label, via, action, detail, ok${signIns ? ", signed_in" : ""})
               SELECT ?3, ?2, 'user', ?1, ?7, ?8, 'transfer.accept', ?9, 1${signIns ? ", ?10" : ""} WHERE ${here}`
            )
            .bind(...params.slice(0, 6), v.audit.label.slice(0, 320), v.audit.via, JSON.stringify({ from: v.fromUser, ...v.audit.detail, stays: v.stays }).slice(0, 400), ...(signIns ? [v.audit.signedIn] : []))
        ]
      : []),
    bind(way.consume)
  ]);
  return Number(took?.meta?.changes) > 0 ? { fromUser: v.fromUser, at } : null;
}

/** handOver, and again as before migration 0073 when it isn't applied */
async function handOverAny(db: D1Database, way: HandoverWay, v: Parameters<typeof handOver>[2]) {
  let done: Awaited<ReturnType<typeof handOver>>;
  try {
    done = await handOver(db, way, v, false);
  } catch (e) {
    // It sells through the old owner's Stripe account since just now (0115's trigger)
    if (refusedBySharing(e)) return null;
    if (!clientMissing(e)) throw e;
    else done = await handOver(db, way, v, true);
  }
  // Email on own domains paused for the old owner (mail-domain.ts
  // mailDomainGate): the new owner's own clock and email start at the next
  // check, if they lack the gate too (outside the batch: before migration
  // 0109 there is no such table)
  if (done) await db.prepare(`DELETE FROM mail_domain_pause WHERE company_id = ?`).bind(v.companyId).run().catch(() => null);
  // An owner who left: what they shared of their calendars with it (calendar-share.ts)
  if (done && !v.stays) await db.prepare(`DELETE FROM calendar_share WHERE company_id = ? AND user_id = ?`).bind(v.companyId, done.fromUser).run().catch(() => null);
  // The old owner's card and billing details for it (read by owner already: a second lock)
  if (done) await forgetCompanyCard(db, v.companyId).catch((e) => console.log("company card forget on handover failed", String(e).slice(0, 120)));
  // The old owner's daily ideas about it (they are by owner already: a
  // second lock), and the facts the new owner's own run would read
  if (done) await forgetCompanyIdeas(db, v.companyId).catch((e) => console.error("ideas forget on handover failed", String(e).slice(0, 160)));
  return done;
}

/** Complete a transfer (members transfer, /transfer/<token>), once: see handOver.
 *  stays: the old owner stays as an admin, else they leave the team. audit:
 *  for the activity, in the same batch. */
export async function completeTransfer(db: D1Database, companyId: string, tokenHash: string, toUser: string, now = Date.now(), stays = true, audit?: HandoverAudit): Promise<{ fromUser: string; at: string } | null> {
  const t = await db
    .prepare(`SELECT from_user, to_user FROM company_transfer WHERE company_id = ? AND token_hash = ? AND expires_at > ?`)
    .bind(companyId, tokenHash, now)
    .first<{ from_user: string; to_user: string }>();
  if (!t || t.to_user !== toUser) return null;
  return handOverAny(db, WAYS.transfer, { companyId, fromUser: t.from_user, toUser, tokenHash, now, stays, audit });
}

/** Accept an owner invite (manageTeam invite with role owner, /invite/<token>),
 *  once, for this signed-in user: their verified email must be the
 *  invite's, its inviter still the owner, a seat free for the inviter as an
 *  admin (also when they leave: the same check). stays: as completeTransfer.
 *  See handOver. */
export async function completeOwnerInvite(db: D1Database, tokenHash: string, toUser: string, now = Date.now(), stays = true, audit?: HandoverAudit): Promise<{ companyId: string; fromUser: string; at: string } | null> {
  const i = await db
    .prepare(`SELECT company_id, invited_by FROM company_invite WHERE token_hash = ? AND role = 'owner' AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?`)
    .bind(tokenHash, now)
    .first<{ company_id: string; invited_by: string }>();
  if (!i) return null;
  const done = await handOverAny(db, WAYS.invite, { companyId: i.company_id, fromUser: i.invited_by, toUser, tokenHash, now, stays, audit });
  return done ? { companyId: i.company_id, ...done } : null;
}
