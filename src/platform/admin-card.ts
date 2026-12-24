// One card for the admins' notes about one person (admin-notes.ts: a new
// sign-up, an AI that connected, a founder researched; Jan, 24 Dec 2026):
// the brand's look (emailLayout), their picture and name on top, then short
// rows (a label, a value, links as their host), longer texts under them, and
// one button to their row on /admin/onboarding/<id>. The plain-text part
// says the same. Only to the admins (ADMIN_EMAILS, owner-alert.ts), never to
// founders. Their links are words they typed: shown as the host only,
// rel="noopener nofollow ugc", never fetched. Nothing in a URL but the id.
import type { Brand } from "./brand";
import { emailButton, emailLayout, MUTED_STYLE, type LaidOutHtml } from "./email-layout";
import { alertOwner } from "./owner-alert";
import { reserveDailyLimit } from "./caps";
import { escapeHtml as e, type Env } from "./types";

export interface CardRow {
  label: string;
  /** Plain text; "" shows a dash */
  value?: string;
  /** https addresses, shown by their host */
  links?: string[];
}
export interface AdminCard {
  brand: Brand;
  /** What happened, one line: "New sign-up", "An AI connected" */
  kind: string;
  person: { id: string; name?: string | null; email?: string | null; picture?: string | null };
  rows: CardRow[];
  /** Longer texts under the rows (the research's finding, its next step) */
  texts?: { label: string; text: string }[];
}

/** Where the button goes: the person on the admins' onboarding page (an
 *  admin page on firmkit.ai goes on to openpolsia.com: admin-guard.ts) */
export const onboardingUrl = (brand: Brand, userId: string): string => `https://${brand.siteDomain}/admin/onboarding/${encodeURIComponent(userId)}`;

/** A picture the card may show: an https address, or a small data: image (the research's photo) */
const PICTURE = /^(https:\/\/[^\s"'<>]{1,2000}|data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+=*)$/;
const pictureOf = (v: string | null | undefined): string | null => (v && v.length <= 70_000 && PICTURE.test(v) ? v : null);

export const hostOf = (link: string): string => {
  try {
    return new URL(link).hostname.replace(/^www\./, "") + new URL(link).pathname.replace(/\/+$/, "");
  } catch {
    return link;
  }
};
const httpsOnly = (links: string[] | undefined) => (links ?? []).filter((l) => /^https:\/\//.test(l));
/** Text typed by others (a name, an AI app's name) as one plain line: no
 *  control or invisible formatting characters, spaces collapsed, at most
 *  max characters. For subjects and both parts. */
export function plainLine(v: unknown, max = 80): string {
  const s = String(v ?? "").replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ").replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, max - 1).trimEnd() + "…" : s;
}
/** A longer text of ours or the research's: control characters out, its own length */
const plainText = (v: unknown, max = 1000) => plainLine(v, max);
/** Who the card is about: their name, else their address, else the id */
export const who = (p: AdminCard["person"]): string => plainLine(p.name) || plainLine(p.email, 120) || p.id;

/** The card's HTML (laid out) and text */
export function adminCard(c: AdminCard): { subject: string; html: LaidOutHtml; text: string } {
  const name = who(c.person);
  const email = plainLine(c.person.email, 120);
  const rowValue = (r: CardRow) => plainText(r.value, 400);
  const pic = pictureOf(c.person.picture);
  const initials = name.split(/[\s@.]+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join("") || "?";
  const url = onboardingUrl(c.brand, c.person.id);
  const face = pic
    ? `<img src="${e(pic)}" width="56" height="56" alt="" style="display:block;width:56px;height:56px;border-radius:50%;object-fit:cover;border:0">`
    : `<div style="width:56px;height:56px;border-radius:50%;background:#e4e2da;color:#555;font-weight:600;font-size:18px;line-height:56px;text-align:center">${e(initials)}</div>`;
  const head =
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 16px"><tr>` +
    `<td style="padding:0 14px 0 0;vertical-align:middle">${face}</td>` +
    `<td style="vertical-align:middle"><div class="el-muted" style="${MUTED_STYLE};text-transform:uppercase;letter-spacing:.04em">${e(c.kind)}</div>` +
    `<div style="font-size:18px;font-weight:700;line-height:1.3">${e(name)}</div>` +
    (email && email !== name ? `<div class="el-muted" style="${MUTED_STYLE}">${e(email)}</div>` : "") +
    `</td></tr></table>`;
  const value = (r: CardRow) => {
    const links = httpsOnly(r.links);
    const parts = [rowValue(r) ? e(rowValue(r)) : "", links.map((l) => `<a href="${e(l)}" rel="noopener nofollow ugc">${e(hostOf(l))}</a>`).join(", ")].filter(Boolean);
    return parts.join(" · ") || "–";
  };
  const rows =
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin:0 0 16px;font-size:14px;line-height:1.45">` +
    c.rows.map((r) => `<tr><td class="el-muted el-rule" style="${MUTED_STYLE};padding:6px 12px 6px 0;vertical-align:top;white-space:nowrap;border-top:1px solid #e6e4de">${e(r.label)}</td><td class="el-rule" style="padding:6px 0;vertical-align:top;border-top:1px solid #e6e4de">${value(r)}</td></tr>`).join("") +
    `</table>`;
  const texts = (c.texts ?? []).filter((t) => plainText(t.text)).map((t) => `<p style="font-size:14px"><strong>${e(t.label)}:</strong> ${e(plainText(t.text))}</p>`).join("");
  const html = emailLayout({ brand: c.brand, bodyHtml: head + rows + texts + emailButton(c.brand, "Open in onboarding", url), preheader: `${c.kind}: ${name}`, why: "To the admins only.", bv: false });
  const line = (r: CardRow) => {
    const links = httpsOnly(r.links);
    return `${r.label}: ${[rowValue(r), links.join(" ")].filter(Boolean).join(" · ") || "-"}`;
  };
  const text = [
    `${c.kind}: ${name}${email && email !== name ? ` (${email})` : ""}`,
    c.rows.map(line).join("\n"),
    ...(c.texts ?? []).filter((t) => plainText(t.text)).map((t) => `${t.label}: ${plainText(t.text)}`),
    `Open in onboarding: ${url}`
  ].join("\n\n");
  return { subject: `${c.kind}: ${name}`, html, text };
}

/** At most this many cards of one kind a day (past it: skipped) */
export const ADMIN_CARDS_PER_DAY = 200;

/** Sends the card to the admins, within the day's limit of its kind (cap);
 *  true when it went out. Never throws. */
export async function sendAdminCard(env: Pick<Env, "DB" | "ADMIN_EMAILS" | "RESEND_API_KEY">, cap: string, c: AdminCard, subject?: string): Promise<boolean> {
  try {
    if (!env.ADMIN_EMAILS || !env.RESEND_API_KEY) return false;
    if (!(await reserveDailyLimit(env.DB, cap, ADMIN_CARDS_PER_DAY).catch(() => false))) return false;
    const card = adminCard(c);
    return await alertOwner(env, null, subject ?? card.subject, card.html, undefined, { text: card.text, fromName: c.brand.name });
  } catch (err) {
    console.error("admin card not sent", String((err as Error)?.message || err).slice(0, 120));
    return false;
  }
}
