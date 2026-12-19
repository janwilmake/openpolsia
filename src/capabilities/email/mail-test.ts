// The email round trip of a company's own domain (setupEmail test): proof,
// not a guess, that its email works both ways (migrations/0175_mail_test.sql).
//
// - Out: one mail from the company's default address (its own domain,
//   through Resend as every company mail) to a test inbox of ours,
//   mailtest.<id>@<the brand's company mail domain>. Cloudflare Email
//   Routing receives it (worker.ts email(), recordMailTest): its MX's own
//   Authentication-Results, the topmost (inbound-mail.ts), say SPF, DKIM
//   and DMARC, and whether they align with the From domain (readAuth). The
//   mail is then dropped. Only the first arrival for a known id counts, and
//   only from the test's own domain.
// - In: one mail from us to the company's address, "Mail test <id>" in the
//   subject, with Auto-Submitted (automated: no routine, no reply waits);
//   the test passes once the company's inbox has it (mailTestStatus reads
//   the inbox), or once a rule of the address kept it from the inbox: an
//   app took it, or it was dropped (in_where, inbound-mail.ts; the answer
//   says which). A forward rule never takes it: automated mail goes to
//   the inbox. When it doesn't come, the answer says where MX points.
//
// Idempotent (a test in its first 3 minutes is shown, not sent again), at
// most 5 a day per company, one place of the company's daily email budget
// (the mail out) and one of the platform's test emails (the mail in).
import type { Env } from "../../platform/types";
import { brandMail, companyBrand } from "../../platform/brand";
import { reserveDailyCap, reserveDailyLimit } from "../../platform/caps";
import { isPaidCompany, paidCeiling } from "../../platform/paid-limits";
import { requireDpa } from "../../platform/subprocessors";
import { COMPANY_MAIL_DOMAINS } from "../../platform/hosts";
import { CLOUDFLARE_AUTHSERV_ID, parseAuthResults, rawHeaders, strictFromAddress } from "./inbound-mail";
import { DAILY_EMAIL_LIMIT, releaseDailyCount, reserveDailyCount, resendSend, sendPlatformEmail, type MailSender } from "./mail";
import { getMailDomain } from "./mail-domain";
import { mxHosts } from "../domains/domain-dns";

export const MAIL_TESTS_PER_DAY = 5;
const FRESH_MS = 3 * 60_000;
/** Not there after this long: lost */
const LOST_MS = 10 * 60_000;
const ID = /^[a-z0-9]{20}$/;

export interface AuthVerdict {
  spf: string;
  dkim: string;
  dmarc: string;
  /** DMARC passed for exactly the From domain */
  aligned: boolean;
  passed: boolean;
}

export interface MailTestStatus {
  state: "none" | "pending" | "passed" | "failed";
  /** When it started */
  at?: string;
  out?: { state: "pending" | "passed" | "failed"; why?: string; auth?: AuthVerdict };
  in?: { state: "pending" | "passed" | "failed"; why?: string; /** It arrived, but not in the inbox */ note?: string };
}

/** The test inbox's id, when an address is one: mailtest.<id>@ a company mail domain of ours */
export function mailTestId(address: string): string | null {
  const a = String(address || "").trim().toLowerCase();
  const m = a.match(/^mailtest\.([a-z0-9]{20})@([a-z0-9.-]+)$/);
  return m && COMPANY_MAIL_DOMAINS.includes(m[2]) ? m[1] : null;
}

/** SPF, DKIM and DMARC as our MX saw them (its topmost Authentication-Results,
 *  by mx.cloudflare.net), for mail from `domain`. null: not readable. */
export function readAuth(ar: string | null | undefined, domain: string): AuthVerdict | null {
  const p = ar ? parseAuthResults(ar) : null;
  if (!p || p.id !== CLOUDFLARE_AUTHSERV_ID) return null;
  const d = domain.toLowerCase();
  const of = (method: string) => p.results.filter((r) => r.method === method);
  const spf = of("spf")[0]?.result ?? "none";
  // DKIM: a pass signed by the domain itself (or a name under it)
  const dkims = of("dkim");
  const signed = dkims.find((r) => r.result === "pass" && (r.props.get("header.d") || r.props.get("header.i") || []).some((x) => x.replace(/^@/, "") === d || x.endsWith("." + d)));
  const dkim = signed ? "pass" : (dkims[0]?.result ?? "none");
  const dmarcs = of("dmarc");
  const dmarc = dmarcs.length === 1 ? dmarcs[0].result : dmarcs.length ? "unclear" : "none";
  const aligned = dmarc === "pass" && (dmarcs[0].props.get("header.from") || []).length === 1 && dmarcs[0].props.get("header.from")![0] === d;
  return { spf, dkim, dmarc, aligned, passed: aligned && (spf === "pass" || dkim === "pass") };
}

/** worker.ts email(): mail to a test inbox. Records what our MX saw for a
 *  known test that has no result yet, from its own domain; drops the mail. */
export async function recordMailTest(env: Env, message: ForwardableEmailMessage): Promise<string> {
  const id = mailTestId(message.to);
  if (!id) return "not a test inbox";
  const row = await env.DB.prepare(`SELECT id, domain, created_at FROM mail_test WHERE id = ? AND out_at IS NULL`).bind(id).first<{ id: string; domain: string; created_at: string }>();
  if (!row || Date.now() - Date.parse(row.created_at) > 24 * 3600_000) {
    message.setReject("Unknown recipient");
    return "unknown test";
  }
  const raw = await new Response(message.raw).text();
  const block = rawHeaders(raw.slice(0, 64 * 1024));
  const from = strictFromAddress(block.find(([n]) => n === "from")?.[1] ?? "");
  if (!from.endsWith("@" + row.domain)) return "not from the test's domain";
  const auth = readAuth(block.find(([n]) => n === "authentication-results")?.[1] ?? null, row.domain);
  await env.DB.prepare(`UPDATE mail_test SET out_at = ?, out_result = ? WHERE id = ? AND out_at IS NULL`)
    .bind(new Date().toISOString(), JSON.stringify(auth ?? { spf: "unknown", dkim: "unknown", dmarc: "unknown", aligned: false, passed: false }), id)
    .run();
  return auth?.passed ? "passed" : "failed";
}

type Row = { id: string; domain: string; address: string; created_at: string; out_error: string | null; out_at: string | null; out_result: string | null; in_error: string | null; /** Where its rule sent the mail (0182) */ in_where?: string | null };

const subjectOf = (id: string) => `Mail test ${id}`;

/** The latest test of a domain since it was (last) verified, with what the
 *  company's inbox shows: a test from before a new setup doesn't count. */
export async function mailTestStatus(db: D1Database, sql: any, companyId: string, domain: string, now = Date.now(), mx?: string[] | null, verifiedAt?: string | null): Promise<MailTestStatus> {
  const row = await latestTest(db, companyId, domain, verifiedAt).catch(() => null);
  if (!row) return { state: "none" };
  return judgeTest(row, inboxHas(sql, row), now, domain, mx);
}

const latestTest = (db: D1Database, companyId: string, domain: string, verifiedAt?: string | null) =>
  db
    .prepare(`SELECT * FROM mail_test WHERE company_id = ? AND domain = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 1`)
    .bind(companyId, domain, verifiedAt || "")
    .first<Row>();

/** The test's mail in the company's inbox: only mail since the test began */
function inboxHas(sql: any, row: Pick<Row, "id" | "created_at">): boolean {
  try {
    return [...sql.exec(`SELECT 1 FROM email WHERE created_at >= ? AND subject = ? AND (origin IS NULL OR origin != 'sent') LIMIT 1`, row.created_at, subjectOf(row.id))].length > 0;
  } catch {
    return false;
  }
}

/** One test, from its row and the inbox (pure). */
export function judgeTest(row: Row, arrived: boolean, now: number, domain: string, mx?: string[] | null): MailTestStatus {
  const lost = now - Date.parse(row.created_at) > LOST_MS;
  const auth = row.out_result ? (JSON.parse(row.out_result) as AuthVerdict) : undefined;
  const out: MailTestStatus["out"] = row.out_error
    ? { state: "failed", why: `not sent: ${row.out_error}` }
    : auth
      ? auth.passed
        ? { state: "passed", auth }
        : { state: "failed", auth, why: `arrived, but ${[auth.dmarc !== "pass" ? `DMARC ${auth.dmarc}` : !auth.aligned ? "DMARC not aligned with the From domain" : "", auth.spf !== "pass" && auth.dkim !== "pass" ? `SPF ${auth.spf}, DKIM ${auth.dkim}` : ""].filter(Boolean).join("; ")}` }
      : lost
        ? { state: "failed", why: "never arrived at our test inbox (10 minutes)" }
        : { state: "pending" };
  const inn: MailTestStatus["in"] = row.in_error
    ? { state: "failed", why: `not sent: ${row.in_error}` }
    : arrived
      ? { state: "passed" }
      : row.in_where
        ? { state: "passed", note: `mail to ${row.address} arrives, but not in the company's inbox: ${/^the app /.test(row.in_where) ? `it goes to ${row.in_where}` : row.in_where}` }
        : lost
        ? { state: "failed", why: `mail to ${row.address} didn't reach the company's inbox${mx?.length ? `: its MX points to ${mx.slice(0, 2).join(", ")}` : ""}` }
        : { state: "pending" };
  const state = out.state === "failed" || inn.state === "failed" ? "failed" : out.state === "passed" && inn.state === "passed" ? "passed" : "pending";
  return { state, at: row.created_at, out, in: inn };
}

/** The latest test is shown instead of a new one: while it runs (until it
 *  is judged lost), in its first minutes, and once it has a result unless
 *  asked again. */
export const showLatest = (state: MailTestStatus["state"], ageMs: number, again: boolean): boolean => state === "pending" || ageMs < FRESH_MS || !again;

/** setupEmail test: the latest test's result, or a new round trip. A test
 *  is shown, not sent again, while it runs (until it is judged lost) and
 *  once it passed or failed; again: true starts a new one after that. */
export async function startMailTest(env: Env, from: MailSender & { db: D1Database; companyId: string }, domainInput: string, again = false): Promise<Record<string, unknown>> {
  const domain = domainInput.trim().toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
  const md = await getMailDomain(from.db, from.companyId, domain);
  if (!md || md.status !== "verified") return { error: `Email on ${domain} isn't verified yet: emailSetupStatus shows what is left.` };
  const last = await latestTest(from.db, from.companyId, domain, md.verified_at);
  if (last) {
    const test = judgeTest(last, inboxHas(from.sql, last), Date.now(), domain);
    if (showLatest(test.state, Date.now() - Date.parse(last.created_at), again))
      return { domain, test, note: test.state === "pending" ? "The test is running: ask again in a minute." : "The latest test. again: true runs a new one (at most 5 a day)." };
  }
  // Eval companies (evals.ts): nothing leaves
  if (from.mailDryRun) return { domain, dryRun: true, note: "An eval company: no test mails are sent." };
  const noDpa = await requireDpa(from.db, from.companyId, "resend");
  if (noDpa) return { error: `Not tested: ${noDpa}` };
  if (!(await reserveDailyLimit(from.db, `mail_test:${from.companyId}`, MAIL_TESTS_PER_DAY))) return { error: `At most ${MAIL_TESTS_PER_DAY} email tests a day per company: try again tomorrow.` };
  const paid = await isPaidCompany(from.db, from.companyId);

  const id = Array.from(crypto.getRandomValues(new Uint8Array(20)), (b) => "abcdefghijklmnopqrstuvwxyz0123456789"[b % 36]).join("");
  const address = `${md.local_part || "hello"}@${domain}`;
  const brand = from.brand || (await companyBrand(from.db, from.companyId));
  await from.db.prepare(`INSERT INTO mail_test (id, company_id, domain, address, created_at) VALUES (?, ?, ?, ?, ?)`).bind(id, from.companyId, domain, address, new Date().toISOString()).run();

  // Out: from the company's own address, one place of its daily budget
  let outError: string | null = null;
  if (!reserveDailyCount(from.sql, "mail", paidCeiling(DAILY_EMAIL_LIMIT, paid))) outError = "the company's daily email limit is reached";
  else {
    const r = await resendSend(
      from.resendApiKey,
      {
        from: `${from.companyName} <${address}>`,
        to: [`mailtest.${id}@${brandMail(brand).companyMailDomain}`],
        subject: subjectOf(id),
        text: `An email test of ${domain}. Nothing to do.`,
        headers: { "Auto-Submitted": "auto-generated" },
        tags: [{ name: "op_company", value: from.companyId }, { name: "op_kind", value: "mail_test" }]
      },
      `mail-test-out:${id}`
    );
    if (!r.ok) {
      releaseDailyCount(from.sql, "mail");
      outError = r.message;
    }
  }
  // In: from us to the company's address
  let inError: string | null = null;
  if (!(await reserveDailyCap(from.db, "mail_test_email"))) inError = "our daily limit for these emails is reached";
  else if (!(await sendPlatformEmail(env.RESEND_API_KEY, { to: address, subject: subjectOf(id), text: `An email test of ${domain}: it arrived. Nothing to do.`, brand, headers: { "Auto-Submitted": "auto-generated" }, textIsData: true }, `mail-test-in:${id}`).catch(() => false)))
    inError = "our mail provider didn't take it";
  if (outError || inError) await from.db.prepare(`UPDATE mail_test SET out_error = ?, in_error = ? WHERE id = ?`).bind(outError, inError, id).run();
  return { domain, started: true, test: { state: outError || inError ? "failed" : "pending", ...(outError ? { out: outError } : {}), ...(inError ? { in: inError } : {}) }, note: "Both mails take about a minute: ask setupEmail test again (or domainSteps) for the result." };
}

/** The daily cron: a domain's latest test stays (the email step goes by it);
 *  older ones go after 30 days, and every test of a company that is gone. */
export async function pruneMailTests(db: D1Database): Promise<void> {
  await db
    .prepare(
      `DELETE FROM mail_test WHERE NOT EXISTS (SELECT 1 FROM "company" c WHERE c.id = mail_test.company_id)
         OR (created_at < ?1 AND created_at < (SELECT MAX(t.created_at) FROM mail_test t WHERE t.company_id = mail_test.company_id AND t.domain = mail_test.domain))`
    )
    .bind(new Date(Date.now() - 30 * 86400000).toISOString())
    .run();
}

/** Where a domain's mail goes, for a receive test that didn't arrive */
export async function mxOf(domain: string): Promise<string[] | null> {
  return mxHosts(domain).catch(() => null);
}
