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
//   company has proven (domain-proof.ts). The pair belongs to one company: the
//   assertion names no company, so the pair must. Nobody can take another
//   company's pair first without having that company's domain.
// - The domain is asked for again outside (DNS, Cloudflare) at the confirm and
//   about daily (checkTrusts). A clear no suspends the trust and its tokens at
//   once; nobody answering keeps it PROOF_KEEPS_HOURS after the last yes. A
//   holder who no longer has the domain loses the pair to who does.
// - It holds while it isn't off or suspended, whoever set it still owns the
//   company (a handover turns it off: mcp-members.ts afterTransfer) and what
//   we keep still says the domain is the company's: all asked on every call
//   (autoConnectHolds).
// - EMA_FROM says from when, EMA_COMPANIES for which companies.
// - People join as a member, never more; who left or was removed stays out
//   (team_block) until an admin lets them back in or invites them.
import { getDomain } from "tldts";
import { liveGrant, revokeGrant, type Grant } from "../mcp/grants";
import { isSharing } from "../capabilities/payments/stripe-sharing";
import { isSharedMailDomain, sendPlatformEmail } from "../capabilities/email/mail";
import { recordAudit } from "./audit";
import { companyBrand } from "./brand";
import { reserveDailyLimit } from "./caps";
import { attestText, customerDataSince } from "./customer-data";
import { KEPT_PROOF_SQL, proofNow } from "./domain-proof";
import { b64url, sha256Hex } from "./encode";
import { accessSql, deleteMember, withMembers } from "./members";
import type { Env } from "./types";

export type AutoConnectEnv = Pick<Env, "DB" | "EMA_FROM" | "EMA_COMPANIES">;
/** The grant's client_id of a connection by auto-connect (mcp/auto-connect.ts) */
export const AUTO_CLIENT_ID = "claude-auto-connect";
export const isAutoGrant = (grant: { client_id: string }) => grant.client_id === AUTO_CLIENT_ID;

/** Which companies may use it (EMA_COMPANIES): "*" all, else these ids */
const allowed = (env: Pick<Env, "EMA_COMPANIES">): "*" | string[] => {
  const ids = String(env.EMA_COMPANIES || "").split(",").map((s) => s.trim()).filter(Boolean);
  return ids.includes("*") ? "*" : ids;
};
/** On at all: from EMA_FROM (ISO time, UTC; unset, empty or not a time: off),
 *  for at least one company */
export function autoConnectOn(env: Pick<Env, "EMA_FROM" | "EMA_COMPANIES">, now = Date.now()): boolean {
  const from = Date.parse(String(env.EMA_FROM || "").trim());
  return Number.isFinite(from) && now >= from && allowed(env).length > 0;
}
/** ... for this company */
export const autoConnectFor = (env: Pick<Env, "EMA_FROM" | "EMA_COMPANIES">, companyId: string): boolean => autoConnectOn(env) && (allowed(env) === "*" || allowed(env).includes(companyId));
/** ... for everyone (the docs say how only then) */
export const autoConnectForAll = (env: Pick<Env, "EMA_FROM" | "EMA_COMPANIES">): boolean => autoConnectOn(env) && allowed(env) === "*";
/** ... for a company this person is in (then their AI's team tool has it) */
export async function autoConnectForUser(env: AutoConnectEnv, userId: string): Promise<boolean> {
  if (!autoConnectOn(env)) return false;
  const ids = allowed(env);
  if (ids === "*") return true;
  const some = ids.slice(0, 50);
  return !!(await env.DB.prepare(`SELECT 1 AS x FROM "company" c WHERE c.id IN (${some.map((_, i) => `?${i + 2}`).join(", ")}) AND ${accessSql("?1")} LIMIT 1`).bind(userId, ...some).first().catch(() => null));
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

/** Does what we keep say the company has this domain (domain-proof.ts)? */
export async function isProven(db: D1Database, companyId: string, domain: string): Promise<boolean> {
  if (domainProblem(domain)) return false;
  return !!(await db.prepare(`SELECT 1 AS x WHERE ${KEPT_PROOF_SQL("?1", "?2")}`).bind(companyId, domain).first());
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
        WHERE ${KEPT_PROOF_SQL("?1", "n.d")} ORDER BY 1 LIMIT 50`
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

/** Nobody could say whether the domain is still the company's: kept this long
 *  after the last yes */
export const PROOF_KEEPS_HOURS = 72;
/** Asked again after this long (the cron runs every 15 minutes) */
const PROOF_AGAIN_MS = 20 * 3600_000;
/** ... and after this long when nobody could say */
const PROOF_RETRY_MS = 3600_000;
/** Suspended this long: off */
const SUSPENDED_MAX_MS = 30 * 86400_000;
/** Live checks a company's asks may cost a day */
const ASKS_PER_DAY = 60;

/** SQL: trust t is on, and set by who owns company c now */
const HELD = `t.off_at IS NULL AND c.user_id = t.set_by`;
/** SQL: ... and the domain was the company's at the last check outside, not too long ago */
const FRESH = `t.proof_failed_at IS NULL AND t.proof_ok_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-${PROOF_KEEPS_HOURS} hours')`;

/** Why it can't be turned on, or the values as they count. Asks the domain's
 *  DNS now. Before the confirm link is given and again at the confirm. */
export async function checkTrust(env: Env, companyId: string, v: { issuer: unknown; domain: unknown }): Promise<{ issuer: string; domain: string } | { error: string }> {
  const db = env.DB;
  const issuer = cleanIssuer(v.issuer);
  if (!issuer) return { error: "Paste the Issuer URL exactly as Claude shows it: https://identity.anthropic.com/issuers/…" };
  const domain = cleanDomain(v.domain);
  const problem = domainProblem(domain);
  if (problem) return { error: problem };
  if (!(await isProven(db, companyId, domain))) return { error: `${domain} isn't proven to be this company's yet: connect the domain itself, or set up email on it, first.` };
  if (await isSharing(db, companyId)) return { error: "This company takes payments through its owner's own Stripe account: nobody can join while it does." };
  if (!(await reserveDailyLimit(db, `ema_ask:${companyId}`, ASKS_PER_DAY))) return { error: "Too many tries today. Try again tomorrow (UTC)." };
  const now = await proofNow(env, companyId, domain);
  if (now === "no") return { error: `${domain} was connected here before, but its DNS doesn't show that now: put the records back (the domain's or its email's), then try again.` };
  if (now === "unknown") return { error: `We couldn't check ${domain} right now. Try again in a few minutes.` };
  const other = await holderOf(env, companyId, issuer, domain);
  if (other.is === "held") return { error: "Another company here already lets this Claude organisation in for that domain. Turn it off there first, or ask support." };
  if (other.is === "unsure") return { error: "Another company here has this Claude organisation and domain, and we couldn't check right now whether the domain is still theirs. Try again in an hour." };
  return { issuer, domain };
}

interface Holder {
  id: string;
  company_id: string;
  set_by: string;
  owner: string | null;
  failed: string | null;
}
/** Another company's row for this pair, and whether it still has a right to
 *  it: its owner set it, and the domain is theirs now */
async function holderOf(env: Env, companyId: string, issuer: string, domain: string): Promise<{ is: "none" } | { is: "held" | "unsure" | "lost"; row: Holder }> {
  const row = await env.DB.prepare(`SELECT t.id, t.company_id, t.set_by, t.proof_failed_at AS failed, c.user_id AS owner FROM claude_org_trust t LEFT JOIN "company" c ON c.id = t.company_id WHERE t.issuer = ? AND t.domain = ? AND t.off_at IS NULL AND t.company_id != ?`)
    .bind(issuer, domain, companyId)
    .first<Holder>();
  if (!row) return { is: "none" };
  if (row.owner !== row.set_by) return { is: "lost", row };
  const p = await proofNow(env, row.company_id, domain);
  return { is: p === "yes" ? "held" : p === "no" || row.failed ? "lost" : "unsure", row };
}

/** The owner confirmed it (approvals.ts: their session, the passkey check and
 *  the owner checked): on from now. The same pair again renews attested. */
export async function setTrust(
  env: Env,
  o: { companyId: string; companyName: string; owner: { id: string; email: string | null }; issuer: unknown; domain: unknown; attested: boolean },
  now = Date.now()
): Promise<{ ok: true; text: string } | { ok: false; text: string }> {
  const db = env.DB;
  if (!autoConnectFor(env, o.companyId)) return { ok: false, text: "This isn't available for this company now. Nothing was done." };
  const v = await checkTrust(env, o.companyId, o);
  if ("error" in v) return { ok: false, text: `Nothing was done: ${v.error}` };
  if ((await customerDataSince(db, o.companyId)) && !o.attested) return { ok: false, text: `Nothing was done: ${o.companyName} holds customer data, so it needs your word about the data processing agreement.` };
  const at = new Date(now).toISOString();
  // A pair left behind (a deleted company, one that changed owner) or whose
  // holder no longer has the domain is free; the holder hears of it
  const other = await holderOf(env, o.companyId, v.issuer, v.domain);
  if (other.is === "held" || other.is === "unsure") return { ok: false, text: "Nothing was done: another company took this Claude organisation and domain just now." };
  if (other.is === "lost") {
    await endTrust(db, other.row.id, "taken", at);
    if (other.row.owner === other.row.set_by) await tellHolder(env, other.row.company_id, v.domain, "taken", `taken:${other.row.id}`);
  }
  // This company's own, set by an owner before: ended too
  await db.prepare(`UPDATE claude_org_trust SET off_at = ?1, off_by = 'ended' WHERE issuer = ?2 AND domain = ?3 AND company_id = ?4 AND set_by != ?5 AND off_at IS NULL`).bind(at, v.issuer, v.domain, o.companyId, o.owner.id).run();
  const id = "cot_" + b64url(crypto.getRandomValues(new Uint8Array(12)));
  const done = await db
    .prepare(
      `INSERT INTO claude_org_trust (id, company_id, issuer, domain, set_by, created_at, attested_at, proof_ok_at, proof_checked_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?6, ?6 WHERE EXISTS (SELECT 1 FROM "company" WHERE id = ?2 AND user_id = ?5)
       ON CONFLICT (issuer, domain) WHERE off_at IS NULL DO UPDATE SET attested_at = COALESCE(excluded.attested_at, attested_at), proof_ok_at = excluded.proof_ok_at, proof_checked_at = excluded.proof_checked_at, proof_failed_at = NULL
         WHERE company_id = excluded.company_id AND set_by = excluded.set_by
       RETURNING id`
    )
    .bind(id, o.companyId, v.issuer, v.domain, o.owner.id, at, o.attested ? at : null)
    .first<{ id: string }>();
  if (!done) return { ok: false, text: "Nothing was done: another company took this Claude organisation and domain just now, or this company isn't yours any more." };
  await recordAudit(db, { companyId: o.companyId, kind: "user", actorId: o.owner.id, label: o.owner.email, via: "page", action: "autoConnect.on", detail: JSON.stringify({ claudeOrganisation: v.issuer, domain: v.domain, ...(o.attested ? { confirmed: attestText(o.companyName) } : {}) }) });
  return { ok: true, text: `People at ${v.domain} in your Claude organisation now join ${o.companyName} as members by themselves.` };
}

/** One trust ends (not by its people): its connections too */
async function endTrust(db: D1Database, id: string, why: "taken" | "suspended" | "handover", at: string): Promise<void> {
  const r = await db.prepare(`UPDATE claude_org_trust SET off_at = ?1, off_by = ?2 WHERE id = ?3 AND off_at IS NULL RETURNING company_id, issuer, domain`).bind(at, why, id).first<{ company_id: string; issuer: string; domain: string }>();
  if (!r) return;
  await endGrants(db, `trust_id = ?`, id);
  await recordAudit(db, { companyId: r.company_id, kind: "system", action: "autoConnect.off", detail: JSON.stringify({ claudeOrganisation: r.issuer, domain: r.domain, why }) });
}

/** The company changed owner (mcp-members.ts afterTransfer): what the old one
 *  let in is off for good, also when it comes back to them. */
export async function endTrustsOnHandover(db: D1Database, companyId: string, now = Date.now()): Promise<void> {
  const { results } = await db.prepare(`SELECT id FROM claude_org_trust WHERE company_id = ? AND off_at IS NULL`).bind(companyId).all<{ id: string }>().catch((e) => {
    if (isMissing(e)) return { results: [] as { id: string }[] };
    throw e;
  });
  for (const t of results ?? []) await endTrust(db, t.id, "handover", new Date(now).toISOString());
}

/** The owner hears that their Claude team can't come in by this domain */
async function tellHolder(env: Env, companyId: string, domain: string, what: "suspended" | "taken", key: string): Promise<void> {
  try {
    const f = await env.DB.prepare(`SELECT u.email, c.name FROM "company" c JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`).bind(companyId).first<{ email: string | null; name: string }>();
    if (!f?.email || !env.RESEND_API_KEY) return;
    const brand = await companyBrand(env.DB, companyId);
    const text = [
      what === "suspended"
        ? `${domain} no longer shows that it is ${f.name}'s: the record we asked for isn't in its DNS any more. So nobody comes in through your Claude organisation by that domain now, and the access given that way stopped.`
        : `Another company here proved that ${domain} is theirs, and it wasn't ${f.name}'s any more. So nobody comes into ${f.name} through your Claude organisation by that domain, and the access given that way stopped.`,
      "",
      what === "suspended" ? `Still yours? Put the record back: https://${brand.siteDomain}/dashboard/${encodeURIComponent(companyId)}/domain?app=site. It goes on by itself within a day.` : "Is this wrong? Reply to this email.",
      "",
      brand.name
    ].join("\n");
    await sendPlatformEmail(env.RESEND_API_KEY, { to: f.email, brand, textIsData: true, subject: `Your Claude team can't come in by ${domain} now`, text }, `auto-connect-${key}`);
  } catch (e) {
    console.error("auto-connect: owner not told", String((e as Error)?.message || e).slice(0, 120));
  }
}

/** The 15-minute cron: each trust's domain asked for outside again, about
 *  daily. no: suspended at once, its owner told once; yes: on (again);
 *  nobody could say: tried again in an hour, on until PROOF_KEEPS_HOURS after
 *  the last yes (FRESH). Suspended for 30 days: off. */
export async function checkTrusts(env: Env, now = Date.now()): Promise<{ asked: number; suspended: number }> {
  const out = { asked: 0, suspended: 0 };
  if (!autoConnectOn(env)) return out;
  const iso = (ms: number) => new Date(ms).toISOString();
  const { results } = await env.DB.prepare(
    `SELECT t.id, t.company_id, t.domain, t.proof_failed_at FROM claude_org_trust t JOIN "company" c ON c.id = t.company_id
      WHERE ${HELD} AND (t.proof_checked_at < ?1 OR (t.proof_checked_at < ?2 AND t.proof_failed_at IS NULL AND t.proof_ok_at < t.proof_checked_at)) ORDER BY t.proof_checked_at LIMIT 40`
  )
    .bind(iso(now - PROOF_AGAIN_MS), iso(now - PROOF_RETRY_MS))
    .all<{ id: string; company_id: string; domain: string; proof_failed_at: string | null }>();
  for (const t of results ?? []) {
    const p = domainProblem(t.domain) ? "no" : await proofNow(env, t.company_id, t.domain);
    out.asked++;
    const at = iso(now);
    if (p === "yes") await env.DB.prepare(`UPDATE claude_org_trust SET proof_ok_at = ?1, proof_checked_at = ?1, proof_failed_at = NULL WHERE id = ?2`).bind(at, t.id).run();
    else if (p === "unknown") await env.DB.prepare(`UPDATE claude_org_trust SET proof_checked_at = ?1 WHERE id = ?2`).bind(at, t.id).run();
    else {
      const first = await env.DB.prepare(`UPDATE claude_org_trust SET proof_checked_at = ?1, proof_failed_at = ?1 WHERE id = ?2 AND proof_failed_at IS NULL RETURNING id`).bind(at, t.id).first();
      if (first) {
        out.suspended++;
        await recordAudit(env.DB, { companyId: t.company_id, kind: "system", action: "autoConnect.suspended", detail: JSON.stringify({ domain: t.domain }) });
        await tellHolder(env, t.company_id, t.domain, "suspended", `suspended:${t.id}:${at}`);
      } else if (t.proof_failed_at && Date.parse(t.proof_failed_at) < now - SUSPENDED_MAX_MS) await endTrust(env.DB, t.id, "suspended", at);
      else await env.DB.prepare(`UPDATE claude_org_trust SET proof_checked_at = ?1 WHERE id = ?2`).bind(at, t.id).run();
    }
  }
  return out;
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

export type TrustOf = Trust & { name: string; slug: string; suspended: boolean };
/** The trusts of this issuer, of companies that may use it (none: nobody here
 *  knows it). suspended: nobody comes in by it now. */
export async function trustsOf(env: AutoConnectEnv, issuer: string): Promise<TrustOf[]> {
  const { results } = await env.DB.prepare(
    `SELECT t.id, t.company_id, t.issuer, t.domain, t.set_by, t.created_at, t.attested_at, c.name, c.slug, (${FRESH} AND ${KEPT_PROOF_SQL("t.company_id", "t.domain")}) AS good
       FROM claude_org_trust t JOIN "company" c ON c.id = t.company_id WHERE t.issuer = ? AND ${HELD} LIMIT 500`
  )
    .bind(issuer)
    .all<Trust & { name: string; slug: string; good: number }>();
  return (results ?? []).filter((t) => autoConnectFor(env, t.company_id)).map(({ good, ...t }) => ({ ...t, suspended: !good || !!domainProblem(t.domain) }));
}

/** May this connection by auto-connect be used now: it is on for the company,
 *  the trust stands, the person is still in the company, and the domain of
 *  their address is still proven for it. One query, on every call, and where
 *  a link it made is used (usableGrant). */
export async function autoConnectHolds(env: AutoConnectEnv, grant: { id: string; user_id: string; company_id: string | null }): Promise<boolean> {
  if (!grant.company_id || !autoConnectFor(env, grant.company_id)) return false;
  const r = await env.DB.prepare(
    `SELECT t.domain, u.email FROM claude_org_person p JOIN claude_org_trust t ON t.id = p.trust_id JOIN "company" c ON c.id = t.company_id JOIN "user" u ON u.id = p.user_id
      WHERE p.grant_id = ?1 AND p.user_id = ?2 AND t.company_id = ?3 AND ${HELD} AND ${FRESH}
        AND (c.user_id = ?2 OR EXISTS (SELECT 1 FROM company_member m WHERE m.company_id = c.id AND m.user_id = ?2))
        AND ${KEPT_PROOF_SQL("t.company_id", "t.domain")} LIMIT 1`
  )
    .bind(grant.id, grant.user_id, grant.company_id)
    .first<{ domain: string; email: string | null }>();
  return !!r && String(r.email || "").toLowerCase().endsWith("@" + r.domain) && !domainProblem(r.domain);
}

/** grants.ts liveGrant for what a connection left behind (an upload, secret,
 *  file or social link, a confirm link): one by auto-connect only while it
 *  still holds, as on every MCP request. */
export async function usableGrant(env: AutoConnectEnv, grantId: string): Promise<Grant | null> {
  const g = await liveGrant(env.DB, grantId);
  return g && isAutoGrant(g) && !(await autoConnectHolds(env, g)) ? null : g;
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
  trusts: { id: string; issuer: string; domain: string; since: string; /** false: suspended, the domain isn't shown to be the company's */ proven: boolean }[];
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
      .prepare(`SELECT t.id, t.issuer, t.domain, t.created_at AS since, (${FRESH} AND ${KEPT_PROOF_SQL("t.company_id", "t.domain")}) AS proven FROM claude_org_trust t JOIN "company" c ON c.id = t.company_id WHERE t.company_id = ? AND ${HELD} ORDER BY t.created_at`)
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
/** Is its trust on and its person in the company, whatever the domain says now */
const stillTheirs = async (db: D1Database, g: { id: string; user_id: string; company_id: string | null }): Promise<boolean> =>
  !!(await db
    .prepare(
      `SELECT 1 AS x FROM claude_org_person p JOIN claude_org_trust t ON t.id = p.trust_id JOIN "company" c ON c.id = t.company_id WHERE p.grant_id = ?1 AND t.company_id = ?3 AND ${HELD}
         AND (c.user_id = ?2 OR EXISTS (SELECT 1 FROM company_member m WHERE m.company_id = c.id AND m.user_id = ?2))`
    )
    .bind(g.id, g.user_id, g.company_id)
    .first());
/** The daily cron: expired assertion ids, and the connections that no longer
 *  hold (their calls are refused already) or weren't used for 30 days. */
export async function pruneAutoConnect(env: AutoConnectEnv, now = Date.now()): Promise<void> {
  const db = env.DB;
  try {
    await db.prepare(`DELETE FROM claude_org_jti WHERE expires_at < ?`).bind(now).run();
    const { results } = await db
      .prepare(`SELECT g.id, g.user_id, g.company_id, p.last_at FROM claude_org_person p JOIN mcp_grant g ON g.id = p.grant_id AND g.revoked_at IS NULL ORDER BY p.last_at LIMIT 2000`)
      .all<{ id: string; user_id: string; company_id: string | null; last_at: string }>();
    // (while it is off, or only suspended, they wait: every call is refused)
    for (const g of results ?? []) if (Date.parse(g.last_at) < now - IDLE_MS || (g.company_id && autoConnectFor(env, g.company_id) && !(await stillTheirs(db, g)))) await revokeGrant(db, g.id);
  } catch (e) {
    if (!isMissing(e)) throw e;
  }
}
