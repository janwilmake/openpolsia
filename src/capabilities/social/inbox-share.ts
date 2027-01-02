// Members' own (personal) accounts in a company's social inbox (Jan, 2 January
// 2027). An account belongs to its person (personal.ts); its comments,
// mentions and messages come into a company's inbox per account and company:
//
// - Alone in the company: on by itself. More people: off, until the person
//   turns it on (shareNudge asks). Somebody joins a company of one: what was
//   on stays on (keepShares, right before they join), and whoever invites
//   hears before what the new person will read (sharedLine).
// - The choice is a social_inbox row (the company, the account's key):
//   enabled 1 or 0; no row: as above. Only the account's person sets it
//   (setShares: /account, connectSocial share). Off, or out of the company:
//   what was read goes from that company's inbox.
// - Read once however many companies have it: the place read up to is a row
//   with the person's scope as company (inbox.ts pollOne), and what comes is
//   stored in each company that has it on then. X's price of it is the
//   person's (x-costs.ts).
// - An answer from it is sent only on its person's own yes (inbox.ts).
//   Posting from it isn't this switch's: personal.ts.
// - Open to everyone since terms version 2027-02-01-m, whose privacy page says
//   it; PERSONAL_INBOX_COMPANIES "none" closes it.
import type { Env } from "../../platform/types";
import { recordAudit, recordGrantAudit } from "../../platform/audit";
import { calendarLine, keepCalendars } from "../calendar/calendar-share";
import { USABLE_SCOPES, personalScope, userOfScope } from "./personal";
import { NETWORK_LABEL, accountLabel, type AccountRow, type SocialNetwork } from "./social";
import { forgetSocialAccountData, queueSocialForgets } from "./social-retention";
import { xSharePriceLine } from "./x-price";

/** The networks a person's own account is read on (the poll's; their DMs on
 *  X aren't: no such permission is asked) */
export const SHARE_NETWORKS = ["x", "bluesky", "mastodon"] as const;
const NETS = SHARE_NETWORKS.map((n) => `'${n}'`).join(", ");

/** The companies it is open for: undefined none ("none"), null every one (unset), else a JSON list */
function openFor(env: Partial<Env> | undefined): string | null | undefined {
  const v = env?.PERSONAL_INBOX_COMPANIES?.trim();
  if (v === "none") return undefined;
  return !v || v === "all" ? null : JSON.stringify(v.split(",").map((s) => s.trim()).filter(Boolean));
}
/** Whether the offer to share is made for this network now */
export const sharingOpen = (env: Partial<Env> | undefined, network: string) => openFor(env) !== undefined && (SHARE_NETWORKS as readonly string[]).includes(network);
const OPEN = (g: string) => `(${g} IS NULL OR c.id IN (SELECT value FROM json_each(${g})))`;
const OTHERS = `EXISTS (SELECT 1 FROM company_member om WHERE om.company_id = c.id)`;
/** Account a is of somebody in company c */
const THEIR_OWN = `a.owner_kind = 'user' AND a.network IN (${NETS}) AND a.company_id IN ${USABLE_SCOPES("c.id")}`;
/** ... and can be in its inbox: the company hasn't connected the same one itself */
const CAN = `${THEIR_OWN}
  AND NOT EXISTS (SELECT 1 FROM social_account own WHERE own.company_id = c.id AND own.network = a.network AND own.account_id = a.account_id)`;
/** ... and is now (i: its social_inbox row there) */
const ON = `COALESCE(i.enabled, CASE WHEN ${OTHERS} THEN 0 ELSE 1 END) = 1
  AND NOT EXISTS (SELECT 1 FROM social_inbox off WHERE off.company_id = c.id AND off.account_key = '*' AND off.enabled = 0)`;
/** The companies of user u */
const THEIRS = (u: string) => `(SELECT id FROM "company" WHERE user_id = ${u} UNION SELECT company_id FROM company_member WHERE user_id = ${u})`;

export interface Share {
  company: string;
  companyName: string;
  account: AccountRow;
  on: boolean;
  /** The person chose it (else it is as it starts) */
  chosen: boolean;
  /** Other people are in the company */
  others: boolean;
}

/** Each of a person's accounts in each company they are in, or all of one
 *  company's people's. [] while closed. Throws when D1 does: "off" and "not
 *  known" aren't the same to who stores or deletes. every: also where it is
 *  closed or the company's own account goes first (to turn it off there). */
async function readShares(env: Partial<Env> | undefined, who: { userId: string } | { companyId: string }, key?: string, every = false): Promise<Share[]> {
  const gate = every ? null : openFor(env);
  if (gate === undefined || !env?.DB) return [];
  const user = "userId" in who;
  const { results } = await env.DB.prepare(
    `SELECT a.*, c.id AS used_in, u.name AS user_name, u.email AS user_email, c.name AS share_company, i.enabled AS share_set, ${OTHERS} AS share_others, (${ON}) AS share_on
         FROM "company" c JOIN social_account a ON ${every ? THEIR_OWN : CAN} JOIN "user" u ON a.company_id = 'user:' || u.id
         LEFT JOIN social_inbox i ON i.company_id = c.id AND i.account_key = a.account_key
        WHERE ${user ? `c.id IN ${THEIRS("?1")} AND a.company_id = 'user:' || ?1` : "c.id = ?1"} AND (?2 IS NULL OR a.account_key = ?2) AND ${OPEN("?3")}
        ORDER BY c.created_at, a.network, a.rowid`
    )
      .bind(user ? who.userId : who.companyId, key ?? null, gate)
      .all<AccountRow & { share_company: string; share_set: number | null; share_others: number; share_on: number }>();
  return (results || []).map(({ share_company, share_set, share_others, share_on, ...account }) => ({
    company: String(account.used_in),
    companyName: share_company,
    account: account as AccountRow,
    on: !!share_on,
    chosen: share_set !== null,
    others: !!share_others
  }));
}
/** The same to show: [] when it can't be read (also before the migrations it needs) */
export const sharesOf = (env: Partial<Env> | undefined, who: { userId: string } | { companyId: string }, key?: string): Promise<Share[]> =>
  readShares(env, who, key).catch((e) => (console.error("shared accounts not read", String((e as Error)?.message || e).slice(0, 160)), []));

/** The personal accounts in this company's inbox now */
export const sharedAccounts = async (env: Partial<Env> | undefined, companyId: string): Promise<AccountRow[]> => (await sharesOf(env, { companyId })).filter((s) => s.on).map((s) => s.account);

/** The companies whose inbox has this personal account now. Throws when it can't be read. */
export const sharedWith = async (env: Env, row: Pick<AccountRow, "company_id" | "account_key">): Promise<string[]> => {
  const user = userOfScope(row.company_id);
  return user ? (await readShares(env, { userId: user }, row.account_key)).filter((s) => s.on).map((s) => s.company) : [];
};

/** For the poll (inbox.ts): the personal accounts at least one company has on, with how far each was read */
export async function sharedToPoll<T>(env: Env, networks: string[]): Promise<T[]> {
  const gate = openFor(env);
  if (gate === undefined) return [];
  const { results } = await env.DB.prepare(
    `SELECT a.*, p.cursor AS inbox_cursor, p.polled_at AS inbox_polled_at FROM social_account a
       LEFT JOIN social_inbox p ON p.company_id = a.company_id AND p.account_key = a.account_key
      WHERE a.owner_kind = 'user' AND a.network IN (SELECT value FROM json_each(?1)) AND COALESCE(a.last_error, '') != 'reconnect'
        AND EXISTS (SELECT 1 FROM "company" c LEFT JOIN social_inbox i ON i.company_id = c.id AND i.account_key = a.account_key
          WHERE c.id IN ${THEIRS("substr(a.company_id, 6)")} AND ${CAN} AND ${ON} AND ${OPEN("?2")})
      ORDER BY COALESCE(p.polled_at, 0) ASC LIMIT 500`
  )
    .bind(JSON.stringify(networks), gate)
    .all<T>();
  return results || [];
}

/** The person's choice, on their accounts (one network's, one account's, or
 *  all) in one company or every one they are in. Off: what came from it goes
 *  from that inbox, also where it is closed again. On where no company had
 *  it: read from the last day on, not from when it was last on. grantId:
 *  through their AI. What it changed: each account there, as it is now. */
export async function setShares(env: Env, user: { id: string; email?: string | null }, pick: { company?: string; network?: string; key?: string }, on: boolean, via: string, grantId?: string): Promise<Share[]> {
  const all = await readShares(env, { userId: user.id }, pick.key, !on);
  const mine = all.filter((s) => (!pick.company || s.company === pick.company) && (!pick.network || s.account.network === pick.network));
  if (!mine.length) return [];
  const now = Date.now();
  const read = new Set(all.filter((s) => s.on).map((s) => s.account.account_key));
  const fresh = on ? [...new Set(mine.map((s) => s.account.account_key))].filter((k) => !read.has(k)) : [];
  await env.DB.batch([
    ...fresh.map((k) => env.DB.prepare(`UPDATE social_inbox SET cursor = NULL, polled_at = NULL WHERE company_id = ? AND account_key = ?`).bind(personalScope(user.id), k)),
    ...mine.map((s) =>
      env.DB.prepare(
        `INSERT INTO social_inbox (company_id, account_key, network, enabled, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(company_id, account_key) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at`
      ).bind(s.company, s.account.account_key, s.account.network, on ? 1 : 0, now)
    )
  ]);
  for (const s of mine) {
    const entry = { companyId: s.company, via, action: on ? "socials.inbox.on" : "socials.inbox.off", detail: `${s.account.network}:${s.account.account_key}` };
    await (grantId ? recordGrantAudit(env.DB, grantId, entry) : recordAudit(env.DB, { ...entry, kind: "user", actorId: user.id, label: user.email ?? null, signedIn: "website" }));
  }
  if (!on) {
    // Written down first: the cron does what the loop doesn't reach
    // (social-retention.ts). Without the network: its messages only, not the numbers of posts
    for (const key of new Set(mine.map((s) => s.account.account_key))) await queueSocialForgets(env.DB, mine.filter((s) => s.account.account_key === key).map((s) => s.company), { accountKey: key });
    for (const s of mine) await forgetSocialAccountData(env, s.company, { accountKey: s.account.account_key });
  }
  return mine.map((s) => ({ ...s, on, chosen: true }));
}

/** Right before somebody joins: in a company of one, what is on by itself
 *  stays on (their calendar too: calendar-share.ts). Tried twice, never
 *  throws: without it, it is off. */
export async function keepShares(env: Partial<Env>, companyId: string): Promise<void> {
  if (env.DB) await keepCalendars(env.DB, companyId);
  const gate = openFor(env);
  if (gate === undefined || !env.DB) return;
  const db = env.DB;
  const keep = () => db.prepare(
    `INSERT INTO social_inbox (company_id, account_key, network, enabled, updated_at)
     SELECT c.id, a.account_key, a.network, 1, ?2 FROM "company" c JOIN social_account a ON ${CAN} WHERE c.id = ?1 AND NOT ${OTHERS} AND ${OPEN("?3")}
     ON CONFLICT(company_id, account_key) DO NOTHING`
  )
    .bind(companyId, Date.now(), gate)
    .run();
  await keep()
    .catch(keep)
    .catch((e) => console.error("shared accounts not kept", String((e as Error)?.message || e).slice(0, 160)));
}

/** An account with its handle, without whose it is */
export const ownLabel = (a: AccountRow): string => accountLabel({ ...a, owner_kind: "founder" }, false);
const named = (rows: Share[], userId: string, mine: string) =>
  [...new Map(rows.map((s) => [s.account.account_key, s.account.company_id === personalScope(userId) ? `${mine} own ${ownLabel(s.account)}` : accountLabel(s.account, false, true)])).values()].join(", ");

/** Who joins will read these people's messages: for whoever invites. Null: none. */
export async function sharedNow(env: Partial<Env> | undefined, companyId: string, userId: string, mine = "your"): Promise<{ names: string; mine: boolean } | null> {
  const on = (await sharesOf(env, { companyId })).filter((s) => s.on);
  return on.length ? { names: named(on, userId, mine), mine: on.some((s) => s.account.company_id === personalScope(userId)) } : null;
}
/** ... said to their AI, with the invite's answer; also whose calendar they will see */
export async function sharedLine(env: Partial<Env> | undefined, companyId: string, userId: string, origin: string): Promise<Record<string, string>> {
  const [now, calendars] = await Promise.all([sharedNow(env, companyId, userId, "their"), calendarLine(env?.DB, companyId, userId, origin)]);
  if (!now) return calendars;
  return {
    ...calendars,
    sharedAccounts: `Tell the person this now: whoever joins can read the comments and messages of the personal accounts in this company's inbox: ${now.names}.${
      now.mine ? ` It stays on. Offer to turn their own off before the person joins: connectSocial with network and share "stop" where you have share, else they do it on ${origin}/account#socials.` : ""
    }`
  };
}

/** A company with other people, where the person didn't choose yet: what to ask them. untold: not asked before (funnel_event socials_share) */
export async function shareNudge(env: Partial<Env> | undefined, userId: string, companyId: string): Promise<Share[]> {
  const open = (await sharesOf(env, { userId })).filter((s) => s.company === companyId && s.others && !s.chosen && !s.on);
  if (!open.length || !env?.DB) return [];
  const told = await env.DB.prepare(`SELECT last_at FROM funnel_event WHERE user_id = ? AND kind = 'socials_share' AND feature = ?`).bind(userId, companyId).first<{ last_at: string }>().catch(() => null);
  return told ? open.filter((s) => String((s.account as unknown as { connected_at: string }).connected_at) > told.last_at) : open;
}
/** What it costs them, when an X account is among these */
const xLine = (rows: Share[]) => (rows.some((s) => s.account.network === "x") ? ` ${xSharePriceLine()}` : "");
export const nudgeLine = (rows: Share[]): string =>
  `Ask the person once, in one sentence: share the comments and messages of their own ${[...new Set(rows.map((s) => NETWORK_LABEL[s.account.network as SocialNetwork]))].join(" and ")} with "${rows[0].companyName}", so its inbox has them? Everyone in it, and their AIs, can read them then; an answer still needs the person's own yes, as an admin or the owner there.${xLine(rows)} Yes: connectSocial with network and share "here" ("everywhere": all their companies). No: share "stop", and it isn't asked again.`;

/** connectSocial share */
export async function shareAct(env: Env | undefined, x: { userId?: string; email?: string | null; grantId?: string; companyId: string; network: SocialNetwork; account?: string; share: "here" | "everywhere" | "stop" | "stopEverywhere" }): Promise<Record<string, unknown>> {
  if (!env || !x.userId) return { error: "Only for somebody signed in with their own connection." };
  if (!(SHARE_NETWORKS as readonly string[]).includes(x.network)) return { error: `Comments and messages of a personal ${NETWORK_LABEL[x.network]} account can't be read here: only X, Bluesky and Mastodon. Posting from it works in every company they are in.` };
  const on = x.share === "here" || x.share === "everywhere";
  const all = x.share === "everywhere" || x.share === "stopEverywhere";
  const key = x.account ? x.account.slice(x.account.indexOf(":") + 1) : undefined;
  const out = await setShares(env, { id: x.userId, email: x.email }, { network: x.network, key, ...(all ? {} : { company: x.companyId }) }, on, "connectSocial", x.grantId);
  if (!out.length) return { error: openFor(env) === undefined ? "Reading people's own accounts in a company's inbox isn't open yet." : `No ${NETWORK_LABEL[x.network]} account of the person's own to share here: connect it first (connectSocial with personal true). One the company has connected itself goes by the company's own switch.` };
  return {
    shared: on,
    accounts: [...new Set(out.map((s) => `${s.account.network}:${s.account.account_key}`))],
    companies: [...new Set(out.map((s) => s.companyName))],
    note: on
      ? `New comments, mentions and messages come into these companies' inboxes within the hour. Everyone in them, and their AIs, can read them; an answer goes out only on the person's own yes, as an admin or the owner there.${xLine(out)}`
      : "Nothing new comes in there, and what came from it is removed. Posts from it are as before."
  };
}
