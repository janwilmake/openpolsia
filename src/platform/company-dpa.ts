// The DPA, accepted per company (Jan, 15 Dec 2026: any business gets our
// DPA self-serve, no paperwork of its own). The owner or an admin gives the
// business's legal name, registration number and address (and a privacy
// contact), ticks "I accept the DPA on behalf of <legal name>", and we keep
// it: one row per acceptance in company_dpa (migration 0156; the last one
// counts), with who, when and the DPA's version, and an entry in the
// company's activity (audit.ts; the version and the legal name, nothing
// else). On the company page (account-pages.ts dpaCard, POST
// /api/company/<id>/dpa in worker.ts) and in updateCompany's `dpa` (the
// founder's yes in the chat).
//
// The filled-in copy, /dashboard/<company>/dpa, for anyone in the team:
// both parties (the processor: Wilmake B.V., where Firmkit moves entirely,
// Jan 15 Dec 2026), the customer's details, who accepted and when, the
// version, the text of /dpa as served (price-pages.ts renderPricePage: its
// annexes with it; the BV's text, also while BV_FROM isn't set) and the
// sub-processors of /security. It prints to an A4 PDF.
//
// The version is the date of /dpa's "Last updated" (its if:w date): read from
// the page itself, so it can't differ from it (check:dpa). A newer /dpa
// than the last acceptance: the card asks to accept it again (the terms
// still apply it to everyone; this is the business's own record).
//
// Deleted with the company (audit.ts forgetAudit). An account deleted: its
// acceptances stay with the company, without who (account.ts).
import dpaPageHTML from "../../public/dpa.html";
import { DPA_LABEL, DPA_VERSION, type DpaAcceptance, type DpaDetails } from "./company-dpa-text";
import securityPageHTML from "../../public/security.html";
import { recordAudit, type AuditActorKind } from "./audit";
import { brandText, type Brand } from "./brand";
import { BV } from "./entity";
import { entityBlocks, renderPricePage } from "./pages/price-pages";
import { escapeHtml, type Env } from "./types";

export const DPA_ACTION = "dpa.accept";
export { DPA_LABEL, DPA_VERSION, dpaPath, dpaVersionOf, isoOfDay, type DpaAcceptance, type DpaDetails } from "./company-dpa-text";
const LIMITS = { legalName: 200, regNo: 60, address: 300, contactEmail: 254 };

const text = (v: unknown, max: number): string | null => {
  if (typeof v !== "string") return null;
  const s = v.replace(/\s+/g, " ").trim();
  return s && s.length <= max ? s : null;
};

/** The details from a form or a tool call, checked; accept must be true. */
export function dpaInput(b: Record<string, unknown> | null | undefined): DpaDetails | { error: string } {
  if (!b || typeof b !== "object") return { error: "Give legalName, regNo, address and accept: true." };
  const legalName = text(b.legalName, LIMITS.legalName);
  const regNo = text(b.regNo, LIMITS.regNo);
  const address = text(b.address, LIMITS.address);
  if (!legalName) return { error: `legalName: the business's legal name (at most ${LIMITS.legalName} characters).` };
  if (!regNo) return { error: `regNo: its registration number, e.g. its KvK or company number (at most ${LIMITS.regNo}).` };
  if (!address || address.length < 5) return { error: `address: its registered address (at most ${LIMITS.address}).` };
  let contactEmail: string | null = null;
  if (b.contactEmail !== undefined && b.contactEmail !== null && b.contactEmail !== "") {
    contactEmail = text(b.contactEmail, LIMITS.contactEmail);
    if (!contactEmail || !/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(contactEmail)) return { error: "contactEmail: one email address, or leave it out (the owner's)." };
  }
  if (b.accept !== true) return { error: `accept: true, after the founder said yes to accepting the DPA on behalf of ${legalName}.` };
  return { legalName, regNo, address, contactEmail };
}

const isMissing = (e: unknown) => /no such table: (main\.)?company_dpa/i.test(String((e as Error)?.message ?? e));

/** The last acceptance, or null (none, or before migration 0156). */
export async function lastDpa(db: D1Database, companyId: string): Promise<DpaAcceptance | null> {
  try {
    const r = await db
      .prepare(`SELECT legal_name, reg_no, address, contact_email, dpa_version, accepted_by_email, accepted_at FROM company_dpa WHERE company_id = ? ORDER BY id DESC LIMIT 1`)
      .bind(companyId)
      .first<{ legal_name: string; reg_no: string; address: string; contact_email: string | null; dpa_version: string; accepted_by_email: string | null; accepted_at: string }>();
    return r
      ? { legalName: r.legal_name, regNo: r.reg_no, address: r.address, contactEmail: r.contact_email, version: r.dpa_version, acceptedBy: r.accepted_by_email, acceptedAt: r.accepted_at }
      : null;
  } catch (e) {
    if (isMissing(e)) return null;
    throw e;
  }
}

/** Accept the DPA for the company (the caller checked: the owner or an
 *  admin, and their yes). In the company's activity, by who. */
export async function acceptDpa(
  db: D1Database,
  companyId: string,
  d: DpaDetails,
  who: { kind: AuditActorKind; userId: string; label?: string | null; via?: string | null },
  now = Date.now()
): Promise<DpaAcceptance | { error: string }> {
  const at = new Date(now).toISOString();
  try {
    await db
      .prepare(`INSERT INTO company_dpa (company_id, legal_name, reg_no, address, contact_email, dpa_version, accepted_by, accepted_by_email, accepted_at, via) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(companyId, d.legalName, d.regNo, d.address, d.contactEmail, DPA_VERSION, who.userId, who.label ?? null, at, who.via ?? null)
      .run();
  } catch (e) {
    if (isMissing(e)) return { error: "This isn't available yet. Try again later." };
    throw e;
  }
  await recordAudit(db, { companyId, kind: who.kind, actorId: who.userId, label: who.label ?? null, via: who.via ?? null, action: DPA_ACTION, detail: `version ${DPA_VERSION}: ${d.legalName}`.slice(0, 400) });
  return { ...d, version: DPA_VERSION, acceptedBy: who.label ?? null, acceptedAt: at };
}

/** What the card and the tool say about it */
export const dpaState = (a: DpaAcceptance | null) => ({
  accepted: !!a,
  current: !!a && a.version === DPA_VERSION,
  version: DPA_VERSION
});

// ---------- The filled-in copy ----------

/** The part of a rendered public page between its title and its footer */
function between(html: string, start: RegExp, end: string): string {
  const i = html.search(start);
  if (i < 0) return "";
  const j = html.indexOf(end, i);
  return j < 0 ? html.slice(i) : html.slice(i, j);
}

const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

const CSS = `@page{size:A4;margin:18mm 16mm}
*{box-sizing:border-box}body{font:15px/1.55 Georgia,'Times New Roman',serif;color:#111;background:#fff;margin:0}
.wrap{max-width:820px;margin:0 auto;padding:32px 24px 60px}
h1{font-size:28px;margin:0 0 4px}h2{font-size:22px;margin:28px 0 8px}h3{font-size:17px;margin:22px 0 6px;break-after:avoid}
p,ul{margin:6px 0}ul{padding-left:22px}li{margin:3px 0}a{color:inherit}
table{width:100%;border-collapse:collapse;margin:8px 0;font-size:13px;break-inside:auto}tr{break-inside:avoid}
td,th{border:1px solid #ccc;padding:5px 8px;text-align:left;vertical-align:top}th{background:#f3f3f3}
.parties td:first-child{width:28%;font-weight:600}.muted{color:#555}
.bar{display:flex;gap:12px;align-items:center;margin-bottom:20px;font:14px -apple-system,Segoe UI,Helvetica,Arial,sans-serif}
.bar button{font:inherit;padding:7px 14px;border-radius:8px;border:1px solid #111;background:#111;color:#fff;cursor:pointer}
.doc h2:first-child{display:none}
@media print{.bar{display:none}.wrap{padding:0;max-width:none}a{text-decoration:none}}`;

/** The copy for the team: both parties, the acceptance, /dpa's text and the
 *  sub-processors, in the host's brand. null text: nothing accepted yet. */
export async function dpaCopyHTML(
  env: Env,
  o: { company: { id: string; name: string }; ownerEmail: string | null; accepted: DpaAcceptance | null; brand: Brand },
  now = Date.now()
): Promise<string> {
  const esc = escapeHtml;
  const proc = BV;
  const a = o.accepted;
  // The BV's text (its blocks chosen before the rest), its own date line left out: the version is in the table
  const [dpa, security] = await Promise.all([renderPricePage("/dpa", entityBlocks(dpaPageHTML, true), env, now), renderPricePage("/security", entityBlocks(securityPageHTML, true), env, now)]);
  const text = between(dpa, /<h2>Data Processing Agreement<\/h2>/, `<hr class="divider" />`).replace(/<p class="updated">[\s\S]*?<\/p>/, "");
  const subs = between(security, /<h3 id="subprocessors">/, `<hr class="divider" />`).replace(/^<h3 id="subprocessors">Sub-processors<\/h3>/, "");
  const row = (k: string, v: string) => `<tr><td>${k}</td><td>${v}</td></tr>`;
  const parties = `<table class="parties">
${row("Processor", `${esc(proc.name)}, ${esc(proc.address)}. KvK ${esc(proc.kvk)}, VAT ${esc(proc.vat)}`)}
${row("Controller (customer)", a ? `${esc(a.legalName)}, ${esc(a.address)}. Registration number ${esc(a.regNo)}` : `<span class="muted">Not accepted yet: the owner or an admin accepts it on the company page.</span>`)}
${row("Privacy contact", esc(a?.contactEmail || o.ownerEmail || "the company's owner"))}
${row("Company on the service", `${esc(o.company.name)} (${esc(o.company.id)})`)}
${a ? row("Accepted", `${esc(day(a.acceptedAt))}, ${esc(a.acceptedAt.slice(11, 16))} UTC, by ${esc(a.acceptedBy || "someone who has since left")}, on behalf of ${esc(a.legalName)}`) : ""}
${row("Version", `${esc(a?.version ?? DPA_VERSION)}${a && a.version !== DPA_VERSION ? ` (the current text is ${esc(DPA_VERSION)}; accept it again on the company page)` : ""}`)}
</table>`;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${esc(DPA_LABEL)}: ${esc(a?.legalName || o.company.name)} and ${esc(proc.name)}</title><style>${CSS}</style></head><body><div class="wrap">
<div class="bar"><button type="button" onclick="print()">Print or save as PDF</button><a href="/dashboard/${encodeURIComponent(o.company.id)}">Back</a></div>
<h1>${esc(DPA_LABEL)}</h1><p class="muted">Between the parties below, under GDPR article 28. Printed ${esc(day(new Date(now).toISOString()))}.</p>
${parties}
<div class="doc">${text}</div>
<h2>Sub-processors</h2><p class="muted">As listed on /security on ${esc(day(new Date(now).toISOString()))}.</p>${subs}
</div></body></html>`;
  return brandText(html, o.brand);
}
