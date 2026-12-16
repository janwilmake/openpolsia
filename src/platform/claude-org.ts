// "Let your Claude team in automatically": a company's owner trusts their
// Claude organisation for the people of one of the company's own domains
// (migration 0162, env EMA_FROM). Claude then signs, for each colleague, who
// they are (mcp/auto-connect.ts checks that and gives the access token); here
// is what the owner allowed and who may come in by it.
//
// The rules (threat model: research/claude-auto-connect.md):
// - Only the owner turns it on or widens it, with a passkey check made for it
//   alone (confirmations.ts kind team); the owner or an admin turns it off, at
//   once.
// - A trust is one Claude organisation (its issuer URL) and one domain the
//   company has proven (PROVEN_SQL). The pair belongs to one company: the
//   assertion names no company, so the pair must. Nobody can take another
//   company's pair first without proving that company's domain.
// - It holds while it isn't off, whoever set it still owns the company (a
//   handover ends it) and the domain is still proven: all asked on every call
//   (autoConnectHolds).
// - People join as a member, never more; who left or was removed stays out
//   (team_block) until an admin lets them back in or invites them.
import { getDomain } from "tldts";
import { revokeGrant } from "../mcp/grants";
import { isSharing } from "../capabilities/payments/stripe-sharing";
import { isSharedMailDomain } from "../capabilities/email/mail";
import { recordAudit } from "./audit";
import { attestText, customerDataSince } from "./customer-data";
import { b64url, sha256Hex } from "./encode";
import { deleteMember, withMembers } from "./members";
import type { Env } from "./types";

/** On from EMA_FROM (ISO time, UTC); unset, empty or not a time: off */
export function autoConnectOn(env: Pick<Env, "EMA_FROM">, now = Date.now()): boolean {
  const from = Date.parse(String(env.EMA_FROM || "").trim());
  return Number.isFinite(from) && now >= from;
}

// ---------- The Claude organisation and the domain ----------

/** Who may sign assertions: Claude, for its organisations. Not a customer's
 *  own identity provider (its admin can put any address in email). */
export const ISSUER_HOSTS: ReadonlySet<string> = new Set(["identity.anthropic.com"]);

/** A Claude organisation's issuer URL, exactly as Claude shows and signs it
 *  (https://identity.anthropic.com/issuers/<id>), or null. Organisations
 *  differ only in the path, so nothing is tidied up but the spaces around it. */
export function cleanIssuer(v: unknown): string | null {
  const s = typeof v === "string" ? v.trim() : "";
  const m = s.length <= 300 ? s.match(/^https:\/\/([a-z0-9.-]+)\/issuers\/[A-Za-z0-9._~-]{1,200}$/) : null;
  try {
    return m && ISSUER_HOSTS.has(m[1]) && new URL(s).href === s ? s : null;
  } catch {
    return null;
  }
}
/** An organisation, short enough for a line */
export const issuerShort = (issuer: string) => issuer.slice(issuer.lastIndexOf("/") + 1).slice(0, 40);

/** Mailbox providers anyone can have an address at. No company can prove
 *  them either; a second lock. */
const PUBLIC_MAIL = new Set(
  ("gmail.com googlemail.com outlook.com outlook.nl hotmail.com hotmail.nl hotmail.co.uk live.com live.nl msn.com passport.com yahoo.com yahoo.co.uk ymail.com rocketmail.com icloud.com me.com mac.com " +
    "aol.com proton.me protonmail.com protonmail.ch pm.me gmx.com gmx.net gmx.de web.de t-online.de freenet.de mail.com mail.ru yandex.com yandex.ru inbox.ru bk.ru list.ru qq.com 163.com 126.com sina.com naver.com daum.net " +
    "zoho.com zohomail.com tutanota.com tuta.io tuta.com fastmail.com fastmail.fm hey.com hushmail.com duck.com ziggo.nl kpnmail.nl kpnplanet.nl planet.nl home.nl xs4all.nl upcmail.nl telenet.be skynet.be proximus.be " +
    "orange.fr free.fr laposte.net wanadoo.fr sfr.fr libero.it virgilio.it tiscali.it terra.com.br uol.com.br bol.com.br comcast.net verizon.net att.net sbcglobal.net cox.net btinternet.com sky.com rediffmail.com").split(" ")
);
export const isPublicMail = (domain: string): boolean => PUBLIC_MAIL.has(domain);

/** A domain a company could be for: a registrable one (not shop.example.com,
 *  not co.uk), nobody's mailbox provider, not the platform's. */
export function domainProblem(domain: string): string | null {
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain) || domain.length > 190) return "Give the domain of your people's addresses, e.g. example.com.";
  if (isPublicMail(domain)) return `Anyone can have an address at ${domain}: only a domain of your own.`;
  if (isSharedMailDomain(domain)) return "That domain is the platform's: only a domain of your own.";
  if (getDomain(domain, { allowPrivateDomains: true }) !== domain) return "Give the domain itself, e.g. example.com, not a part of it.";
  return null;
}
export const cleanDomain = (v: unknown): string => (typeof v === "string" ? v.trim().toLowerCase().replace(/^@/, "").replace(/\.$/, "") : "");

/** SQL: company c has proven domain d itself, by DNS:
 *  - email on it is verified (its own DKIM keys are in its DNS),
 *  - it was bought here by this company,
 *  - its TXT record, or Connect with Cloudflare, proved the zone, or
 *  - the domain itself (not www or another name in it) is live on one of the
 *    company's apps. An address's verified_at alone proves nothing: one nobody
 *    had before gets it at once (domains.ts needsOwnershipProof). */
const PROVEN_SQL = (c: string, d: string) => `(
  EXISTS (SELECT 1 FROM mail_domain x WHERE x.domain = ${d} AND x.company_id = ${c} AND x.status = 'verified')
  OR EXISTS (SELECT 1 FROM domain_registration x WHERE x.domain = ${d} AND x.company_id = ${c} AND x.state = 'registered' AND x.sandbox = 0 AND x.imported_at IS NULL)
  OR EXISTS (SELECT 1 FROM domain_wildcard x WHERE x.zone = ${d} AND x.company_id = ${c} AND x.verified_at IS NOT NULL AND x.proof IN ('txt', 'cloudflare'))
  OR EXISTS (SELECT 1 FROM custom_domain x WHERE x.hostname = ${d} AND x.company_id = ${c} AND x.verified_at IS NOT NULL AND x.active_at IS NOT NULL AND x.added_by IS NULL AND x.lapse_emailed_at IS NULL)
  OR EXISTS (SELECT 1 FROM domain_alias x WHERE x.hostname = ${d} AND x.company_id = ${c} AND x.verified_at IS NOT NULL AND x.active_at IS NOT NULL AND x.status = 'active'))`;

export async function isProven(db: D1Database, companyId: string, domain: string): Promise<boolean> {
  if (domainProblem(domain)) return false;
  return !!(await db.prepare(`SELECT 1 AS x WHERE ${PROVEN_SQL("?1", "?2")}`).bind(companyId, domain).first());
}

/** The company's proven domains, to pick from */
export async function provenDomains(db: D1Database, companyId: string): Promise<string[]> {
  // (five, the most D1 takes in one UNION)
  const { results } = await db
    .prepare(
      `SELECT n.d AS domain FROM (
         SELECT domain AS d FROM mail_domain WHERE company_id = ?1 UNION SELECT domain FROM domain_registration WHERE company_id = ?1
         UNION SELECT zone FROM domain_wildcard WHERE company_id = ?1 UNION SELECT hostname FROM custom_domain WHERE company_id = ?1
         UNION SELECT hostname FROM domain_alias WHERE company_id = ?1) n
        WHERE ${PROVEN_SQL("?1", "n.d")} ORDER BY 1 LIMIT 50`
    )
    .bind(companyId)
    .all<{ domain: string }>();
  return (results ?? []).map((r) => r.domain).filter((d) => !domainProblem(d));
}

// ---------- What the owner allowed ----------

export interface Trust {
  id: string;
  company_id: string;
  issuer: string;
  domain: string;
  set_by: string;
  created_at: string;
  attested_at: string | null;
}
export const isMissing = (e: unknown) => /no such (table|column)/i.test(String((e as Error)?.message ?? e));

/** SQL: trust t still stands: on, and set by who owns company c now */
const STANDS = `t.off_at IS NULL AND c.user_id = t.set_by`;

/** Why it can't be turned on, or the values as they count. Asked before the
 *  confirm link is given and again at the confirm. */
export async function checkTrust(db: D1Database, companyId: string, v: { issuer: unknown; domain: unknown }): Promise<{ issuer: string; domain: string } | { error: string }> {
  const issuer = cleanIssuer(v.issuer);
  if (!issuer) return { error: "Paste the Issuer URL exactly as Claude shows it: https://identity.anthropic.com/issuers/…" };
  const domain = cleanDomain(v.domain);
  const problem = domainProblem(domain);
  if (problem) return { error: problem };
  if (!(await isProven(db, companyId, domain))) return { error: `${domain} isn't proven to be this company's yet: connect the domain itself, or set up email on it, first.` };
  if (await isSharing(db, companyId)) return { error: "This company takes payments through its owner's own Stripe account: nobody can join while it does." };
  if (await takenByOther(db, companyId, issuer, domain)) return { error: "Another company here already lets this Claude organisation in for that domain. Turn it off there first." };
  return { issuer, domain };
}
const takenByOther = (db: D1Database, companyId: string, issuer: string, domain: string) =>
  db.prepare(`SELECT 1 AS x FROM claude_org_trust t JOIN "company" c ON c.id = t.company_id WHERE t.issuer = ? AND t.domain = ? AND t.company_id != ? AND ${STANDS}`).bind(issuer, domain, companyId).first();

/** The owner confirmed it (approvals.ts: their session, the passkey check and
 *  the owner checked): on from now. The same pair again renews attested. */
export async function setTrust(
  env: Pick<Env, "DB">,
  o: { companyId: string; companyName: string; owner: { id: string; email: string | null }; issuer: unknown; domain: unknown; attested: boolean },
  now = Date.now()
): Promise<{ ok: true; text: string } | { ok: false; text: string }> {
  const db = env.DB;
  const v = await checkTrust(db, o.companyId, o);
  if ("error" in v) return { ok: false, text: `Nothing was done: ${v.error}` };
  if ((await customerDataSince(db, o.companyId)) && !o.attested) return { ok: false, text: `Nothing was done: ${o.companyName} holds customer data, so it needs your word about the data processing agreement.` };
  const at = new Date(now).toISOString();
  // A pair a deleted company, or one that changed owner, left behind is free
  await db
    .prepare(`UPDATE claude_org_trust SET off_at = ?1, off_by = 'ended' WHERE issuer = ?2 AND domain = ?3 AND off_at IS NULL AND NOT EXISTS (SELECT 1 FROM "company" c WHERE c.id = claude_org_trust.company_id AND c.user_id = claude_org_trust.set_by)`)
    .bind(at, v.issuer, v.domain)
    .run();
  const id = "cot_" + b64url(crypto.getRandomValues(new Uint8Array(12)));
  const done = await db
    .prepare(
      `INSERT INTO claude_org_trust (id, company_id, issuer, domain, set_by, created_at, attested_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 WHERE EXISTS (SELECT 1 FROM "company" WHERE id = ?2 AND user_id = ?5)
       ON CONFLICT (issuer, domain) WHERE off_at IS NULL DO UPDATE SET attested_at = COALESCE(excluded.attested_at, attested_at) WHERE company_id = excluded.company_id AND set_by = excluded.set_by
       RETURNING id`
    )
    .bind(id, o.companyId, v.issuer, v.domain, o.owner.id, at, o.attested ? at : null)
    .first<{ id: string }>();
  if (!done) return { ok: false, text: "Nothing was done: another company took this Claude organisation and domain just now, or this company isn't yours any more." };
  await recordAudit(db, { companyId: o.companyId, kind: "user", actorId: o.owner.id, label: o.owner.email, via: "page", action: "autoConnect.on", detail: JSON.stringify({ claudeOrganisation: v.issuer, domain: v.domain, ...(o.attested ? { confirmed: attestText(o.companyName) } : {}) }) });
  return { ok: true, text: `People at ${v.domain} in your Claude organisation now join ${o.companyName} as members by themselves.` };
}

/** Off at once (the owner or an admin: the caller checked), one or all of the
 *  company's: the access tokens given through it stop. Who joined stays in the
 *  team. How many connections ended. */
export async function turnOffTrust(
  env: Pick<Env, "DB">,
  companyId: string,
  by: { id: string; email: string | null; via: string },
  which: { id?: string; issuer?: string; domain?: string } = {},
  now = Date.now()
): Promise<{ off: { issuer: string; domain: string }[]; ended: number }> {
  const db = env.DB;
  const { results } = await db
    .prepare(`UPDATE claude_org_trust SET off_at = ?1, off_by = ?2 WHERE company_id = ?3 AND off_at IS NULL AND (?4 IS NULL OR id = ?4) AND (?5 IS NULL OR issuer = ?5) AND (?6 IS NULL OR domain = ?6) RETURNING id, issuer, domain`)
    .bind(new Date(now).toISOString(), by.id, companyId, which.id ?? null, which.issuer ?? null, which.domain ?? null)
    .all<{ id: string; issuer: string; domain: string }>();
  const off = results ?? [];
  let ended = 0;
  for (const t of off) {
    ended += await endGrants(db, `trust_id = ?`, t.id);
    await recordAudit(db, { companyId, kind: "user", actorId: by.id, label: by.email, via: by.via, action: "autoConnect.off", detail: JSON.stringify({ claudeOrganisation: t.issuer, domain: t.domain }) });
  }
  return { off: off.map(({ issuer, domain }) => ({ issuer, domain })), ended };
}

/** The connections of these people by auto-connect: revoked (a failure only
 *  leaves the row: every call asks autoConnectHolds anyway) */
async function endGrants(db: D1Database, where: string, ...args: string[]): Promise<number> {
  const { results } = await db.prepare(`SELECT grant_id FROM claude_org_person WHERE grant_id IS NOT NULL AND ${where}`).bind(...args).all<{ grant_id: string }>();
  let n = 0;
  for (const r of results ?? []) if (await revokeGrant(db, r.grant_id).catch((e) => (console.error("auto-connect: grant not revoked", String(e).slice(0, 120)), false))) n++;
  return n;
}

/** The trusts of this issuer that stand now (none: nobody here knows it) */
export async function trustsOf(db: D1Database, issuer: string): Promise<(Trust & { name: string; slug: string })[]> {
  const { results } = await db
    .prepare(`SELECT t.id, t.company_id, t.issuer, t.domain, t.set_by, t.created_at, t.attested_at, c.name, c.slug FROM claude_org_trust t JOIN "company" c ON c.id = t.company_id WHERE t.issuer = ? AND ${STANDS} LIMIT 500`)
    .bind(issuer)
    .all<Trust & { name: string; slug: string }>();
  return results ?? [];
}

/** May this connection be used now: its trust stands, the person is still in
 *  the company, and the domain of their address is still proven for it. One
 *  query, on every call. */
export async function autoConnectHolds(db: D1Database, grant: { id: string; user_id: string; company_id: string | null }): Promise<boolean> {
  if (!grant.company_id) return false;
  const r = await db
    .prepare(
      `SELECT t.domain, u.email FROM claude_org_person p JOIN claude_org_trust t ON t.id = p.trust_id JOIN "company" c ON c.id = t.company_id JOIN "user" u ON u.id = p.user_id
        WHERE p.grant_id = ?1 AND p.user_id = ?2 AND t.company_id = ?3 AND ${STANDS}
          AND (c.user_id = ?2 OR EXISTS (SELECT 1 FROM company_member m WHERE m.company_id = c.id AND m.user_id = ?2))
          AND ${PROVEN_SQL("t.company_id", "t.domain")} LIMIT 1`
    )
    .bind(grant.id, grant.user_id, grant.company_id)
    .first<{ domain: string; email: string | null }>();
  return !!r && String(r.email || "").toLowerCase().endsWith("@" + r.domain) && !domainProblem(r.domain);
}

// ---------- Who left or was removed ----------

/** An address as the block knows it: without a +tag, so bob+2@ is bob@ */
const personKey = (email: string): string => {
  const e = email.trim().toLowerCase();
  const at = e.lastIndexOf("@");
  return e.slice(0, at).split("+")[0] + e.slice(at);
};
const hashedKey = async (companyId: string, key: string) => "sha256:" + (await sha256Hex(`team-block:${companyId}:${key}`));
/** The two ways a person can be in team_block */
export async function blockKeys(companyId: string, email: string): Promise<[string, string]> {
  const key = personKey(email);
  return [key, await hashedKey(companyId, key)];
}
export async function isBlocked(db: D1Database, companyId: string, email: string): Promise<boolean> {
  return !!(await db.prepare(`SELECT 1 AS x FROM team_block WHERE company_id = ? AND person IN (?, ?)`).bind(companyId, ...(await blockKeys(companyId, email))).first());
}

/** Take someone out of the team (members.ts deleteMember; everyone who does
 *  it goes through here: members-test): auto-connect doesn't bring them back
 *  by themselves, and the connection it gave ends. hidden: their account is
 *  being deleted, so only a hash of the address stays. */
export async function removeFromTeam(db: D1Database, companyId: string, userId: string, o: { hidden?: boolean } = {}): Promise<boolean> {
  try {
    const u = await db.prepare(`SELECT email FROM "user" WHERE id = ?`).bind(userId).first<{ email: string | null }>();
    if (u?.email) {
      const [key, hash] = await blockKeys(companyId, u.email);
      // Before they are out: they can't come back in between
      await db.prepare(`INSERT OR IGNORE INTO team_block (company_id, person, at) SELECT ?1, ?2, ?3 WHERE EXISTS (SELECT 1 FROM company_member WHERE company_id = ?1 AND user_id = ?4)`).bind(companyId, o.hidden ? hash : key, new Date().toISOString(), userId).run();
    }
  } catch (e) {
    if (!isMissing(e)) throw e;
  }
  const gone = await deleteMember(db, companyId, userId);
  await endGrants(db, `company_id = ? AND user_id = ?`, companyId, userId).catch((e) => {
    if (!isMissing(e)) console.error("auto-connect: connections of who left not ended", String(e).slice(0, 120));
  });
  return gone;
}

/** The owner or an admin lets them back in (the caller checked): the next time
 *  they use Claude they join again, as a member. true: they were blocked. */
export async function letBackIn(db: D1Database, companyId: string, email: string, by: { id: string; email: string | null; via: string }): Promise<boolean> {
  const r = await db.prepare(`DELETE FROM team_block WHERE company_id = ? AND person IN (?, ?)`).bind(companyId, ...(await blockKeys(companyId, email))).run();
  const was = Number(r.meta?.changes) > 0;
  if (was) await recordAudit(db, { companyId, kind: "user", actorId: by.id, label: by.email, via: by.via, action: "autoConnect.letBackIn", detail: JSON.stringify({ email: personKey(email) }) });
  return was;
}

/** An account was deleted: its address goes from the blocks, the block stays */
export async function forgetPerson(db: D1Database, userId: string, email: string): Promise<void> {
  try {
    const key = personKey(email);
    const { results } = await db.prepare(`SELECT company_id FROM team_block WHERE person = ?`).bind(key).all<{ company_id: string }>();
    for (const r of results ?? []) await db.prepare(`UPDATE OR REPLACE team_block SET person = ? WHERE company_id = ? AND person = ?`).bind(await hashedKey(r.company_id, key), r.company_id, key).run();
    await db.prepare(`DELETE FROM claude_org_person WHERE user_id = ?`).bind(userId).run();
  } catch (e) {
    if (!isMissing(e)) throw e;
  }
}

// ---------- The company page and the tool ----------

export interface AutoConnectView {
  trusts: { id: string; issuer: string; domain: string; since: string; proven: boolean }[];
  /** Who joined by it and is still in the team */
  joined: { email: string; since: string }[];
  /** Who left or was removed (without a deleted account's) */
  blocked: string[];
  /** Proven domains to choose from */
  domains: string[];
}
/** null: before migration 0162 */
export async function autoConnectView(db: D1Database, companyId: string): Promise<AutoConnectView | null> {
  try {
    const trusts = await db
      .prepare(`SELECT t.id, t.issuer, t.domain, t.created_at AS since, ${PROVEN_SQL("t.company_id", "t.domain")} AS proven FROM claude_org_trust t JOIN "company" c ON c.id = t.company_id WHERE t.company_id = ? AND ${STANDS} ORDER BY t.created_at`)
      .bind(companyId)
      .all<{ id: string; issuer: string; domain: string; since: string; proven: number }>();
    const joined = await withMembers(
      async () =>
        (
          await db
            .prepare(`SELECT u.email, MIN(p.first_at) AS since FROM claude_org_person p JOIN company_member m ON m.company_id = p.company_id AND m.user_id = p.user_id JOIN "user" u ON u.id = p.user_id WHERE p.company_id = ? AND p.joined = 1 GROUP BY u.id ORDER BY since DESC LIMIT 200`)
            .bind(companyId)
            .all<{ email: string; since: string }>()
        ).results ?? [],
      () => []
    );
    const blocked = await db
      .prepare(`SELECT person FROM team_block WHERE company_id = ?1 AND person NOT LIKE 'sha256:%' AND person NOT IN (SELECT lower(u.email) FROM company_member m JOIN "user" u ON u.id = m.user_id WHERE m.company_id = ?1) ORDER BY at DESC LIMIT 100`)
      .bind(companyId)
      .all<{ person: string }>();
    return { trusts: (trusts.results ?? []).map((t) => ({ ...t, proven: !!t.proven })), joined, blocked: (blocked.results ?? []).map((b) => b.person), domains: await provenDomains(db, companyId) };
  } catch (e) {
    if (isMissing(e)) return null;
    throw e;
  }
}

// ---------- Cleaning up ----------

/** The company is gone for good (companies.ts) */
export async function forgetAutoConnect(db: D1Database, companyId: string): Promise<void> {
  for (const t of ["claude_org_trust", "claude_org_person", "team_block"])
    await db
      .prepare(`DELETE FROM ${t} WHERE company_id = ?`)
      .bind(companyId)
      .run()
      .catch((e) => {
        if (!isMissing(e)) throw e;
      });
}

/** A connection nobody used for this long ends (Claude makes a new one) */
const IDLE_MS = 30 * 86400_000;
/** The daily cron: expired assertion ids, and the connections that no longer
 *  hold (their calls are refused already) or weren't used for 30 days. */
export async function pruneAutoConnect(db: D1Database, now = Date.now()): Promise<void> {
  try {
    await db.prepare(`DELETE FROM claude_org_jti WHERE expires_at < ?`).bind(now).run();
    const { results } = await db
      .prepare(`SELECT g.id, g.user_id, g.company_id, p.last_at FROM claude_org_person p JOIN mcp_grant g ON g.id = p.grant_id AND g.revoked_at IS NULL ORDER BY p.last_at LIMIT 2000`)
      .all<{ id: string; user_id: string; company_id: string | null; last_at: string }>();
    for (const g of results ?? []) if (Date.parse(g.last_at) < now - IDLE_MS || !(await autoConnectHolds(db, g))) await revokeGrant(db, g.id);
  } catch (e) {
    if (!isMissing(e)) throw e;
  }
}
