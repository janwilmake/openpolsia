// The founder's approval of a campaign (Firmkit company files: research/ads-legal.md "Consumers",
// "DSA and TTPA"; texts: research/ads-terms-draft.md (Firmkit company files) §4–5): the confirm
// page's lines, the declarations every founder ticks (own business, true,
// rights, not political under TTPA art. 7, not banned, job/housing/credit
// 18+, not sanctioned, not in Russia or Belarus), the consumer's "start
// now" box when the business has no registration number, the button
// "Confirm and pay up to $X". The POST handler checks the
// boxes and stores them with the approval (ad_approval, kept 7 years); the
// card's action refuses an approval without that record; the confirmation
// email goes to the owner at approval (a durable medium with the
// withdrawal information and the model form).
import { FORM_COLORS, FORM_CSS } from "../../mcp/pages/form-page";
import type { Env } from "../../platform/types";
import type { Look } from "../../platform/email-layout";
import { escapeHtml } from "../../platform/types";
import { brandOf } from "../../platform/brand";
import { sendPlatformEmail } from "../email/mail";
import { getIdentity } from "../../platform/company-identity";
import { ADS_SELLER, ADS_FEE_BPS, AD_NETWORK_LABEL, type AdNetworkId } from "./ads-const";
import { adProfile } from "./ads-balance";
import { blockedCountry, blockedRegion } from "./ads-kyc";

const nowIso = (now = Date.now()) => new Date(now).toISOString();

/** The status line's key, as shown on the page and checked at the click. */
export const statusKey = (st: { consumer: boolean; country: string; registration?: string | null }) => `${st.consumer ? "consumer" : "business"}:${st.registration || ""}:${st.country}`;

/** Countries where we sell ads to businesses only (VAT from the first sale: research/ads-legal.md (Firmkit company files)). */
export const BUSINESS_ONLY_COUNTRIES = ["GB", "CH"];
export const GOOGLE_THIRD_PARTY_GUIDE = "https://support.google.com/adspolicy/answer/9457109";

/** The declarations, exactly as the founder ticks them (stored with the approval). */
export function declarationLines(advertiser: string, st?: { consumer: boolean; country: string; registration?: string | null }): string[] {
  const status = st ? (st.consumer ? `I buy as a consumer${st.country ? `, living in ${st.country}` : ""};` : `I buy for my business, registration number ${st.registration || "?"}${st.country ? `, established in ${st.country}` : ""};`) : null;
  return [
    `this ad is for my business ${advertiser}, and I may act for it;`,
    ...(status ? [status] : []),
    "everything it says is true, and I can prove it;",
    "I have the rights to its texts, images, videos (and their music), brands and any person shown;",
    "it is not political advertising (EU Regulation 2024/900) and not a social-issue ad;",
    "it is not for gambling, medicines or health claims, financial products or crypto, tobacco, e-cigarettes or alcohol, weapons, dating or adult content;",
    "a job, housing or credit ad reaches all adults (18+);",
    "I, my business and its owners are not on a sanctions list, and my business is not established in Russia or Belarus."
  ];
}
export const consumerText = () =>
  `Start now. I ask ${ADS_SELLER.name} to start this campaign now, within my 14-day withdrawal period. If I withdraw while it runs, I pay for what has run until then (the network's charge + ${ADS_FEE_BPS / 100}%). Once the campaign has fully run, I can no longer withdraw.`;

/** Is the company a consumer for ads (no registration number), and may it buy ads at all (UK and Swiss consumers: no)? */
export async function customerStatus(db: D1Database, companyId: string): Promise<{ consumer: boolean; country: string; registration: string | null; refused: string | null }> {
  const [i, p] = await Promise.all([getIdentity(db, companyId), adProfile(db, companyId)]);
  const country = String(i?.country || "").toUpperCase();
  const consumer = !p?.registration_number;
  const refused = consumer && BUSINESS_ONLY_COUNTRIES.includes(country) ? `In the ${country === "GB" ? "United Kingdom" : "Switzerland"} we sell ads to businesses only: add the business's registration number first (adBalance business).` : null;
  return { consumer, country, registration: p?.registration_number || null, refused };
}

export interface AdsApprovalView {
  companyName: string;
  title: string;
  rows: [string, string][];
  network: string;
  advertiser: string;
  capUsd: string;
  consumer: boolean;
  country: string;
  registration: string | null;
  refused: string | null;
}

/** The confirm page's view of a campaign card. */
export async function adsApprovalView(db: D1Database, company: { id: string; name: string }, card: { title: string; payload?: unknown }): Promise<AdsApprovalView | null> {
  const p = (card.payload || {}) as Record<string, unknown>;
  const row = await db
    .prepare(`SELECT network, total_cap_cents, spec FROM ad_campaign WHERE id = ? AND company_id = ?`)
    .bind(String(p._campaign || ""), company.id)
    .first<{ network: AdNetworkId; total_cap_cents: number; spec: string }>();
  if (!row) return null;
  let advertiser = "";
  try {
    advertiser = String(JSON.parse(row.spec).advertiser || "");
  } catch {}
  const st = await customerStatus(db, company.id);
  const rows = Object.entries(p)
    .filter(([k]) => !k.startsWith("_"))
    .map(([k, v]) => [k.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase()), String(v ?? "")] as [string, string]);
  return { companyName: company.name, title: card.title, rows, network: AD_NETWORK_LABEL[row.network] || row.network, advertiser, capUsd: `$${(row.total_cap_cents / 100).toFixed(2)}`, consumer: st.consumer, country: st.country, registration: st.registration, refused: st.refused };
}

type ApprovalInput = { companyId: string; campaignId: string; hash: string; cardId?: string; userId: string; form: URLSearchParams; ip: string | null; ipCountry?: string | null; ipRegion?: string | null; userAgent: string | null; now?: number };

/** The founder's click: the campaign still waits as the card shows it, the boxes are ticked. */
export async function checkApproval(db: D1Database, o: ApprovalInput): Promise<{ ok: true; consumer: boolean; advertiser: string; hash: string } | { ok: false; error: string }> {
  const row = await db.prepare(`SELECT spec, spec_hash, status FROM ad_campaign WHERE id = ? AND company_id = ?`).bind(o.campaignId, o.companyId).first<{ spec: string; spec_hash: string; status: string }>();
  if (!row) return { ok: false, error: "This campaign doesn't exist any more." };
  const st = await customerStatus(db, o.companyId);
  if (st.refused) return { ok: false, error: st.refused };
  if (blockedCountry(o.ipCountry) || blockedCountry(st.country) || blockedRegion(o.ipCountry, o.ipRegion) || String(o.ipCountry || "").toUpperCase() === "T1") return { ok: false, error: "We don't run ads for businesses or people in Russia, Belarus, Iran, North Korea or Syria." };
  if (row.status !== "proposed" || row.spec_hash !== o.hash) return { ok: false, error: "The campaign changed after this page was made: nothing was approved. Your agent proposes it again." };
  // The status the page showed is the one declared (it may have changed since)
  if (o.form.get("status") !== statusKey(st)) return { ok: false, error: "Your business details changed since this page was shown: open the link again to see them." };
  if (o.form.get("declare") !== "yes") return { ok: false, error: "Tick the declarations to confirm: nothing was approved." };
  if (st.consumer && o.form.get("start_now") !== "yes") return { ok: false, error: "Tick “Start now” to confirm: nothing was approved." };
  let advertiser = "";
  try {
    advertiser = String(JSON.parse(row.spec).advertiser || "");
  } catch {}
  return { ok: true, consumer: st.consumer, advertiser, hash: row.spec_hash };
}

/** ... and stored with the approval (after the link was used): what was declared, as shown. */
export async function recordApproval(db: D1Database, o: ApprovalInput): Promise<{ ok: true } | { ok: false; error: string }> {
  const c = await checkApproval(db, o);
  if (!c.ok) return c;
  const st = await customerStatus(db, o.companyId);
  await db
    .prepare(`INSERT INTO ad_approval (campaign_id, spec_hash, company_id, user_id, declarations, consumer, consumer_text, ip, user_agent, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(o.campaignId, c.hash, o.companyId, o.userId, JSON.stringify(declarationLines(c.advertiser, st)), c.consumer ? 1 : 0, c.consumer ? consumerText() : null, o.ip?.slice(0, 64) ?? null, o.userAgent?.slice(0, 300) ?? null, nowIso(o.now))
    .run();
  return { ok: true };
}

/** The approval record of exactly this campaign version, by the company's owner, made in the last 15 minutes (the card's action requires it). */
export async function approvalFor(db: D1Database, campaignId: string, hash: string, now = Date.now(), companyId?: string) {
  return db
    .prepare(
      `SELECT a.* FROM ad_approval a JOIN "company" c ON c.id = a.company_id
        WHERE a.campaign_id = ? AND a.spec_hash = ? AND a.created_at > ? AND a.user_id = c.user_id ${companyId ? "AND a.company_id = ?" : ""}
        ORDER BY a.created_at DESC LIMIT 1`
    )
    .bind(campaignId, hash, nowIso(now - 15 * 60_000), ...(companyId ? [companyId] : []))
    .first<{ id: number; user_id: string; declarations: string; consumer: number; consumer_text: string | null; created_at: string; emailed_at: string | null }>();
}

/** An admin's test approval on our own company (ads-admin.ts): no click on the confirm page, so it never spends */
export const ADMIN_TEST = JSON.stringify(["admin test on our own company"]);
/** The newest approval of this version is the owner's own, on its confirm page: only then may it run (an admin's test
 *  after an older click isn't). */
export async function clickedApproval(db: D1Database, row: { id: string; spec_hash: string; company_id: string }): Promise<boolean> {
  const a = await db
    .prepare(`SELECT a.declarations, a.user_id = c.user_id AS own FROM ad_approval a JOIN "company" c ON c.id = a.company_id WHERE a.campaign_id = ? AND a.spec_hash = ? AND a.company_id = ? ORDER BY a.id DESC LIMIT 1`)
    .bind(row.id, row.spec_hash, row.company_id)
    .first<{ declarations: string; own: number }>();
  return !!a?.own && a.declarations !== ADMIN_TEST;
}

/** The confirmation email at approval (once per approval record). */
export async function sendApprovalEmail(env: Pick<Env, "DB"> & { RESEND_API_KEY?: string; BETTER_AUTH_URL?: string }, o: { approvalId: number; companyId: string; campaignName: string; lines: [string, string][]; capUsd: string }): Promise<boolean> {
  const a0 = await env.DB.prepare(`SELECT emailed_at FROM ad_approval WHERE id = ?`).bind(o.approvalId).first<{ emailed_at: string | null }>();
  // Sent before: it is confirmed
  if (a0?.emailed_at) return true;
  if (!env.RESEND_API_KEY) return false;
  const a = await env.DB.prepare(`SELECT * FROM ad_approval WHERE id = ?`).bind(o.approvalId).first<{ declarations: string; consumer: number; consumer_text: string | null; created_at: string; emailed_at: string | null }>();
  if (!a) return false;
  const u = await env.DB.prepare(`SELECT u.email, u.name, u.brand, c.name AS company FROM "company" c JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`).bind(o.companyId).first<{ email: string | null; name: string | null; brand: string | null; company: string }>();
  if (!u?.email) return false;
  const brand = brandOf(u.brand);
  const decl: string[] = JSON.parse(a.declarations || "[]");
  const seller = [ADS_SELLER.name, ADS_SELLER.address, `KvK ${ADS_SELLER.kvk}`, ADS_SELLER.vat ? `VAT ${ADS_SELLER.vat}` : "", ADS_SELLER.support].filter(Boolean).join(", ");
  const text = [
    `You approved this campaign on ${a.created_at.slice(0, 16).replace("T", " ")} UTC:`,
    ...o.lines.map(([k, v]) => `- ${k}: ${v}`),
    "",
    `Seller: ${seller}.`,
    `Price: the network's charge + ${ADS_FEE_BPS / 100}%, at most ${o.capUsd}; ${o.capUsd} is set aside from your balance when the campaign starts, and what it doesn't use comes back to it. Nothing is added for VAT: where it applies, you paid it when you bought the credit. You'll get an overview each month of what ran, with the network's cost and our fee apart.`,
    "",
    "Your declarations: I declare that:",
    ...decl.map((d) => `- ${d}`),
    ...(a.consumer && a.consumer_text ? ["", `Your request to start now: ${a.consumer_text}`] : []),
    "",
    `Right of withdrawal (consumers): you may withdraw within 14 days of today by emailing ${ADS_SELLER.support} or using the model form below. If the campaign has started at your request, you pay for what has run until then. Once it has fully run, the right ends.`,
    "",
    "Model withdrawal form",
    `To: ${seller}`,
    `I hereby give notice that I withdraw from my contract for the following service: ${o.campaignName}.`,
    `Ordered on: ${a.created_at.slice(0, 10)}. Name: ${u.name || ""}. Account email: ${u.email}.`,
    "Date: ____. (Signature, if on paper.)",
    "",
    `Terms: https://${brand.siteDomain}/terms (as in force on ${a.created_at.slice(0, 10)}). Working with a third party on Google Ads: ${GOOGLE_THIRD_PARTY_GUIDE}`
  ].join("\n");
  // (the landing page stays written out: it is what they approved)
  const look: Look = {
    links: [
      { url: `https://${brand.siteDomain}/terms`, words: "Terms" },
      { url: GOOGLE_THIRD_PARTY_GUIDE, words: "Working with a third party on Google Ads" }
    ]
  };
  const sent = await sendPlatformEmail(env.RESEND_API_KEY, { to: u.email, subject: `Your ad campaign "${o.campaignName}": approved`, text, look, brand }, `ads-approval-${o.approvalId}`).catch(() => false);
  if (sent) await env.DB.prepare(`UPDATE ad_approval SET emailed_at = ? WHERE id = ?`).bind(nowIso(), o.approvalId).run();
  return !!sent;
}

/** The confirm page, in the look of the founder's other approvals (approval-look.ts)
 *  with the sections of a form. confirm-in-chat.ts reads it out (pageText) and
 *  presses it (pageForm) (CSP allows no script: the browser's own `required` keeps Confirm until the boxes are ticked; the server checks again). */
export function adsApprovalPageHTML(page: (title: string, body: string) => string, v: AdsApprovalView, action: string): string {
  const row = (k: string, val: string) => `<dt>${escapeHtml(k)}:</dt> <dd>${escapeHtml(val)}</dd>`;
  const look = (title: string, body: string) => page(title, `<style>${FORM_COLORS}${FORM_CSS}
.form section>p:last-child{margin-bottom:0}.form section>ul{margin:4px 0 12px}</style><div class="form">${body}</div>`);
  const decl = declarationLines(v.advertiser || v.companyName, v)
    .map((d) => `<li>${escapeHtml(d)}</li>`)
    .join("");
  if (v.refused) return look("Not available", `<h1>Not available</h1><p class="lead">${escapeHtml(v.refused)}</p>`);
  return look(
    "Approve this ad campaign",
    `<h1>Approve this ad campaign</h1>
<p class="lead">Made by your AI for ${escapeHtml(v.companyName)}. Check every line: you approve exactly this.</p>
<section><div class="top"><h2>${escapeHtml(v.title)}</h2></div>
<dl>${v.rows.map(([k, val]) => row(k, val)).join("")}</dl></section>
<div class="say"><p><strong>Seller:</strong> ${escapeHtml(ADS_SELLER.name)} (KvK ${escapeHtml(ADS_SELLER.kvk)}), the Netherlands. We buy the ads from ${escapeHtml(v.network)} in our own name and run them on our own ad account.</p>
<p><strong>Price:</strong> what ${escapeHtml(v.network)} charges us + ${ADS_FEE_BPS / 100}%, at most <strong>${escapeHtml(v.capUsd)} in total</strong>. Nothing is added for VAT: where it applies, you paid it when you bought the credit. We set ${escapeHtml(v.capUsd)} aside from your balance now. What the campaign doesn't use comes back to your balance after it ends. With auto-recharge on, your card is charged as usual when your balance gets low. You can pause or stop it at any time.</p>
<p><strong>Shown on each ad:</strong> for <strong>${escapeHtml(v.advertiser)}</strong> · paid for by <strong>${escapeHtml(ADS_SELLER.name)}</strong>${ADS_SELLER.name.endsWith(".") ? "" : "."} The ad, these names and its targeting are published in the network's public ad library until at least a year after the ad last runs.</p></div>
<form method="post" action="${escapeHtml(action)}">
<input type="hidden" name="status" value="${escapeHtml(statusKey(v))}">
<section><label class="yes"><input type="checkbox" name="declare" value="yes" required> <strong>I declare that:</strong></label>
<ul>${decl}</ul>
<p class="note">The <a href="/terms">Ads terms</a> apply.</p></section>
${
  v.consumer
    ? `<section><label class="yes"><input type="checkbox" name="start_now" value="yes" required> ${escapeHtml(consumerText())}</label> <span class="note after"><a href="/terms">How to withdraw</a></span></section>`
    : ""
}
<div class="acts"><button type="submit" name="decision" value="approve" class="primary">Confirm and pay up to ${escapeHtml(v.capUsd)}</button><button type="submit" class="quiet" name="decision" value="reject" formnovalidate>Reject</button></div>
${v.consumer ? "" : `<p class="note">Confirming says that you act for your business. Working with a third party on Google Ads: <a href="${GOOGLE_THIRD_PARTY_GUIDE}">Google's guide</a>.</p>`}
</form>`
  );
}
