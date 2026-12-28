// The DPA, accepted per company (Jan, 15 Dec 2026: any business gets our
// DPA self-serve, no paperwork of its own). The owner or an admin gives the
// business's legal name, registration number and address (and a privacy
// contact), ticks "I accept the DPA on behalf of <legal name>", and we keep
// it: one row per acceptance in company_dpa (migration 0156; the last one
// counts), with who, when, the DPA's version and the SHA-256 of the text
// accepted, and an entry in the company's activity (audit.ts; the version
// and the legal name, nothing else). On the company page (account-pages.ts
// dpaCard, POST /api/company/<id>/dpa in worker.ts) and in updateCompany's
// `dpa` (the founder's yes in the chat; mcp.ts logs only the legal name).
//
// The text is /dpa as it is served (price-pages.ts renderPricePage, the
// same path, its annexes with it), in OpenPolsia's words for the hash, so
// the brand a page is opened on doesn't change it. Its version is the "Last
// updated" date it shows (either variant, W's or the BV's). A text that
// changed since the last acceptance (its hash): the card says "New
// version", the copy says so above the text.
//
// The filled-in copy, /dashboard/<company>/dpa, for anyone in the team:
// both parties (the processor: whose the owner's account is, entity.ts
// partyOf), the customer's details, who accepted and when, the version,
// the text (its Annex 3 is the sub-processor list). The template is put in the
// host's brand before the customer's own fields go in. It prints to A4.
//
// Kept 7 years after the company is deleted, proof of the contract
// (retireDpa in companies.ts deleteCompanyEverything; retention-list.ts in the daily
// cron), without the privacy contact. An account deleted: its acceptances
// stay with the company, without who (account.ts). Not in audit.ts: that
// one is in the Worker's first part (app-part).
import { getIdentity } from "./company-identity";
import dpaPageHTML from "../../public/dpa.html";
import { DPA_LABEL, dpaVersionOf, type DpaAcceptance, type DpaDetails } from "./company-dpa-text";
import { recordAudit, type AuditActorKind, type SignIn } from "./audit";
import { companyPath } from "./company-path";
import { brandText, type Brand } from "./brand";
import { sha256Hex } from "./encode";
import { BV, BV_ALL_FROM, bvSignsUp, day as dayOf, partyOf } from "./entity";
import { renderPricePage } from "./pages/price-pages";
import { SITE_FOOTER_MARKER } from "./pages/site-chrome";
import { escapeHtml, type Env } from "./types";

export const DPA_ACTION = "dpa.accept";
export { DPA_LABEL, dpaPath, dpaVersionOf, isoOfDay, type DpaAcceptance, type DpaDetails } from "./company-dpa-text";

/** The part of a rendered public page between its title and its footer */
function between(html: string, start: RegExp, end: string): string {
  const i = html.search(start);
  if (i < 0) return "";
  const j = html.indexOf(end, i);
  return j < 0 ? html.slice(i) : html.slice(i, j);
}

export interface DpaText {
  /** /dpa's text as served now (OpenPolsia's words), title to footer */
  html: string;
  version: string;
  hash: string;
}

/** /dpa's text as it is served at `now` (the same path as the page) */
export async function dpaText(env: Env, now = Date.now()): Promise<DpaText> {
  const page = await renderPricePage("/dpa", dpaPageHTML, env, now);
  const html = between(page, /<h2>Data Processing Agreement<\/h2>/, SITE_FOOTER_MARKER);
  return { html, version: dpaVersionOf(html) ?? "unknown", hash: await sha256Hex(html) };
}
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
      .prepare(`SELECT legal_name, reg_no, address, contact_email, dpa_version, dpa_hash, accepted_by_email, accepted_at FROM company_dpa WHERE company_id = ? AND deleted_at IS NULL ORDER BY id DESC LIMIT 1`)
      .bind(companyId)
      .first<{ legal_name: string; reg_no: string; address: string; contact_email: string | null; dpa_version: string; dpa_hash: string | null; accepted_by_email: string | null; accepted_at: string }>();
    return r
      ? { legalName: r.legal_name, regNo: r.reg_no, address: r.address, contactEmail: r.contact_email, version: r.dpa_version, hash: r.dpa_hash, acceptedBy: r.accepted_by_email, acceptedAt: r.accepted_at }
      : null;
  } catch (e) {
    if (isMissing(e)) return null;
    throw e;
  }
}

/** What the form asks, from the company's own saved details (company-identity.ts);
 *  null: none. Never another company's: this is accepted for this business. */
export async function savedDetails(db: D1Database, companyId: string): Promise<DpaDetails | null> {
  const i = await getIdentity(db, companyId);
  if (!i || i.sameAs) return null;
  const address = [i.street, [i.postalCode, i.city].filter(Boolean).join(" "), i.state, i.country].filter(Boolean).join(", ");
  return { legalName: i.organization || i.name || "", regNo: i.registrationNumber || "", address, contactEmail: null };
}

/** Accept the DPA for the company (the caller checked: the owner or an
 *  admin, and their yes). In the company's activity, by who. */
export async function acceptDpa(
  env: Env,
  companyId: string,
  d: DpaDetails,
  who: { kind: AuditActorKind; userId: string; label?: string | null; via?: string | null; signedIn: SignIn | null },
  now = Date.now()
): Promise<DpaAcceptance | { error: string }> {
  const db = env.DB;
  const at = new Date(now).toISOString();
  const t = await dpaText(env, now);
  try {
    await db
      .prepare(`INSERT INTO company_dpa (company_id, legal_name, reg_no, address, contact_email, dpa_version, dpa_hash, accepted_by, accepted_by_email, accepted_at, via) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(companyId, d.legalName, d.regNo, d.address, d.contactEmail, t.version, t.hash, who.userId, who.label ?? null, at, who.via ?? null)
      .run();
  } catch (e) {
    if (isMissing(e)) return { error: "This isn't available yet. Try again later." };
    throw e;
  }
  await recordAudit(db, { companyId, kind: who.kind, actorId: who.userId, label: who.label ?? null, via: who.via ?? null, signedIn: who.signedIn, action: DPA_ACTION, detail: `version ${t.version}: ${d.legalName}`.slice(0, 400) });
  return { ...d, version: t.version, hash: t.hash, acceptedBy: who.label ?? null, acceptedAt: at };
}

/** A deleted company's acceptances, kept this long: proof of the contract */
export const DPA_KEPT_DAYS = 7 * 365 + 2;

/** The company is deleted for good: its acceptances stay DPA_KEPT_DAYS,
 *  without the privacy contact (before migration 0156: nothing to do). */
export async function retireDpa(db: D1Database, companyId: string, now = Date.now()): Promise<void> {
  await db
    .prepare(`UPDATE company_dpa SET deleted_at = ?, contact_email = NULL WHERE company_id = ? AND deleted_at IS NULL`)
    .bind(new Date(now).toISOString(), companyId)
    .run()
    .catch((e) => {
      if (!isMissing(e)) throw e;
    });
}

/** The text changed since this acceptance (or we can't tell) */
export const dpaChanged = (a: DpaAcceptance | null, now: DpaText): boolean => !!a && a.hash !== now.hash;

// ---------- The filled-in copy ----------

const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

const CSS = `@page{size:A4;margin:18mm 16mm}
*{box-sizing:border-box}body{font:15px/1.55 Georgia,'Times New Roman',serif;color:#111;background:#fff;margin:0}
.wrap{max-width:820px;margin:0 auto;padding:32px 24px 60px}
h1{font-size:28px;margin:0 0 4px}h2{font-size:22px;margin:28px 0 8px}h3{font-size:17px;margin:22px 0 6px;break-after:avoid}
p,ul{margin:6px 0}ul{padding-left:22px}li{margin:3px 0}a{color:inherit}
table{width:100%;border-collapse:collapse;margin:8px 0;font-size:13px;break-inside:auto}tr{break-inside:avoid}
td,th{border:1px solid #ccc;padding:5px 8px;text-align:left;vertical-align:top}th{background:#f3f3f3}
.parties td:first-child{width:28%;font-weight:600}.muted{color:#555}.changed{border:1px solid #b45309;padding:8px 12px;margin:12px 0}
.bar{display:flex;gap:12px;align-items:center;margin-bottom:20px;font:14px -apple-system,Segoe UI,Helvetica,Arial,sans-serif}
.bar button{font:inherit;padding:7px 14px;border-radius:8px;border:1px solid #111;background:#111;color:#fff;cursor:pointer}
.doc h2:first-child{display:none}
@media print{.bar{display:none}.wrap{padding:0;max-width:none}a{text-decoration:none}}`;

/** The processor of the owner's account at `now` (entity.ts partyOf), as
 *  /dpa §1 names it; an account made under W: until when, and who after */
function processorText(env: Env, ownerCreatedAt: string, now: number): string {
  const p = partyOf(env, ownerCreatedAt, now);
  if (p === BV) return `${BV.name}, ${BV.address}. KvK ${BV.kvk}, VAT ${BV.vat}`;
  const w = `W, a sole proprietorship in ${p.address}. KvK ${p.kvk}, VAT ${p.vat}`;
  return bvSignsUp(env, now) ? `${w}; up to and including ${dayOf(Date.parse(BV_ALL_FROM) - 86400_000)}. From ${dayOf(Date.parse(BV_ALL_FROM))}: ${BV.name}, ${BV.address}. KvK ${BV.kvk}, VAT ${BV.vat}` : w;
}

/** The copy for the team: both parties, the acceptance and /dpa's text
 *  (with its annexes). The template in the host's brand first, then the
 *  customer's fields, escaped (a legal name is never re-branded). */
export async function dpaCopyHTML(
  env: Env,
  o: { company: { id: string; name: string; slug: string }; ownerEmail: string | null; ownerCreatedAt: string; accepted: DpaAcceptance | null; brand: Brand },
  now = Date.now()
): Promise<string> {
  const esc = escapeHtml;
  const a = o.accepted;
  // (its Annex 3 is the sub-processor list, as on /security)
  const t = await dpaText(env, now);
  const today = day(new Date(now).toISOString());
  const changed = dpaChanged(a, t);
  // The template, with a slot per customer field
  const slot = (n: number) => `\u0000${n}\u0000`;
  const fields: string[] = [];
  const f = (v: string) => (fields.push(esc(v)), slot(fields.length - 1));
  const row = (k: string, v: string) => `<tr><td>${k}</td><td>${v}</td></tr>`;
  const parties = `<table class="parties">
${row("Processor", esc(processorText(env, o.ownerCreatedAt, now)))}
${row("Controller (customer)", a ? `${f(a.legalName)}, ${f(a.address)}. Registration number ${f(a.regNo)}` : `<span class="muted">Not accepted yet: the owner or an admin accepts it on the company page.</span>`)}
${row("Privacy contact", f(a?.contactEmail || o.ownerEmail || "the company's owner"))}
${row("Company on the service", `${f(o.company.name)} (${f(o.company.id)})`)}
${a ? row("Accepted", `${esc(day(a.acceptedAt))}, ${esc(a.acceptedAt.slice(11, 16))} UTC, by ${f(a.acceptedBy || "someone who has since left")}, on behalf of ${f(a.legalName)}`) : ""}
${row("Version", a ? `${esc(a.version)}, SHA-256 ${esc(a.hash || "unknown")}` : `${esc(t.version)}, SHA-256 ${esc(t.hash)}`)}
</table>`;
  const note = changed
    ? `<p class="changed">The text below is /dpa as it is now: version ${esc(t.version)}, SHA-256 ${esc(t.hash)}. It changed since this acceptance (version ${esc(a!.version)}). The owner or an admin accepts the new text on the company page.</p>`
    : "";
  const template = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${esc(DPA_LABEL)}: ${a ? f(a.legalName) : f(o.company.name)}</title><style>${CSS}</style></head><body><div class="wrap">
<div class="bar"><button type="button" onclick="print()">Print or save as PDF</button><a href="${companyPath(o.company)}">Back</a></div>
<h1>${esc(DPA_LABEL)}</h1><p class="muted">Between the parties below, under GDPR article 28. Printed ${esc(today)}.</p>
${parties}${note}
<div class="doc">${t.html}</div>
</div></body></html>`;
  return brandText(template, o.brand).replace(/\u0000(\d+)\u0000/g, (_, n: string) => fields[Number(n)] ?? "");
}
