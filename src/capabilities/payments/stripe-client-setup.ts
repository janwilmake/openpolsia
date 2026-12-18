// Live payments in the client's name (the agency model, Jan, 8 Dec 2026):
// someone builds a business for a client inside their own account and hands
// it over later (members transfer: src/platform/members.ts). The live Stripe
// account is a person's identity and never changes hands, so it is set up in
// the client's name from day 1:
//
// - setupPayments with for {email, name} (the owner; a card the owner
//   approves, like setupPayments in their own name: stripe-tools.ts) for
//   someone in the team or invited, at an address whose mail doesn't come
//   into OpenPolsia (client-email.ts), not the owner's own. The client always
//   gets a live Express account made for them (created_for_email): one made
//   for anyone else (the founder's own try, another client) is replaced and
//   retired at Stripe, never reused, so nobody's earlier entries (a maker's
//   bank account) end up as the client's. The account is read fresh from
//   Stripe first: an own-name onboarding submitted a moment ago is never
//   taken over. We email the client a link to /payments-setup/<token>: our
//   stable page, no sign-in, 30 days, that makes a fresh Stripe onboarding
//   link on every click (Stripe's own links are single use and short-lived).
//   The maker never gets the link nor sees the client's details: the
//   owner's own onboarding route refuses on a client's account (worker.ts),
//   and switching to the owner's own name is refused once the client has
//   opened Stripe.
// - The account row (migration 0073) records onboarding_for_email, and when
//   Stripe reports the details submitted on the account made for them after
//   they opened our page, onboarded_by_email: the address the link went to.
//   We can't verify who filled in Stripe's form beyond that address (said
//   so in the docs and terms).
// - A transfer to the owner whose verified Google email is onboarded_by_email
//   isn't blocked by live payments (handover.ts transferBlockers); nothing
//   changes at Stripe then.
import type { Env } from "../../platform/types";
import { b64url, sha256Hex } from "../../platform/encode";
import { reserveDailyLimit } from "../../platform/caps";
import { companyBrand } from "../../platform/brand";
import { personName } from "../../platform/invite-why";
import { inTeamOrInvited, inboundMailboxRefusal, sameMailbox } from "../../platform/client-email";
import { sendPlatformEmail } from "../email/mail";
import { CONSENT_HEADERS, teamPageHTML } from "../../mcp/pages/mcp-consent";
import { feeTextNow } from "./fee";
import { clientColumnsMissing, ensureLiveAccount, getAccount, onboardingLink, refreshAccount, retireAccount, type StripeAccountRow } from "./stripe-connect";

export const PAYMENTS_SETUP_PATH = "/payments-setup/";
const TOKEN = /^opps_[A-Za-z0-9_-]{43}$/;
/** How long the client's link works (a fresh Stripe link on every click) */
export const SETUP_LINK_DAYS = 30;
/** Client setup emails per company and UTC day */
export const CLIENT_SETUP_PER_DAY = 5;
/** ... per recipient (all companies): a day, and ever */
export const CLIENT_SETUP_PER_RECIPIENT_DAY = 3;
export const CLIENT_SETUP_PER_RECIPIENT = 10;
/** Stripe links and status reads from one client link per UTC day */
const CLICKS_PER_DAY = 30;
/** Back from Stripe: its status is read again at most this often per account */
const REFRESH_EVERY_MS = 30_000;
const EMAIL = /^[^\s@<>(),;:"\[\]]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,24}$/;
const hashOf = (token: string) => sha256Hex("payments-setup:" + token);
export const NOT_ON = "Payments in the client's name aren't switched on yet. Try again later, or set them up in your own name.";

/** setupPayments' for: the client's email (lowercase) and name, or what's wrong. */
export function cleanClient(v: unknown): { email: string; name: string | null } | { error: string } {
  const o = (v && typeof v === "object" ? v : {}) as { email?: unknown; name?: unknown };
  const email = typeof o.email === "string" ? o.email.trim().toLowerCase() : "";
  if (!email || email.length > 254 || !EMAIL.test(email)) return { error: "for.email: the client's email address (the business's owner): exactly their Google account's (Gmail: with its dots)." };
  const name = typeof o.name === "string" ? o.name.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 100) : "";
  return { email, name: name || null };
}

const lower = (s: string | null | undefined) => (s ? s.toLowerCase() : null);

/** Whose name the live payments are in, as the agent hears it: the client
 *  the link was sent to (verified or not yet), or null (the founder's own,
 *  or nothing set up). */
export function clientOf(row: StripeAccountRow | null): { email: string; verified: boolean } | null {
  if (!row) return null;
  const by = lower(row.onboarded_by_email);
  if (by) return { email: by, verified: true };
  const to = lower(row.onboarding_for_email);
  return to ? { email: to, verified: false } : null;
}

/** Why setupPayments may not go ahead now (forEmail: for that client;
 *  null: in the founder's own name), or null. The maker never sees the
 *  client's details: once the client opened Stripe or Stripe verified them,
 *  their form goes only to them. */
export function setupRefusal(row: StripeAccountRow | null, forEmail: string | null): string | null {
  if (!row) return null;
  const submitted = !!(row.details_submitted || row.charges_enabled);
  const by = lower(row.onboarded_by_email);
  const sentTo = lower(row.onboarding_for_email);
  if (forEmail) {
    if (by && by !== forEmail) return `Stripe verified ${by} for these payments: they stay in their name. setupPayments with for {"email": "${by}"} sends them Stripe's form again; to change the person, ask support.`;
    if (submitted && !by) return "Live payments are in the founder's own name already (Stripe verified them): they can't move to someone else from here. Ask support.";
    if (sentTo && sentTo !== forEmail && row.onboarding_opened_at) return `Stripe's verification was sent to ${sentTo}, who opened it: it stays theirs (setupPayments with for {"email": "${sentTo}"} sends it again). To change the person, ask support.`;
    return null;
  }
  if (by) return `Live payments are in ${by}'s name (they verified with Stripe through the link we emailed them), so Stripe's form is theirs: setupPayments with for {"email": "${by}"} sends it to them again.`;
  if (sentTo && row.onboarding_opened_at) return `Stripe's verification was sent to ${sentTo}, who opened it: it stays theirs, so you never see their details. setupPayments with for {"email": "${sentTo}"} sends it again; to set up payments in your own name instead, ask support.`;
  return null;
}

/** Who may receive the client's link: not the owner, someone in the team
 *  or invited, at a mailbox outside OpenPolsia. The answer's error, or null. */
export async function clientEmailRefusal(db: D1Database, companyId: string, email: string, ownerEmail: string | null): Promise<string | null> {
  if (sameMailbox(email, ownerEmail)) return `${email} is your own address: setupPayments without for sets up payments in your own name. For the client, use their own address.`;
  const inbound = await inboundMailboxRefusal(db, email, companyId);
  if (inbound) return inbound;
  if (!(await inTeamOrInvited(db, companyId, email))) {
    return `Invite them first (manageTeam invite with ${email}; role owner hands the company over when they accept): the link goes only to someone in the team or invited, at exactly the address of the Google account they will take the company over with (Gmail: with its dots).`;
  }
  return null;
}

/** Read the live account fresh from Stripe (a row behind Stripe would let
 *  a moment-old submission be taken over). null: no account; an error when
 *  Stripe can't be read (fails closed). */
async function freshLive(env: Env, companyId: string): Promise<StripeAccountRow | null | { error: string; status: number }> {
  const row = await getAccount(env.DB, companyId, "live");
  if (!row) return null;
  try {
    return (await refreshAccount(env, companyId, "live")) ?? null;
  } catch (e) {
    console.error("stripe account not read", String((e as Error)?.message || e).slice(0, 160));
    return { error: "Stripe didn't answer just now: try again in a minute.", status: 503 };
  }
}

/** The company's live account is dropped from our side, to be replaced by
 *  one made for someone else (only while nobody submitted details: the
 *  fresh row says so, and the statement checks again). The client's links
 *  stop. true: dropped (then retire the account at Stripe). */
async function dropLive(db: D1Database, companyId: string, row: StripeAccountRow, now: number): Promise<boolean> {
  const [gone] = await db.batch([
    db.prepare(`DELETE FROM stripe_account WHERE company_id = ? AND mode = 'live' AND account_id = ? AND details_submitted = 0 AND charges_enabled = 0`).bind(companyId, row.account_id),
    db.prepare(`DELETE FROM stripe_account_attempt WHERE company_id = ? AND mode = 'live'`).bind(companyId),
    db.prepare(`UPDATE stripe_setup_link SET revoked_at = ? WHERE company_id = ? AND revoked_at IS NULL`).bind(now, companyId)
  ]);
  return Number(gone?.meta?.changes) > 0;
}

/**
 * The founder sets up live payments in their own name (setupPayments
 * without for, the owner's onboarding route): read fresh, refused over a
 * client's form they opened or Stripe verified; a client's setup nobody
 * opened goes, and an account made for a client is replaced (retired at
 * Stripe) by one made for the founder. What to pass on: the replaced
 * account (the new one's idempotency key), or the refusal.
 */
export async function prepareOwnName(env: Env, companyId: string, now = Date.now()): Promise<{ replaces: string | null } | { error: string; status: number }> {
  const row = await freshLive(env, companyId);
  if (row && "error" in row) return row;
  const refusal = setupRefusal(row, null);
  if (refusal) return { error: refusal, status: 409 };
  if (!row) return { replaces: null };
  if (!row.created_for_email) {
    await dropClientSetup(env.DB, companyId, now);
    return { replaces: null };
  }
  if (!(await dropLive(env.DB, companyId, row, now))) return { error: "The payments account changed just now: try again.", status: 409 };
  const r = await retireAccount(env, row.account_id);
  console.log(JSON.stringify({ stripe: "account replaced", retired: r }));
  return { replaces: row.account_id };
}

/** A client's setup nobody opened yet stops (its fields and link), the
 *  account kept. Before migration 0073: nothing to drop. */
export async function dropClientSetup(db: D1Database, companyId: string, now = Date.now()): Promise<void> {
  await db
    .batch([
      db
        .prepare(
          `UPDATE stripe_account SET onboarding_for_email = NULL, onboarding_for_name = NULL, onboarding_invited_by = NULL
           WHERE company_id = ? AND mode = 'live' AND onboarded_by_email IS NULL AND onboarding_opened_at IS NULL`
        )
        .bind(companyId),
      db.prepare(`UPDATE stripe_setup_link SET revoked_at = ? WHERE company_id = ? AND revoked_at IS NULL`).bind(now, companyId)
    ])
    .catch((e) => {
      if (!clientColumnsMissing(e)) throw e;
    });
}

/** Migration 0073 is applied (its columns and table answer). */
async function clientSetupOn(db: D1Database): Promise<boolean> {
  try {
    await db.prepare(`SELECT created_for_email, onboarding_for_email, onboarded_by_email FROM stripe_account LIMIT 0`).all();
    await db.prepare(`SELECT token_hash FROM stripe_setup_link LIMIT 0`).all();
    return true;
  } catch (e) {
    if (clientColumnsMissing(e)) return false;
    throw e;
  }
}

/**
 * setupPayments for, approved by the owner: the checks (fresh from Stripe,
 * who may receive it, the caps), the live account made for this client
 * (one made for anyone else is replaced and retired), the row's client, a
 * new link (the one before revoked) and the email to the client. The link
 * itself is never in the answer: it is the client's.
 */
export async function startClientSetup(
  env: Env,
  companyId: string,
  o: { country?: string; email: string; name: string | null; invitedBy: { id: string; email: string; name: string | null; /** Their address is verified: answers go to it */ verified?: boolean }; origin: string },
  now = Date.now()
): Promise<{ emailed: boolean; to: string; expiresAt: string; replaced: boolean } | { error: string; status: number }> {
  if (!(await clientSetupOn(env.DB))) return { error: NOT_ON, status: 503 };
  const before = await freshLive(env, companyId);
  if (before && "error" in before) return before;
  const refusal = setupRefusal(before, o.email) || (await clientEmailRefusal(env.DB, companyId, o.email, o.invitedBy.email));
  if (refusal) return { error: refusal, status: 409 };
  const sentEver = await env.DB.prepare(`SELECT COUNT(*) AS n FROM stripe_setup_link WHERE email = ?`).bind(o.email).first<{ n: number }>();
  if (Number(sentEver?.n || 0) >= CLIENT_SETUP_PER_RECIPIENT) return { error: `${o.email} got ${CLIENT_SETUP_PER_RECIPIENT} payment set-up emails already: ask support.`, status: 429 };
  if (!(await reserveDailyLimit(env.DB, `payments_client:${companyId}`, CLIENT_SETUP_PER_DAY))) {
    return { error: `Limit: ${CLIENT_SETUP_PER_DAY} payment set-up emails a day per company. Try again tomorrow (UTC).`, status: 429 };
  }
  if (!(await reserveDailyLimit(env.DB, `payments_client_to:${(await sha256Hex(o.email)).slice(0, 32)}`, CLIENT_SETUP_PER_RECIPIENT_DAY))) {
    return { error: `Limit: ${CLIENT_SETUP_PER_RECIPIENT_DAY} payment set-up emails a day to ${o.email}. Try again tomorrow (UTC).`, status: 429 };
  }
  // An account made for anyone else (the founder's own, another client's)
  // is never reused: nobody's earlier entries become the client's
  let replaces: string | null = null;
  if (before && lower(before.created_for_email) !== o.email) {
    if (!(await dropLive(env.DB, companyId, before, now))) return { error: "The payments account changed just now: try again.", status: 409 };
    replaces = before.account_id;
  }
  const row = await ensureLiveAccount(env, companyId, { country: o.country, email: o.email, forEmail: o.email, replaces });
  if (replaces) console.log(JSON.stringify({ stripe: "account replaced", retired: await retireAccount(env, replaces) }));
  if ("error" in row) return row;
  const token = "opps_" + b64url(crypto.getRandomValues(new Uint8Array(32)));
  const at = new Date(now).toISOString();
  const expires = now + SETUP_LINK_DAYS * 86400_000;
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE stripe_account SET onboarding_for_email = ?1, onboarding_for_name = ?2, onboarding_invited_by = ?3,
         onboarding_opened_at = CASE WHEN lower(COALESCE(onboarding_for_email, '')) = ?1 THEN onboarding_opened_at END
       WHERE company_id = ?4 AND mode = 'live' AND lower(created_for_email) = ?1`
    ).bind(o.email, o.name, o.invitedBy.id, companyId),
    env.DB.prepare(`UPDATE stripe_setup_link SET revoked_at = ? WHERE company_id = ? AND revoked_at IS NULL`).bind(now, companyId),
    env.DB.prepare(`INSERT INTO stripe_setup_link (token_hash, company_id, email, created_at, expires_at) VALUES (?, ?, ?, ?, ?)`).bind(await hashOf(token), companyId, o.email, at, expires)
  ]);
  const c = await env.DB.prepare(`SELECT name FROM "company" WHERE id = ?`).bind(companyId).first<{ name: string }>();
  const company = c?.name || "the business";
  // (a name that could pass for an address or for us: their email instead)
  const by = personName(o.invitedBy.name);
  const who = by ? `${by} (${o.invitedBy.email})` : o.invitedBy.email;
  const short = by || o.invitedBy.email;
  const brand = await companyBrand(env.DB, companyId);
  const base = o.origin.replace(/\/$/, "");
  const url = base + PAYMENTS_SETUP_PATH + token;
  const first = (o.name || "").split(/\s+/)[0];
  const fee = feeTextNow(env);
  const emailed = await sendPlatformEmail(
    env.RESEND_API_KEY,
    {
      to: o.email,
      subject: `Set up payments for ${company}`,
      text: [
        `Hi${first ? ` ${first}` : ""},`,
        "",
        `${who} is building ${company} for you on OpenPolsia. For it to take payments from customers, Stripe verifies the business and its owner: you. You become the holder of its Stripe account, and payouts go to your bank account.`,
        "",
        `Until ${short} hands the business over to you, ${short} runs it: prices, refunds and the checkout on its website. OpenPolsia keeps a fee of ${fee}.`,
        "",
        `Stripe asks for your name, date of birth, address, phone, bank account and what the business sells (about 5 minutes, on Stripe's own pages). ${short} doesn't see these details.`,
        "",
        `Start here: ${url}`,
        "",
        `The link works ${SETUP_LINK_DAYS} days. How we handle your details: ${base}/privacy. Questions: ${o.invitedBy.verified ? `reply to this email to reach ${short}` : `ask ${short}`}. Don't know them? Ignore this email.`,
        "",
        `Sent by OpenPolsia for ${short}`
      ].join("\n"),
      look: {
        links: [
          { url, button: "Start here", full: true },
          { url: `${base}/privacy`, words: "How we handle your details" }
        ]
      },
      brand,
      // A letter from the one who builds it (PlatformEmail.sentFor), as a team invite
      sentFor: { name: by, email: o.invitedBy.email, verified: !!o.invitedBy.verified }
    },
    `payments-setup:${companyId}:${now}`
  ).catch(() => false);
  return { emailed, to: o.email, expiresAt: new Date(expires).toISOString(), replaced: !!replaces };
}

const pageOf = (title: string, line: string, status = 200, extra: Partial<Parameters<typeof teamPageHTML>[0]> = {}) =>
  new Response(teamPageHTML({ title, line, ...extra }), { status, headers: CONSENT_HEADERS });

const dueOf = (json: string | null | undefined): string[] => {
  try {
    const v = JSON.parse(json || "[]");
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};

/** GET and POST /payments-setup/<token>: the client's stable page. GET
 *  says what it is (and, back from Stripe with ?done=1, how it stands);
 *  its button (a same-origin POST, worker.ts) makes a fresh Stripe link
 *  and goes there. No sign-in: the link is what was emailed. */
export async function handlePaymentsSetupLink(request: Request, env: Env, url: URL, now = Date.now()): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") return pageOf("Not here", "Open the link in your browser.", 405);
  const token = url.pathname.slice(PAYMENTS_SETUP_PATH.length);
  if (!TOKEN.test(token)) return pageOf("Unknown link", "This link doesn't exist.", 404);
  const hash = await hashOf(token);
  type Row = {
    company_id: string;
    email: string;
    expires_at: number;
    revoked_at: number | null;
    name: string;
    account_id: string | null;
    details_submitted: number | null;
    requirements_due: string | null;
    updated_at: string | null;
    onboarding_for_email: string | null;
    created_for_email: string | null;
  };
  const row = await env.DB.prepare(
    `SELECT l.company_id, l.email, l.expires_at, l.revoked_at, c.name, a.account_id, a.details_submitted, a.requirements_due, a.updated_at, a.onboarding_for_email, a.created_for_email
     FROM stripe_setup_link l JOIN "company" c ON c.id = l.company_id LEFT JOIN stripe_account a ON a.company_id = l.company_id AND a.mode = 'live'
     WHERE l.token_hash = ?`
  )
    .bind(hash)
    .first<Row>()
    .catch(() => null);
  if (!row) return pageOf("Unknown link", "This link doesn't exist.", 404);
  const theirs = !!row.account_id && lower(row.onboarding_for_email) === row.email && lower(row.created_for_email) === row.email;
  if (row.revoked_at) {
    // Done, and Stripe needs nothing more: the link stopped on purpose
    if (theirs && row.details_submitted && !dueOf(row.requirements_due).length) {
      return pageOf(`Payments for ${row.name} are set up`, "Stripe has your details and pays out to your bank account. If Stripe needs more later, you get a new link.", 410);
    }
    return pageOf("A newer link was sent", "Use the link in the latest email, or ask whoever sent it to send it again.", 410);
  }
  if (row.expires_at <= now) return pageOf("Link expired", `It worked ${SETUP_LINK_DAYS} days. Ask whoever sent it to send it again.`, 410);
  if (!theirs) return pageOf("Not anymore", "This link isn't for these payments anymore. Ask whoever sent it.", 410);
  const self = url.origin + url.pathname;
  const clicks = () => reserveDailyLimit(env.DB, `payments_setup_click:${hash.slice(0, 24)}`, CLICKS_PER_DAY);
  if (request.method === "GET") {
    let submitted = !!row.details_submitted;
    let due = dueOf(row.requirements_due);
    // Back from Stripe: how it stands now (read again at most every 30
    // seconds per account, and counted with the clicks)
    if (url.searchParams.get("done") === "1" && now - (Date.parse(row.updated_at || "") || 0) >= REFRESH_EVERY_MS && (await clicks())) {
      const fresh = await refreshAccount(env, row.company_id, "live").catch(() => null);
      if (fresh) {
        submitted = !!fresh.details_submitted;
        due = dueOf(fresh.requirements_due);
      }
    }
    if (submitted && !due.length) {
      return pageOf(`Payments for ${row.name} are set up`, `Stripe has your details. It pays out to your bank account and emails you at ${row.email} if it needs anything.`, 200, {
        button: { label: "Update your details with Stripe", action: url.pathname }
      });
    }
    return pageOf(`Set up payments for ${row.name}`, `Stripe verifies the business and its owner, you: you become the holder of its Stripe account, and payouts go to your bank account. About 5 minutes.`, 200, {
      points: [
        "On Stripe's own pages: your name, date of birth, address, phone, bank account and what the business sells.",
        "Whoever invited you doesn't see these details. Until they hand the business over to you, they run it: prices, refunds and the checkout.",
        `The payments account is in your name, with your email (${row.email}).`,
        ...(submitted ? ["Stripe needs a few more details."] : [])
      ],
      button: { label: "Continue with Stripe", action: url.pathname }
    });
  }
  if (!(await clicks())) return pageOf("Try again tomorrow", "This link was used many times today.", 429);
  // The client opened Stripe: from now on the form is theirs (setupRefusal)
  await env.DB.prepare(`UPDATE stripe_account SET onboarding_opened_at = COALESCE(onboarding_opened_at, ?) WHERE company_id = ? AND mode = 'live' AND account_id = ? AND lower(onboarding_for_email) = ?`)
    .bind(new Date(now).toISOString(), row.company_id, row.account_id, row.email)
    .run();
  try {
    const link = await onboardingLink(env, row.account_id!, { returnUrl: `${self}?done=1`, refreshUrl: self });
    return Response.redirect(link, 303);
  } catch (e) {
    console.error("payments setup link failed", String((e as Error)?.message || e).slice(0, 200));
    return pageOf("Stripe isn't available", "Stripe didn't answer just now. Try again in a minute.", 503);
  }
}
