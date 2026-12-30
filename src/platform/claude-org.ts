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
// - A trust is one Claude organisation (its issuer URL) and one domain. The
//   pair belongs to one company: the assertion names no company, so the pair
//   must.
// - Every confirm needs a new code in the domain's DNS (domain-proof.ts), seen
//   there at that moment: what we knew of the domain before doesn't count. The
//   newest code seen wins the pair; an older holder's trust ends and its owner
//   is told. So a former owner can't keep or take it from who has the domain.
// - The record stays: it is asked for about daily (checkTrusts). Gone, or
//   nobody could say for PROOF_KEEPS_HOURS: suspended at once, tokens too, and
//   never on again by itself, only by a new confirm with a new code. Not seen
//   that long because we didn't look: nobody comes in, until a look that sees it.
// - It holds while it isn't off or suspended and whoever set it still owns the
//   company (a handover turns it off: mcp-members.ts afterTransfer): asked on
//   every call (autoConnectHolds).
// - EMA_FROM says from when, EMA_COMPANIES for which companies.
// - People join as a member, never more; who left or was removed stays out
//   (team_block) until an admin lets them back in or invites them.
import { getDomain } from "tldts";
import { AUTO_CLIENT_ID } from "../mcp/client-ids";
import { companyPath } from "./company-path";
import { liveGrant, revokeGrant, type Grant } from "../mcp/grants";
import { isSharing } from "../capabilities/payments/stripe-sharing";
import { isSharedMailDomain, sendPlatformEmail } from "../capabilities/email/mail";
import { recordAudit, type SignIn } from "./audit";
import { companyBrand } from "./brand";
import { reserveDailyLimit } from "./caps";
import { attestationMissing } from "./attest-check";
import { ATTEST_ACTION, customerDataSince, orgAttestText } from "./customer-data";
import { CODE_MS, codeInDns, dropCode, newCode, putCode, type DomainCode } from "./domain-proof";
import { b64url, sha256Hex } from "./encode";
import { accessSql, deleteMember, withMembers } from "./members";
import { blockKeys, hashedKey, isBlocked, isMissing, PERSON_SQL, personKey } from "./team-block";
import type { Env } from "./types";

export type AutoConnectEnv = Pick<Env, "DB" | "EMA_FROM" | "EMA_COMPANIES">;
export { blockKeys, isBlocked, isMissing, PERSON_SQL };
/** The grant's client_id of a connection by auto-connect (mcp/auto-connect.ts) */
export { AUTO_CLIENT_ID };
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
/** ... for a company this person is in, or one of theirs still has it on, so it
 *  can always be turned off (then their AI's team tool has it) */
export async function autoConnectForUser(env: AutoConnectEnv, userId: string): Promise<boolean> {
  const ids = autoConnectOn(env) ? allowed(env) : [];
  if (ids === "*") return true;
  const some = ids.slice(0, 50);
  return !!(await env.DB.prepare(`SELECT 1 AS x FROM "company" c WHERE (c.id IN (${some.map((_, i) => `?${i + 2}`).join(", ")}) OR EXISTS (SELECT 1 FROM claude_org_trust t WHERE t.company_id = c.id AND t.off_at IS NULL)) AND ${accessSql("?1")} LIMIT 1`).bind(userId, ...some).first().catch(() => null));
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

/** The company's domains here, to suggest one (any other may be typed: the
 *  code decides) */
export async function knownDomains(db: D1Database, companyId: string): Promise<string[]> {
  // (five, the most D1 takes in one UNION)
  const { results } = await db
    .prepare(
      `SELECT domain AS d FROM mail_domain WHERE company_id = ?1 AND status != 'failed' UNION SELECT domain FROM domain_registration WHERE company_id = ?1 AND state = 'registered' AND sandbox = 0
       UNION SELECT zone FROM domain_wildcard WHERE company_id = ?1 UNION SELECT hostname FROM custom_domain WHERE company_id = ?1 AND added_by IS NULL
       UNION SELECT hostname FROM domain_alias WHERE company_id = ?1 LIMIT 100`
    )
    .bind(companyId)
    .all<{ d: string }>();
  const names = (results ?? []).map((r) => getDomain(String(r.d), { allowPrivateDomains: true }) || "");
  return [...new Set(names)].filter((d) => d && !domainProblem(d)).sort();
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

/** Nobody could say whether the code is still in the domain's DNS: on this
 *  long after the last yes, then suspended */
export const PROOF_KEEPS_HOURS = 72;
const PROOF_KEEPS_MS = PROOF_KEEPS_HOURS * 3600_000;
/** Asked again after this long (the cron runs every 15 minutes) */
const PROOF_AGAIN_MS = 20 * 3600_000;
/** ... and after this long when nobody could say */
const PROOF_RETRY_MS = 3600_000;
/** Suspended this long: off */
const SUSPENDED_MAX_MS = 30 * 86400_000;
/** New codes a company may ask for a day, and looks at its DNS */
const CODES_PER_DAY = 20;
const LOOKS_PER_DAY = 100;
/** Organisations and domains a company may have on */
export const TRUSTS_MAX = 5;
/** ... an owner, over all their companies */
export const OWNER_TRUSTS_MAX = 25;
/** ... and organisations on one domain, whoever's (we can't ask whether an
 *  issuer exists, so one domain could name any number). Full: the newest code
 *  makes room, as for a pair, so who has the domain now is never kept out by
 *  who had it before (roomOn). */
export const DOMAIN_TRUSTS_MAX = 10;

/** SQL: trust t is on, and set by who owns company c now */
const HELD = `t.off_at IS NULL AND c.user_id = t.set_by`;
/** SQL: ... and its code was in the domain's DNS at the last look, not too long ago */
const FRESH = `t.proof_failed_at IS NULL AND t.proof_ok_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-${PROOF_KEEPS_HOURS} hours')`;

/** Why it can't be turned on, or the values as they count (nothing asked
 *  outside). Before the confirm link is given and again at the confirm. */
export async function checkTrust(db: D1Database, companyId: string, v: { issuer: unknown; domain: unknown }): Promise<{ issuer: string; domain: string } | { error: string }> {
  const issuer = cleanIssuer(v.issuer);
  if (!issuer) return { error: "Paste the Issuer URL exactly as Claude shows it: https://identity.anthropic.com/issuers/…" };
  const domain = cleanDomain(v.domain);
  const problem = domainProblem(domain);
  if (problem) return { error: problem };
  if (await isSharing(db, companyId)) return { error: "This company's payments run on its owner's own Stripe account: nobody can join until it has its own (setupPayments with own)." };
  const n = await db.prepare(`SELECT COUNT(*) AS n FROM claude_org_trust WHERE company_id = ? AND off_at IS NULL AND NOT (issuer = ? AND domain = ?)`).bind(companyId, issuer, domain).first<{ n: number }>();
  if (Number(n?.n) >= TRUSTS_MAX) return { error: `At most ${TRUSTS_MAX} for one company: turn one off first.` };
  const own = await db
    .prepare(`SELECT COUNT(*) AS n, SUM(t.domain = ?3) AS here FROM claude_org_trust t JOIN "company" c ON c.id = t.company_id WHERE ${HELD} AND t.set_by = (SELECT user_id FROM "company" WHERE id = ?1) AND NOT (t.issuer = ?2 AND t.domain = ?3)`)
    .bind(companyId, issuer, domain)
    .first<{ n: number; here: number | null }>();
  if (Number(own?.n) >= OWNER_TRUSTS_MAX) return { error: `At most ${OWNER_TRUSTS_MAX} for all your companies together: turn one off first.` };
  if (Number(own?.here) >= DOMAIN_TRUSTS_MAX) return { error: `At most ${DOMAIN_TRUSTS_MAX} Claude organisations for ${domain}: turn one off first.` };
  return { issuer, domain };
}

/** Room for one more organisation on this domain: the others' trusts that end
 *  for it (none while it isn't full), or null: no room. Only who isn't this
 *  owner: suspended ones first, then the oldest code, and never a good one
 *  with a newer code than this. */
async function roomOn(db: D1Database, ownerId: string, issuer: string, domain: string, codeAt: number): Promise<{ id: string; company_id: string }[] | null> {
  const { results } = await db
    .prepare(`SELECT t.id, t.company_id, t.set_by, t.code_at, (${FRESH}) AS good FROM claude_org_trust t JOIN "company" c ON c.id = t.company_id WHERE t.domain = ? AND t.issuer != ? AND ${HELD} ORDER BY good, t.code_at`)
    .bind(domain, issuer)
    .all<Holder>();
  const over = (results ?? []).length - DOMAIN_TRUSTS_MAX + 1;
  if (over <= 0) return [];
  const others = results!.filter((t) => t.set_by !== ownerId && (!t.good || Number(t.code_at) < codeAt));
  return others.length < over ? null : others.slice(0, over);
}

/** The code for a new ask: the one its pending ask has, while that still has
 *  time, else a new one (in our own DNS at once, where that is ours). */
export async function codeFor(env: Env, companyId: string, domain: string, had: DomainCode | null, now = Date.now()): Promise<DomainCode | { error: string }> {
  if (had && had.at > now - CODE_MS + 3600_000) return had;
  if (!(await reserveDailyLimit(env.DB, `ema_code:${companyId}`, CODES_PER_DAY))) return { error: "Too many tries today. Try again tomorrow (UTC)." };
  if (had) await dropCode(env, had.ours);
  const c = newCode(now);
  return { ...c, ours: await putCode(env, companyId, domain, c) };
}

/** Is the ask's code good now: null, or why not (nothing is used up) */
export async function codeProblem(env: Env, companyId: string, domain: string, c: DomainCode | null, now = Date.now()): Promise<string | null> {
  if (!c || !(c.at > now - CODE_MS)) return "This code ran out (they work 24 hours): start again on the company's page, or ask your AI again.";
  if (!(await reserveDailyLimit(env.DB, `ema_look:${companyId}`, LOOKS_PER_DAY))) return "Too many tries today. Try again tomorrow (UTC).";
  const p = await codeInDns(domain, c);
  if (p === "yes") return null;
  return p === "no" ? `We don't see the record at ${c.name}.${domain} yet. DNS can take a few minutes: try again then.` : `We couldn't look at ${domain}'s DNS right now. Try again in a few minutes.`;
}

interface Holder {
  id: string;
  company_id: string;
  set_by: string;
  code_at: number;
  good: number;
}

/** The owner confirmed it (approvals.ts: their session, the passkey check and
 *  the owner checked): on from now, if the code is in the domain's DNS now.
 *  The same pair again: the new code and tick count. */
export async function setTrust(
  env: Env,
  o: { companyId: string; companyName: string; owner: { id: string; email: string | null }; issuer: unknown; domain: unknown; code: DomainCode | null; attested: boolean },
  now = Date.now()
): Promise<{ ok: true; text: string } | { ok: false; text: string }> {
  const db = env.DB;
  const no = (why: string) => ({ ok: false as const, text: `Nothing was done: ${why}` });
  if (!autoConnectFor(env, o.companyId)) return no("this isn't available for this company now.");
  const v = await checkTrust(db, o.companyId, o);
  if ("error" in v) return no(v.error);
  if ((await customerDataSince(db, o.companyId)) && !o.attested) return no(`${o.companyName} works only with AI accounts covered by a data processing agreement, so it needs your word about it.`);
  const bad = await codeProblem(env, o.companyId, v.domain, o.code, now);
  if (bad) return no(bad);
  const code = o.code!;
  const at = new Date(now).toISOString();

  // Who has the pair now: the newest code seen in the domain's DNS wins. One
  // asked for later than this one, and still good, was put there by who has
  // the domain since
  const other = await db
    .prepare(
      `SELECT t.id, t.company_id, t.set_by, t.code_at, (c.id IS NOT NULL AND c.user_id = t.set_by AND ${FRESH}) AS good
         FROM claude_org_trust t LEFT JOIN "company" c ON c.id = t.company_id WHERE t.issuer = ? AND t.domain = ? AND t.off_at IS NULL AND (t.company_id != ? OR t.set_by != ?)`
    )
    .bind(v.issuer, v.domain, o.companyId, o.owner.id)
    .first<Holder>();
  if (other?.good && Number(other.code_at) >= code.at) return no("another company here proved this domain after you asked. Is it yours? Start again for a new code.");
  const room = await roomOn(db, o.owner.id, v.issuer, v.domain, code.at);
  if (!room) return no(`at most ${DOMAIN_TRUSTS_MAX} Claude organisations for ${v.domain}, and the others proved it after you asked. Is it yours? Start again for a new code.`);
  for (const t of other ? [other, ...room] : room) {
    await endTrust(env, t.id, "taken", at);
    if (t.company_id !== o.companyId) await tellHolder(env, t.company_id, v.domain, "taken", `taken:${t.id}`);
  }
  const was = await db.prepare(`SELECT dns_ref FROM claude_org_trust WHERE issuer = ? AND domain = ? AND company_id = ? AND off_at IS NULL`).bind(v.issuer, v.domain, o.companyId).first<{ dns_ref: string | null }>();
  const id = "cot_" + b64url(crypto.getRandomValues(new Uint8Array(12)));
  const done = await db
    .prepare(
      `INSERT INTO claude_org_trust (id, company_id, issuer, domain, set_by, created_at, attested_at, code_name, code_value, code_at, dns_ref, proof_ok_at, proof_checked_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?6, ?6 WHERE EXISTS (SELECT 1 FROM "company" WHERE id = ?2 AND user_id = ?5)
          AND (SELECT COUNT(*) FROM claude_org_trust WHERE company_id = ?2 AND off_at IS NULL AND NOT (issuer = ?3 AND domain = ?4)) < ${TRUSTS_MAX}
          AND (SELECT COUNT(*) FROM claude_org_trust t JOIN "company" c ON c.id = t.company_id WHERE ${HELD} AND t.set_by = ?5 AND NOT (t.issuer = ?3 AND t.domain = ?4)) < ${OWNER_TRUSTS_MAX}
          AND (SELECT COUNT(*) FROM claude_org_trust t JOIN "company" c ON c.id = t.company_id WHERE ${HELD} AND t.domain = ?4 AND t.issuer != ?3) < ${DOMAIN_TRUSTS_MAX}
       ON CONFLICT (issuer, domain) WHERE off_at IS NULL DO UPDATE SET attested_at = COALESCE(excluded.attested_at, attested_at), code_name = excluded.code_name, code_value = excluded.code_value,
         code_at = excluded.code_at, dns_ref = excluded.dns_ref, proof_ok_at = excluded.proof_ok_at, proof_checked_at = excluded.proof_checked_at, proof_failed_at = NULL
         WHERE company_id = excluded.company_id AND set_by = excluded.set_by
       RETURNING id`
    )
    .bind(id, o.companyId, v.issuer, v.domain, o.owner.id, at, o.attested ? at : null, code.name, code.value, code.at, code.ours ? JSON.stringify(code.ours) : null)
    .first<{ id: string }>();
  if (!done) return no("another company took this Claude organisation and domain just now, there are too many now, or this company isn't yours any more. Try again.");
  if (was?.dns_ref && was.dns_ref !== (code.ours ? JSON.stringify(code.ours) : null)) await dropCode(env, refOf(was.dns_ref));
  await recordAudit(db, { companyId: o.companyId, kind: "user", actorId: o.owner.id, label: o.owner.email, via: "page", signedIn: "website", action: "autoConnect.on", detail: JSON.stringify({ claudeOrganisation: v.issuer, domain: v.domain, ...(o.attested ? { confirmed: orgAttestText(o.companyName, v.domain) } : {}) }) });
  return { ok: true, text: `People at ${v.domain} in your Claude organisation now join ${o.companyName} as members by themselves.${code.ours ? "" : ` Keep the record at ${code.name}.${v.domain}.`}` };
}
const refOf = (json: string | null): DomainCode["ours"] => {
  try {
    return json ? JSON.parse(json) : null;
  } catch {
    return null;
  }
};

/** One trust ends (not by its people): its connections too */
async function endTrust(env: Env, id: string, why: "taken" | "suspended" | "handover", at: string): Promise<void> {
  const db = env.DB;
  const r = await db.prepare(`UPDATE claude_org_trust SET off_at = ?1, off_by = ?2 WHERE id = ?3 AND off_at IS NULL RETURNING company_id, issuer, domain, dns_ref`).bind(at, why, id).first<{ company_id: string; issuer: string; domain: string; dns_ref: string | null }>();
  if (!r) return;
  await dropCode(env, refOf(r.dns_ref));
  await endGrants(db, `trust_id = ?`, id);
  await recordAudit(db, { companyId: r.company_id, kind: "system", signedIn: "system", action: "autoConnect.off", detail: JSON.stringify({ claudeOrganisation: r.issuer, domain: r.domain, why }) });
}

/** The company changed owner (mcp-members.ts afterTransfer): what the old one
 *  let in is off for good, also when it comes back to them. */
export async function endTrustsOnHandover(env: Env, companyId: string, now = Date.now()): Promise<void> {
  const db = env.DB;
  const { results } = await db.prepare(`SELECT id FROM claude_org_trust WHERE company_id = ? AND off_at IS NULL`).bind(companyId).all<{ id: string }>().catch((e) => {
    if (isMissing(e)) return { results: [] as { id: string }[] };
    throw e;
  });
  for (const t of results ?? []) await endTrust(env, t.id, "handover", new Date(now).toISOString());
}

/** The owner hears that their Claude team can't come in by this domain */
async function tellHolder(env: Env, companyId: string, domain: string, what: "suspended" | "taken", key: string): Promise<void> {
  try {
    const f = await env.DB.prepare(`SELECT u.email, c.name, c.slug FROM "company" c JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`).bind(companyId).first<{ email: string | null; name: string; slug: string }>();
    if (!f?.email || !env.RESEND_API_KEY) return;
    const brand = await companyBrand(env.DB, companyId);
    const page = `https://${brand.siteDomain}${companyPath(f, "#claude-team")}`;
    const text = [
      what === "suspended"
        ? `The record that shows ${domain} is ${f.name}'s isn't in its DNS any more, or we couldn't read it for ${PROOF_KEEPS_HOURS / 24} days. So nobody comes in through your Claude organisation by that domain now, and the access given that way stopped.`
        : `Another company here just proved that it has ${domain}. So nobody comes into ${f.name} through your Claude organisation by that domain, and the access given that way stopped.`,
      "",
      what === "suspended" ? `Want it back? Turn it on again, with a new code: ${page}` : "Is this wrong? Reply to this email.",
      "",
      brand.name
    ].join("\n");
    await sendPlatformEmail(env.RESEND_API_KEY, { to: f.email, brand, textIsData: true, subject: `Your Claude team can't come in by ${domain} now`, text, ...(what === "suspended" ? { look: { links: [{ url: page, button: "Turn it on again" }] } } : {}) }, `auto-connect-${key}`);
  } catch (e) {
    console.error("auto-connect: owner not told", String((e as Error)?.message || e).slice(0, 120));
  }
}

/** The 15-minute cron: each trust's code looked for again, about daily, a few
 *  at a time. Gone, or no yes for PROOF_KEEPS_HOURS though we asked: suspended
 *  at once and for good (only a new confirm turns it on), its owner told once;
 *  nobody could say: again in an hour. Seen: it goes on, however late this look
 *  is (until it, nobody came in: FRESH). Suspended for 30 days: off. */
export async function checkTrusts(env: Env, now = Date.now()): Promise<{ asked: number; suspended: number }> {
  const out = { asked: 0, suspended: 0 };
  if (!autoConnectOn(env)) return out;
  const iso = (ms: number) => new Date(ms).toISOString();
  const at = iso(now);
  const { results } = await env.DB.prepare(
    `SELECT t.id, t.company_id, t.domain, t.code_name AS name, t.code_value AS value, t.proof_ok_at, t.proof_checked_at FROM claude_org_trust t JOIN "company" c ON c.id = t.company_id
      WHERE ${HELD} AND t.proof_failed_at IS NULL AND (t.proof_checked_at < ?1 OR (t.proof_checked_at < ?2 AND t.proof_ok_at < t.proof_checked_at)) ORDER BY t.proof_checked_at LIMIT 40`
  )
    .bind(iso(now - PROOF_AGAIN_MS), iso(now - PROOF_RETRY_MS))
    .all<{ id: string; company_id: string; domain: string; name: string; value: string; proof_ok_at: string; proof_checked_at: string }>();
  const one = async (t: (typeof results)[number]) => {
    out.asked++;
    const p = await codeInDns(t.domain, t);
    // (the last look was a yes: this one is late by us, so one more try first)
    // (code_value below: a new code confirmed during this look isn't judged by the old one's answer)
    const late = p === "unknown" && t.proof_checked_at > t.proof_ok_at && Date.parse(t.proof_ok_at) <= now - PROOF_KEEPS_MS;
    if (p === "no" || late) {
      const first = await env.DB.prepare(`UPDATE claude_org_trust SET proof_checked_at = ?1, proof_failed_at = ?1 WHERE id = ?2 AND code_value = ?3 AND proof_failed_at IS NULL AND off_at IS NULL RETURNING id`).bind(at, t.id, t.value).first();
      if (!first) return;
      out.suspended++;
      await recordAudit(env.DB, { companyId: t.company_id, kind: "system", signedIn: "system", action: "autoConnect.suspended", detail: JSON.stringify({ domain: t.domain }) });
      await tellHolder(env, t.company_id, t.domain, "suspended", `suspended:${t.id}:${at}`);
    } else await env.DB.prepare(`UPDATE claude_org_trust SET proof_checked_at = ?1, proof_ok_at = CASE WHEN ?3 THEN ?1 ELSE proof_ok_at END WHERE id = ?2 AND code_value = ?4 AND proof_failed_at IS NULL`).bind(at, t.id, p === "yes" ? 1 : 0, t.value).run();
  };
  for (let i = 0; i < (results ?? []).length; i += 8) await Promise.all(results!.slice(i, i + 8).map((t) => one(t).catch((e) => console.error("auto-connect: domain not checked", t.id, String(e).slice(0, 120)))));
  const old = await env.DB.prepare(`SELECT id FROM claude_org_trust WHERE off_at IS NULL AND proof_failed_at < ? LIMIT 40`).bind(iso(now - SUSPENDED_MAX_MS)).all<{ id: string }>();
  for (const t of old.results ?? []) await endTrust(env, t.id, "suspended", at);
  return out;
}

/** Off at once (the owner or an admin: the caller checked), one or all of the
 *  company's: the access tokens given through it stop. Who joined stays in the
 *  team. How many connections ended. */
export async function turnOffTrust(
  env: Env,
  companyId: string,
  by: { id: string; email: string | null; via: string; signedIn: SignIn },
  which: { id?: string; issuer?: string; domain?: string } = {},
  now = Date.now()
): Promise<{ off: { issuer: string; domain: string }[]; ended: number }> {
  const db = env.DB;
  const { results } = await db
    .prepare(`UPDATE claude_org_trust SET off_at = ?1, off_by = ?2 WHERE company_id = ?3 AND off_at IS NULL AND (?4 IS NULL OR id = ?4) AND (?5 IS NULL OR issuer = ?5) AND (?6 IS NULL OR domain = ?6) RETURNING id, issuer, domain, dns_ref`)
    .bind(new Date(now).toISOString(), by.id, companyId, which.id ?? null, which.issuer ?? null, which.domain ?? null)
    .all<{ id: string; issuer: string; domain: string; dns_ref: string | null }>();
  const off = results ?? [];
  let ended = 0;
  for (const t of off) {
    ended += await endGrants(db, `trust_id = ?`, t.id);
    await dropCode(env, refOf(t.dns_ref));
    await recordAudit(db, { companyId, kind: "user", actorId: by.id, label: by.email, via: by.via, signedIn: by.signedIn, action: "autoConnect.off", detail: JSON.stringify({ claudeOrganisation: t.issuer, domain: t.domain }) });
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

export type TrustOf = Trust & { name: string; slug: string; suspended: boolean; /** ... only until we look at its DNS again */ late: boolean };
/** The trusts of this issuer, of companies that may use it (none: nobody here
 *  knows it). suspended: nobody comes in by it now. domain: what the assertion
 *  says, not checked yet; its trust comes first, so however many others name
 *  this issuer (it isn't secret), the 500 always have the one that counts. */
export async function trustsOf(env: AutoConnectEnv, issuer: string, domain: string): Promise<TrustOf[]> {
  const { results } = await env.DB.prepare(
    `SELECT t.id, t.company_id, t.issuer, t.domain, t.set_by, t.created_at, t.attested_at, c.name, c.slug, (${FRESH}) AS good, t.proof_failed_at IS NOT NULL AS gone
       FROM claude_org_trust t JOIN "company" c ON c.id = t.company_id WHERE t.issuer = ?1 AND ${HELD} ORDER BY t.domain = ?2 DESC, t.created_at LIMIT 500`
  )
    .bind(issuer, domain)
    .all<Trust & { name: string; slug: string; good: number; gone: number }>();
  return (results ?? []).filter((t) => autoConnectFor(env, t.company_id)).map(({ good, gone, ...t }) => {
    const never = !!domainProblem(t.domain);
    return { ...t, suspended: !good || never, late: !good && !gone && !never };
  });
}

/** Is there any trust of this issuer (cheap: before the minute's limits) */
export const issuerKnown = async (db: D1Database, issuer: string): Promise<boolean> => !!(await db.prepare(`SELECT 1 AS x FROM claude_org_trust WHERE issuer = ? AND off_at IS NULL LIMIT 1`).bind(issuer).first());

/** How many of the company's trusts let people in now (on, held by its
 *  owner, the domain shown to be the company's): "Only our organisation's
 *  AI" (ai-access.ts) is turned on only with one, else nobody's AI would reach it */
export async function liveTrusts(env: AutoConnectEnv, companyId: string): Promise<number> {
  if (!autoConnectFor(env, companyId)) return 0;
  try {
    const { results } = await env.DB.prepare(`SELECT t.domain FROM claude_org_trust t JOIN "company" c ON c.id = t.company_id WHERE t.company_id = ? AND ${HELD} AND ${FRESH} LIMIT ${TRUSTS_MAX}`).bind(companyId).all<{ domain: string }>();
    return (results ?? []).filter((t) => !domainProblem(t.domain)).length;
  } catch (e) {
    if (isMissing(e)) return 0;
    throw e;
  }
}

/** This owner's trusts whose company holds customer data (ai-confirm.ts asks
 *  their one tick for everyone who comes in: when the switch went on after
 *  auto-connect, or the tick's 180 days end). */
export async function trustsToConfirm(env: AutoConnectEnv, ownerId: string, companyId: string | null = null): Promise<{ id: string; company_id: string; name: string; slug: string; domain: string; attested_at: string | null; since: string }[]> {
  const { results } = await env.DB.prepare(
    `SELECT t.id, t.company_id, c.name, c.slug, t.domain, t.attested_at, c.customer_data_at AS since FROM claude_org_trust t JOIN "company" c ON c.id = t.company_id
      WHERE ${HELD} AND t.set_by = ?1 AND c.customer_data_at IS NOT NULL AND (?2 IS NULL OR c.id = ?2) ORDER BY c.name, t.domain LIMIT 50`
  )
    .bind(ownerId, companyId)
    .all<{ id: string; company_id: string; name: string; slug: string; domain: string; attested_at: string | null; since: string }>();
  return (results ?? []).filter((t) => autoConnectFor(env, t.company_id));
}

/** The owner's tick for everyone who comes in by this trust, given again
 *  (ai-confirm.ts; at the first time setTrust stores it): for its live
 *  connections now, for later ones with their next token (auto-connect.ts
 *  carryAttestation). false: not this owner's, or off. */
export async function confirmTrust(db: D1Database, o: { trustId: string; companyId: string; companyName: string; owner: { id: string; email: string | null } }, now = Date.now()): Promise<boolean> {
  const at = new Date(now).toISOString();
  const t = await db
    .prepare(`UPDATE claude_org_trust SET attested_at = ?1 WHERE id = ?2 AND company_id = ?3 AND set_by = ?4 AND off_at IS NULL AND EXISTS (SELECT 1 FROM "company" WHERE id = ?3 AND user_id = ?4) RETURNING domain`)
    .bind(at, o.trustId, o.companyId, o.owner.id)
    .first<{ domain: string }>();
  if (!t) return false;
  await db
    .prepare(
      `INSERT INTO ai_attestation (at, company_id, grant_id, user_id, client_name, text, via)
       SELECT ?1, ?2, g.id, ?3, 'Claude (auto-connect)', ?4, 'auto-connect' FROM claude_org_person p JOIN mcp_grant g ON g.id = p.grant_id AND g.revoked_at IS NULL AND g.company_id = ?2 WHERE p.trust_id = ?5`
    )
    .bind(at, o.companyId, o.owner.id, orgAttestText(o.companyName, t.domain), o.trustId)
    .run();
  await recordAudit(db, { companyId: o.companyId, kind: "user", actorId: o.owner.id, label: o.owner.email, via: "page", signedIn: "website", action: ATTEST_ACTION, detail: orgAttestText(o.companyName, t.domain).slice(0, 400) });
  return true;
}

/** May this connection by auto-connect be used now: it is on for the company,
 *  the trust stands and its domain is shown to be the company's, and the
 *  person, with an address on it, is still in the company. One query, on every call, and where
 *  a link it made is used (usableGrant). */
export async function autoConnectHolds(env: AutoConnectEnv, grant: { id: string; user_id: string; company_id: string | null }): Promise<boolean> {
  if (!grant.company_id || !autoConnectFor(env, grant.company_id)) return false;
  const r = await env.DB.prepare(
    `SELECT t.domain, u.email FROM claude_org_person p JOIN claude_org_trust t ON t.id = p.trust_id JOIN "company" c ON c.id = t.company_id JOIN "user" u ON u.id = p.user_id
      WHERE p.grant_id = ?1 AND p.user_id = ?2 AND t.company_id = ?3 AND ${HELD} AND ${FRESH}
        AND (c.user_id = ?2 OR EXISTS (SELECT 1 FROM company_member m WHERE m.company_id = c.id AND m.user_id = ?2)) LIMIT 1`
  )
    .bind(grant.id, grant.user_id, grant.company_id)
    .first<{ domain: string; email: string | null }>();
  return !!r && String(r.email || "").toLowerCase().endsWith("@" + r.domain) && !domainProblem(r.domain);
}

/** grants.ts liveGrant for what a connection left behind (an upload, secret,
 *  file or social link, a confirm link): one by auto-connect only while it
 *  still holds, as on every MCP request. With the link's company: not when
 *  that company takes only its own organisation's AI and this connection
 *  isn't one (ai-access.ts), asked now, as on every call. */
export async function usableGrant(env: AutoConnectEnv, grantId: string, companyId?: string | null): Promise<Grant | null> {
  const g = await liveGrant(env.DB, grantId);
  if (!g || (isAutoGrant(g) && !(await autoConnectHolds(env, g)))) return null;
  const no = companyId ? await attestationMissing(env.DB, g.id, companyId) : null;
  return no && !("since" in no) ? null : g;
}

// ---------- Who left or was removed ----------

/** Take someone out of the team (members.ts deleteMember; everyone who does
 *  it goes through here: members-test): auto-connect doesn't bring them back
 *  by themselves, and the connection it gave ends. hidden: their account is
 *  being deleted, so only a hash of the address stays. thrownOut: by an
 *  admin, so every open invite link goes too (they may have one). */
export async function removeFromTeam(db: D1Database, companyId: string, userId: string, o: { hidden?: boolean; thrownOut?: boolean } = {}): Promise<boolean> {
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
  const gone = await deleteMember(db, companyId, userId, !!o.thrownOut);
  await endGrants(db, `company_id = ? AND user_id = ?`, companyId, userId).catch((e) => {
    if (!isMissing(e)) console.error("auto-connect: connections of who left not ended", String(e).slice(0, 120));
  });
  return gone;
}

/** The owner or an admin lets them back in (the caller checked): the next time
 *  they use Claude they join again, as a member. true: they were blocked. */
export async function letBackIn(db: D1Database, companyId: string, email: string, by: { id: string; email: string | null; via: string; signedIn: SignIn }): Promise<boolean> {
  const r = await db.prepare(`DELETE FROM team_block WHERE company_id = ? AND person IN (?, ?)`).bind(companyId, ...(await blockKeys(companyId, email))).run();
  const was = Number(r.meta?.changes) > 0;
  if (was) await recordAudit(db, { companyId, kind: "user", actorId: by.id, label: by.email, via: by.via, signedIn: by.signedIn, action: "autoConnect.letBackIn", detail: JSON.stringify({ email: personKey(email) }) });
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

/** Why nobody comes in by a trust now. gone: suspended, only a new confirm
 *  turns it on; late: not looked at (or no answer) for PROOF_KEEPS_HOURS, it
 *  goes on by itself once we have seen the record; off: we switched
 *  auto-connect off for this company (EMA_FROM, EMA_COMPANIES). */
export type Paused = "gone" | "late" | "off";
/** ... to an AI (team people); on the page: account-pages.ts PAUSED_PILL */
export const pausedText = (p: Paused, domain: string): string =>
  p === "gone"
    ? `The record that shows ${domain} is the company's isn't in its DNS any more: nobody gets in by it until the owner turns it on again, with a new code.`
    : p === "late"
      ? `Nobody gets in by it until we've checked the DNS of ${domain} again. Then it goes on by itself, if the record is still there: nothing to do.`
      : "We switched auto-connect off for now, so nobody gets in by it. It can still be turned off here.";

export interface AutoConnectView {
  trusts: { id: string; issuer: string; domain: string; since: string; paused: Paused | null }[];
  /** It can be turned on for this company now */
  available: boolean;
  /** Who joined by it and is still in the team */
  joined: { email: string; since: string }[];
  /** Who left or was removed (without a deleted account's) */
  blocked: string[];
  /** The company's domains here, to suggest */
  domains: string[];
  /** "Only our organisation's AI" is on (ai-access.ts; false before migration 0187) */
  managed: boolean;
  /** It sells through its owner's own Stripe account: that switch can't go on */
  sharing: boolean;
}
/** Does this company have one on (also suspended, or while we switched it off):
 *  then its page and team say so, and it can be turned off */
export const hasTrust = async (db: D1Database, companyId: string): Promise<boolean> =>
  !!(await db.prepare(`SELECT 1 AS x FROM claude_org_trust WHERE company_id = ? AND off_at IS NULL LIMIT 1`).bind(companyId).first().catch(() => null));

/** null: before migration 0162 */
export async function autoConnectView(env: AutoConnectEnv, companyId: string): Promise<AutoConnectView | null> {
  const db = env.DB;
  const available = autoConnectFor(env, companyId);
  try {
    // At once: every owner's company page asks this
    const [trusts, joined, blocked, managed, domains, sharing] = await Promise.all([
      db
        .prepare(`SELECT t.id, t.issuer, t.domain, t.created_at AS since, (${FRESH}) AS good, t.proof_failed_at IS NOT NULL AS gone FROM claude_org_trust t JOIN "company" c ON c.id = t.company_id WHERE t.company_id = ? AND ${HELD} ORDER BY t.created_at`)
        .bind(companyId)
        .all<{ id: string; issuer: string; domain: string; since: string; good: number; gone: number }>(),
      withMembers(
        async () =>
          (
            await db
              .prepare(`SELECT u.email, MIN(p.first_at) AS since FROM claude_org_person p JOIN company_member m ON m.company_id = p.company_id AND m.user_id = p.user_id JOIN "user" u ON u.id = p.user_id WHERE p.company_id = ? AND p.joined = 1 GROUP BY u.id ORDER BY since DESC LIMIT 200`)
              .bind(companyId)
              .all<{ email: string; since: string }>()
          ).results ?? [],
        () => []
      ),
      db
        .prepare(`SELECT person FROM team_block WHERE company_id = ?1 AND person NOT LIKE 'sha256:%' AND person NOT IN (SELECT lower(u.email) FROM company_member m JOIN "user" u ON u.id = m.user_id WHERE m.company_id = ?1) ORDER BY at DESC LIMIT 100`)
        .bind(companyId)
        .all<{ person: string }>(),
      db
        .prepare(`SELECT ai_access FROM "company" WHERE id = ?`)
        .bind(companyId)
        .first<{ ai_access: string | null }>()
        .then((r) => r?.ai_access === "managed", (e) => (isMissing(e) ? false : Promise.reject(e))),
      knownDomains(db, companyId),
      isSharing(db, companyId)
    ]);
    return { trusts: (trusts.results ?? []).map(({ good, gone, ...t }) => ({ ...t, paused: gone ? "gone" : !available ? "off" : good ? null : "late" })), available, joined, blocked: (blocked.results ?? []).map((b) => b.person), domains, managed, sharing };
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
/** SQL: the trust of connection g (person row p) is on and its person in the company, whatever the domain says now */
const STILL_THEIRS = `EXISTS (SELECT 1 FROM claude_org_trust t JOIN "company" c ON c.id = t.company_id WHERE t.id = p.trust_id AND t.company_id = g.company_id AND ${HELD}
  AND (c.user_id = g.user_id OR EXISTS (SELECT 1 FROM company_member m WHERE m.company_id = c.id AND m.user_id = g.user_id)))`;
/** The daily cron: expired assertion ids, and the connections that no longer
 *  hold (their calls are refused already) or weren't used for 30 days. One
 *  query finds them, however many connections there are; at most 500 end a day. */
export async function pruneAutoConnect(env: AutoConnectEnv, now = Date.now()): Promise<void> {
  const db = env.DB;
  try {
    await db.prepare(`DELETE FROM claude_org_jti WHERE expires_at < ?`).bind(now).run();
    const { results } = await db
      .prepare(
        `SELECT g.id, g.company_id, (p.last_at < ?1) AS idle FROM claude_org_person p JOIN mcp_grant g ON g.id = p.grant_id AND g.revoked_at IS NULL
          WHERE p.last_at < ?1 OR (g.company_id IS NOT NULL AND NOT ${STILL_THEIRS}) ORDER BY p.last_at LIMIT 500`
      )
      .bind(new Date(now - IDLE_MS).toISOString())
      .all<{ id: string; company_id: string | null; idle: number }>();
    // (while it is off, or only suspended, they wait: every call is refused)
    for (const g of results ?? []) if (g.idle || autoConnectFor(env, g.company_id!)) await revokeGrant(db, g.id);
  } catch (e) {
    if (!isMissing(e)) throw e;
  }
}
