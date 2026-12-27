// A domain's move (bought here or elsewhere) to another company of the same owner (the move
// tool, mcp-move.ts; domain-manage.ts planDomainMove and applyDomainMove)
// takes the domain's email setup along, instead of refusing:
//
// - mail_domain: the row itself points at the new company. Its Resend
//   domain (resend_domain_id), its DKIM, SPF and MX records, its status
//   (verified, receiving) and the DMARC and SPF marks of mail-dns.ts stay
//   as they are: nothing is made again at Resend, no DNS record changes,
//   nothing has to be verified again. Its default part before the @ and
//   its catch-all go along. It is the default sending domain there only
//   when the new company has none (promoteDefaultMailDomain after); the old
//   company gets a new default the same way.
// - mail_route: every rule of the domain, as it is. A rule (or the
//   catch-all) that gives mail to an app goes to the app of the new company
//   that the domain's addresses of that app go to (the move's app), else to
//   the app of the same name; that app must be live there (planDomainMove
//   checks it with the addresses' apps), the move is refused otherwise:
//   mail never reaches an app that isn't there (it would go to the inbox).
// - mail_forward_dest: consent to forwarding is per company (a confirmed
//   row counts for every rule of its company, and the table has no way to
//   limit one to a domain). So an outside address a rule of the domain
//   forwards to is never confirmed for the new company by the old one's
//   click: the new company gets a waiting row (or keeps its own, waiting or
//   confirmed), and a waiting one gets the new company's own confirmation
//   link at the switch (sendForwardConfirm, its caps). Until that click its
//   mail lands in the new company's inbox, as for any forward not
//   confirmed yet: nothing is lost. The old company forgets those no rule
//   of its own uses any more (pruneForwardDests).
// - mail_sent_from (its addresses on the domain) goes along after the
//   switch, best effort (it only keeps mail from them from being answered).
//   Reply copies (setupEmail replyCopy, in the company's own database) are
//   carried by the move tool after the switch (mcp-move.ts).
// All rows switch in the same D1 batch as the domain's addresses and
// registration: inbound mail resolves its company (companiesForRecipients)
// and then its rule (routeFor) by company, so mail that arrives during the
// move is in the old company's inbox (before the batch, or between those
// two reads: no rule found means the inbox) or follows the rules in the new
// company (after it); it is never lost. Resend retries a webhook that failed
// for about a day and a half, and the handled ones are keyed by email and
// company (mail_inbound_seen): so the emails the old company handled that
// came to the domain in the last two days are marked handled for the new
// company too (seedInboundSeen; inbound-mail.ts notes which of our domains
// each email came to), unless the new company got that email itself
// through another of its own domains: then its own key decides.
//
// What stays: the mail history (inbox, sent, threads) in the old company's
// own database, its email tests (mail_test: a test's half is found in that
// inbox; setupEmail test runs one in the new company), its delivery
// statistics (mail_record_*), and a pause of the old company (the new one
// must pass the gate itself: a move never pauses email).
//
// Refused, with what to do: the new company may not have email on own
// domains (the gate, or Resend without a DPA for a company with customer
// data), would have more than MAIL_DOMAINS_PER_COMPANY email domains or
// FORWARD_DESTS_PER_COMPANY forward addresses, or a rule would forward to
// one of its own email domains (a loop).
import type { Env } from "../../platform/types";
import { requireDpa } from "../../platform/subprocessors";
import { CARD_GATE } from "../../platform/pricing";
import { mailDomainCap, mayHaveMailDomains, promoteDefaultMailDomain, pruneForwardDests, type MailDomainStatus } from "./mail-domain";
import { FORWARD_DESTS_PER_COMPANY, sendForwardConfirm, type ForwardDestRow, type RouteAction, type RouteEnv } from "./mail-routes";

export interface MailMoveDomain {
  domain: string;
  status: MailDomainStatus;
  receiving: number;
  local_part: string;
  is_default: number;
  catch_all: string;
  catch_all_forward: string | null;
  catch_all_app: string | null;
  /** The app the catch-all gives mail to there (mapMailApps) */
  toCatchAllApp?: string | null;
}

export interface MailMoveRoute {
  domain: string;
  local_part: string;
  action: RouteAction;
  forward_to: string | null;
  app: string | null;
  /** The app there (mapMailApps) */
  toApp?: string | null;
}

export interface MailMoveDest {
  address: string;
  /** copy: a new waiting row there, with its own link; ask: the row there
   *  waits for its click, it gets a new link; there: confirmed there
   *  already (its own consent) */
  how: "copy" | "ask" | "there";
  /** The moved domain its first rule is on (the confirmation names it) */
  domain: string;
  status: ForwardDestRow["status"];
  /** The source's row */
  row: ForwardDestRow;
  /** The target's row before, if any */
  there: ForwardDestRow | null;
}

export interface MailMovePlan {
  domains: MailMoveDomain[];
  routes: MailMoveRoute[];
  dests: MailMoveDest[];
  /** The target had a default email domain already */
  defaultThere: boolean;
}

const all = async <T>(db: D1Database, sql: string, ...args: unknown[]) => ((await db.prepare(sql).bind(...args).all<T>()).results || []) as T[];
const domainOf = (a: string) => a.slice(a.lastIndexOf("@") + 1).toLowerCase();
const at = (r: Pick<MailMoveRoute, "local_part" | "domain">) => `${r.local_part}@${r.domain}`;

/** What moving the email on `domains` from one company to the other
 *  would do, or why it can't (no app names mapped yet: mapMailApps). */
export async function planMailMove(
  env: Pick<Env, "DB"> & Partial<Pick<Env, "MAIL_DOMAINS_PER_COMPANY" | "TEAM_PAYER">>,
  o: { from: { id: string; slug: string }; to: { id: string; slug: string }; domains: string[] }
): Promise<MailMovePlan | { error: string }> {
  const db = env.DB;
  const names = [...new Set(o.domains.map((d) => d.toLowerCase()))];
  if (!names.length) return { domains: [], routes: [], dests: [], defaultThere: false };
  const list = names.map(() => "?").join(", ");
  const domains = await all<MailMoveDomain>(
    db,
    `SELECT domain, status, receiving, local_part, is_default, catch_all, catch_all_forward, catch_all_app FROM mail_domain WHERE company_id = ? AND status != 'failed' AND domain IN (${list}) ORDER BY domain`,
    o.from.id,
    ...names
  );
  if (!domains.length) return { domains: [], routes: [], dests: [], defaultThere: false };
  const what = domains.map((d) => d.domain).join(", ");
  const instead = `Or remove the email in ${o.from.slug} first (setupEmail removeDomain), move the domain, then setupEmail domain in ${o.to.slug}.`;

  // The new company must be able to keep it (else it would be paused there)
  if (!(await mayHaveMailDomains(env, o.to.id))) {
    return { error: `The email on ${what} moves with the domain, but ${o.to.slug} can't have email on its own domain yet: that needs ${CARD_GATE} (for ${o.to.slug}'s owner or the one who pays for it). Then move again. ${instead}` };
  }
  const noDpa = await requireDpa(db, o.to.id, "resend");
  if (noDpa) return { error: `The email on ${what} moves with the domain, but ${o.to.slug} can't use Resend now: ${noDpa}` };
  const there = await db.prepare(`SELECT COUNT(*) AS n FROM mail_domain WHERE company_id = ? AND status != 'failed'`).bind(o.to.id).first<{ n: number }>();
  const cap = mailDomainCap(env);
  if ((there?.n ?? 0) + domains.length > cap) {
    return { error: `The email on ${what} moves with the domain, but ${o.to.slug} has ${there?.n ?? 0} email domains and can have ${cap}: remove one there first (setupEmail removeDomain). ${instead}` };
  }

  const routes = await all<MailMoveRoute>(
    db,
    `SELECT domain, local_part, action, forward_to, app FROM mail_route WHERE company_id = ? AND domain IN (${domains.map(() => "?").join(", ")}) ORDER BY domain, local_part`,
    o.from.id,
    ...domains.map((d) => d.domain)
  );
  // The outside addresses the domain's rules and catch-alls forward to
  const forwards = new Map<string, string>();
  // (the rule's address: local@domain, or *@domain)
  for (const r of routes) if (r.action === "forward" && r.forward_to) forwards.set(r.forward_to, at(r));
  for (const d of domains) if (d.catch_all === "forward" && d.catch_all_forward) forwards.set(d.catch_all_forward, `*@${d.domain}`);
  const ownThere = new Set((await all<{ domain: string }>(db, `SELECT domain FROM mail_domain WHERE company_id = ? AND status != 'failed'`, o.to.id)).map((r) => r.domain));
  for (const [address, rule] of forwards) {
    if (ownThere.has(domainOf(address))) {
      return { error: `${rule} forwards to ${address}, and ${domainOf(address)} is one of ${o.to.slug}'s own email domains (a loop there). Give that address another rule in ${o.from.slug} first (setupEmail address {domain: "${rule.slice(rule.indexOf("@") + 1)}", address: "${rule}", goesTo: "inbox"}), then move.` };
    }
  }
  const dests: MailMoveDest[] = [];
  if (forwards.size) {
    const addrs = [...forwards.keys()];
    const q = addrs.map(() => "?").join(", ");
    const mine = await all<ForwardDestRow>(db, `SELECT * FROM mail_forward_dest WHERE company_id = ? AND address IN (${q})`, o.from.id, ...addrs);
    const theirs = await all<ForwardDestRow>(db, `SELECT * FROM mail_forward_dest WHERE company_id = ? AND address IN (${q})`, o.to.id, ...addrs);
    for (const address of addrs) {
      const row = mine.find((x) => x.address === address);
      // (No row here: its rule never forwarded, the inbox has its mail)
      if (!row) continue;
      const t = theirs.find((x) => x.address === address) || null;
      const how: MailMoveDest["how"] = !t ? "copy" : t.status === "verified" ? "there" : "ask";
      const rule = forwards.get(address)!;
      dests.push({ address, how, domain: rule.slice(rule.indexOf("@") + 1), status: t?.status === "verified" ? "verified" : "pending", row, there: t });
    }
    const count = await db.prepare(`SELECT COUNT(*) AS n FROM mail_forward_dest WHERE company_id = ?`).bind(o.to.id).first<{ n: number }>();
    const added = dests.filter((d) => d.how === "copy").length;
    if ((count?.n ?? 0) + added > FORWARD_DESTS_PER_COMPANY) {
      return {
        error: `The email on ${what} forwards to ${added} outside address${added === 1 ? "" : "es"} ${o.to.slug} doesn't have, and ${o.to.slug} forwards to ${count?.n ?? 0} already (${FORWARD_DESTS_PER_COMPANY} at most): remove a forward there first (setupEmail removeAddress). ${instead}`
      };
    }
  }
  const def = await db.prepare(`SELECT 1 AS x FROM mail_domain WHERE company_id = ? AND is_default = 1 AND status != 'failed' LIMIT 1`).bind(o.to.id).first();
  return { domains, routes, dests, defaultThere: !!def };
}

/** Each app mail goes to here, as the app it goes to there: `appFor`
 *  (the domain's addresses of that app go to it), else the same name. */
export function mapMailApps(plan: MailMovePlan, appFor: (app: string) => string | undefined): MailMovePlan {
  const to = (a: string | null) => (a ? appFor(a) || a : a);
  return {
    ...plan,
    domains: plan.domains.map((d) => ({ ...d, toCatchAllApp: d.catch_all === "app" ? to(d.catch_all_app) : d.catch_all_app })),
    routes: plan.routes.map((r) => ({ ...r, toApp: r.action === "app" ? to(r.app) : r.app }))
  };
}

/** The apps there that mail goes to, each with the first rule that names it. */
export function mailApps(plan: MailMovePlan): { app: string; from: string; rule: string }[] {
  const out = new Map<string, { app: string; from: string; rule: string }>();
  for (const d of plan.domains) if (d.catch_all === "app" && d.toCatchAllApp && !out.has(d.toCatchAllApp)) out.set(d.toCatchAllApp, { app: d.toCatchAllApp, from: d.catch_all_app || d.toCatchAllApp, rule: `*@${d.domain}` });
  for (const r of plan.routes) if (r.action === "app" && r.toApp && !out.has(r.toApp)) out.set(r.toApp, { app: r.toApp, from: r.app || r.toApp, rule: at(r) });
  return [...out.values()];
}

/** One statement of the move, what undoes it, and the changes it must make. */
export interface MoveStatement {
  forward: D1PreparedStatement;
  back: D1PreparedStatement;
  ok: (changes: number) => boolean;
}

/** The plan's rows switched (for the batch of applyDomainMove: all at once
 *  with the domain's addresses). `may`: the SQL that says the move may
 *  happen now (company-lock.ts mayMoveSql, parameters ?1 to, ?2 from). */
export function mailMoveStatements(db: D1Database, plan: MailMovePlan, from: { id: string }, to: { id: string }, may: string): MoveStatement[] {
  const out: MoveStatement[] = [];
  const one = (n: number) => n === 1;
  for (const d of plan.domains) {
    out.push({
      // Default there only when it has none; the catch-all as it was (its app there)
      forward: db
        .prepare(
          `UPDATE mail_domain SET company_id = ?1, catch_all_app = ?3,
             is_default = CASE WHEN EXISTS (SELECT 1 FROM mail_domain o WHERE o.company_id = ?1 AND o.is_default = 1 AND o.status != 'failed') THEN 0 ELSE is_default END
           WHERE domain = ?4 AND company_id = ?2 AND status != 'failed' AND catch_all = ?5 AND catch_all_forward IS ?6 AND catch_all_app IS ?7 AND ${may}`
        )
        .bind(to.id, from.id, d.toCatchAllApp ?? d.catch_all_app, d.domain, d.catch_all, d.catch_all_forward, d.catch_all_app),
      back: db.prepare(`UPDATE mail_domain SET company_id = ?, is_default = ?, catch_all_app = ? WHERE domain = ? AND company_id = ?`).bind(from.id, d.is_default, d.catch_all_app, d.domain, to.id),
      ok: one
    });
  }
  for (const r of plan.routes) {
    out.push({
      forward: db
        .prepare(`UPDATE mail_route SET company_id = ?, app = ? WHERE domain = ? AND local_part = ? AND company_id = ? AND action = ? AND forward_to IS ? AND app IS ?`)
        .bind(to.id, r.toApp ?? r.app, r.domain, r.local_part, from.id, r.action, r.forward_to, r.app),
      back: db.prepare(`UPDATE mail_route SET company_id = ?, app = ? WHERE domain = ? AND local_part = ? AND company_id = ?`).bind(from.id, r.app, r.domain, r.local_part, to.id),
      ok: one
    });
  }
  for (const f of plan.dests) {
    if (f.how !== "copy") continue;
    // Waiting for the new company's own confirmation (afterMailMove sends it)
    out.push({
      forward: db
        .prepare(`INSERT INTO mail_forward_dest (company_id, address, status, created_at) VALUES (?, ?, 'pending', ?) ON CONFLICT DO NOTHING`)
        .bind(to.id, f.address, new Date().toISOString()),
      back: db.prepare(`DELETE FROM mail_forward_dest WHERE company_id = ? AND address = ? AND status = 'pending'`).bind(to.id, f.address),
      ok: one
    });
  }
  return out;
}

/** After the switch (best effort: each failure is logged, none undoes the
 *  move): the emails the old company handled on the domains marked handled
 *  for the new one (seedInboundSeen), rules set on the domains in the old
 *  company meanwhile (they can't work there) gone, then its forward
 *  addresses that no rule uses forgotten, a default on both sides when they
 *  have none, its addresses on the domains as sent from there, and each
 *  forward address that waits there asked for the new company's own
 *  confirmation. Answers what those asks said. */
export async function afterMailMove(env: RouteEnv, plan: MailMovePlan, from: { id: string }, to: { id: string }, now = Date.now()): Promise<string[]> {
  const db = env.DB;
  const log = (what: string) => (e: unknown) => console.log(`domain move: mail ${what}`, String(e).slice(0, 200));
  for (const d of plan.domains) await seedInboundSeen(db, d.domain, from.id, to.id, now).catch(log("handled emails not marked"));
  const on = `substr(address, -length(?2) - 1) = '@' || ?2`;
  for (const d of plan.domains) {
    await db
      .batch([
        db.prepare(`DELETE FROM mail_route WHERE company_id = ? AND domain = ?`).bind(from.id, d.domain),
        db.prepare(`INSERT INTO mail_sent_from (company_id, address, last_at) SELECT ?3, address, last_at FROM mail_sent_from WHERE company_id = ?1 AND ${on} ON CONFLICT DO NOTHING`).bind(from.id, d.domain, to.id),
        db.prepare(`DELETE FROM mail_sent_from WHERE company_id = ?1 AND ${on}`).bind(from.id, d.domain)
      ])
      .catch(log("old rules or sent-from addresses not moved"));
  }
  await pruneForwardDests(db, from.id).catch(log("forward addresses not pruned"));
  await promoteDefaultMailDomain(db, from.id).run().catch(log("default (old company) not set"));
  await promoteDefaultMailDomain(db, to.id).run().catch(log("default not set"));
  const asked: string[] = [];
  for (const f of plan.dests) {
    if (f.how === "there") continue;
    asked.push(await sendForwardConfirm(env, to.id, f.address, f.domain).catch((e) => (log("forward confirmation not sent")(e), `The confirmation email to ${f.address} couldn't be sent: set its rule again in a while. Mail for it goes to the company inbox until it confirms.`)));
  }
  return asked;
}

/** Resend tries a failed webhook again for about a day and a half */
export const INBOUND_RETRY_MS = 2 * 86_400_000;

/** The emails `from` handled (its key "<id>:<from>") that came to `domain`
 *  (inbound-mail.ts notes "<id>><domain>") in the last INBOUND_RETRY_MS:
 *  handled for `to` too, so Resend's retry of such a webhook isn't handled
 *  again there. Not when the email also came to another of `to`'s own
 *  domains: then `to` got it itself, and its own key decides (a try that
 *  failed there is tried again). */
export async function seedInboundSeen(db: D1Database, domain: string, from: string, to: string, now = Date.now()): Promise<void> {
  const since = new Date(now - INBOUND_RETRY_MS).toISOString();
  const id = `substr(m.email_id, 1, length(m.email_id) - length(?1) - 1)`;
  await db
    .prepare(
      `INSERT INTO mail_inbound_seen (email_id, created_at)
       SELECT ${id} || ':' || ?3, ?5 FROM mail_inbound_seen m
       WHERE substr(m.email_id, -length(?1) - 1) = '>' || ?1 AND m.created_at >= ?4
         AND EXISTS (SELECT 1 FROM mail_inbound_seen a WHERE a.email_id = ${id} || ':' || ?2)
         AND NOT EXISTS (SELECT 1 FROM mail_domain o JOIN mail_inbound_seen b ON b.email_id = ${id} || '>' || o.domain WHERE o.company_id = ?3 AND o.domain != ?1)
       ON CONFLICT(email_id) DO NOTHING`
    )
    .bind(domain, from, to, since, new Date(now).toISOString())
    .run();
}

/** What the move's answer says of the email: what moves, what stays. */
export function mailMoveText(plan: MailMovePlan, from: { slug: string }, to: { slug: string }): { moves: string[]; stays: string[] } {
  const moves: string[] = [];
  const stays: string[] = [];
  for (const d of plan.domains) {
    const state = d.status === "verified" ? (d.receiving ? "verified, receiving here" : "verified, sending only (its own mailbox keeps receiving)") : "not verified yet: its check goes on there";
    const def = d.is_default ? (plan.defaultThere ? `; it was ${from.slug}'s default address, in ${to.slug} the default stays as it is` : `; ${d.local_part}@${d.domain} is ${to.slug}'s default address`) : "";
    moves.push(
      `email on ${d.domain} (${state}): the same sending setup at Resend and the same DKIM, SPF and MX records, so nothing is verified again and mail doesn't stop${def}`
    );
    const catchAll =
      d.catch_all === "app" ? `the app ${d.toCatchAllApp} in ${to.slug}` : d.catch_all === "forward" ? `forward to ${d.catch_all_forward}` : d.catch_all === "drop" ? "dropped" : `${to.slug}'s inbox`;
    const rules = plan.routes.filter((r) => r.domain === d.domain);
    const ruleText = (r: MailMoveRoute) =>
      `${at(r)} -> ${r.action === "app" ? `the app ${r.toApp} in ${to.slug}` : r.action === "forward" ? `forward to ${r.forward_to}` : r.action === "drop" ? "dropped" : `${to.slug}'s inbox`}`;
    moves.push(`its rules: ${[...rules.slice(0, 20).map(ruleText), `*@${d.domain} (every other address) -> ${catchAll}`].join("; ")}${rules.length > 20 ? ` (and ${rules.length - 20} more)` : ""}`);
  }
  for (const f of plan.dests) {
    moves.push(
      f.how === "there"
        ? `forward address ${f.address}: ${to.slug} has it confirmed already, so forwarding goes on`
        : `forward address ${f.address}: ${to.slug} asks it to confirm for itself (a confirmation in ${from.slug} counts only there): a new link goes to it at the move, and until its click its mail lands in ${to.slug}'s inbox`
    );
  }
  stays.push(
    `The mail history of ${plan.domains.map((d) => d.domain).join(", ")} (inbox, sent, threads) stays in ${from.slug}: only the setup moves. Mail that arrives while it moves is in ${from.slug}'s inbox (before the switch) or follows the rules in ${to.slug} (after it): none is lost.`
  );
  if (plan.domains.some((d) => d.is_default)) stays.push(`${from.slug} sends from its other email domain, or from its shared address when it has none.`);
  if (plan.domains.some((d) => d.status === "verified")) stays.push(`Its email tests stay in ${from.slug}: setupEmail test in ${to.slug} checks the round trip there.`);
  return { moves, stays };
}
