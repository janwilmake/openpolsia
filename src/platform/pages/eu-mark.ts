// The EU mark: a small EU flag next to a company stored in the EU
// (company.region = 'eu', company-region.ts, research/eu-region.md),
// wherever the founder sees their companies: /dashboard's rows, the
// company page's header (account-pages.ts) and /billing's company chips
// (payments/pages/billing.ts). Inline SVG, no script: the hover text is
// the title attribute; it goes to the EU row of /security (#eu).
import { escapeHtml } from "../types";

/** The hover text: what is stored where, no legal claim (Stripe and mail
 *  stay outside the EU; compliance is the founder's use) */
export const EU_MARK_TEXT = "Stored in the EU: this company's files, data and app databases stay in Cloudflare's EU jurisdiction. Helps with GDPR.";
export const EU_MARK_LABEL = "Stored in the EU";
export const EU_MARK_HREF = "/security#eu";

/** 12 yellow five-point stars in a circle on EU blue, rounded */
const STARS = Array.from({ length: 12 }, (_, k) => {
  const a = (k * Math.PI) / 6;
  const cx = 12 + 7 * Math.sin(a);
  const cy = 12 - 7 * Math.cos(a);
  const pts = Array.from({ length: 10 }, (_, j) => {
    const r = j % 2 ? 0.7 : 1.7;
    const b = (j * Math.PI) / 5;
    return `${(cx + r * Math.sin(b)).toFixed(2)},${(cy - r * Math.cos(b)).toFixed(2)}`;
  });
  return `<polygon points="${pts.join(" ")}"/>`;
}).join("");
const FLAG = `<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" focusable="false"><rect width="24" height="24" rx="5" fill="#003399"/><g fill="#ffcc00">${STARS}</g></svg>`;

/** The pages' CSS for the mark */
export const EU_MARK_CSS = `.eu{display:inline-flex;flex:none;vertical-align:middle;margin-left:6px;line-height:0;text-decoration:none}.eu svg{display:block;width:14px;height:14px;border-radius:4px}`;

/** The mark for an EU company, else "". In a link already (a chip): plain,
 *  link: false (no link in a link). */
export function euMark(eu: boolean | undefined, o: { link?: boolean } = {}): string {
  if (!eu) return "";
  const attrs = `class="eu" title="${escapeHtml(EU_MARK_TEXT)}" aria-label="${escapeHtml(EU_MARK_LABEL)}"`;
  return o.link === false ? `<span ${attrs} role="img">${FLAG}</span>` : `<a ${attrs} href="${EU_MARK_HREF}">${FLAG}</a>`;
}

/** Which of these companies are stored in the EU: one read. Before
 *  migration 0188 (no region column): none. */
export async function euCompanyIds(db: D1Database, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  try {
    const { results } = await db
      .prepare(`SELECT id FROM "company" WHERE region = 'eu' AND id IN (SELECT value FROM json_each(?1))`)
      .bind(JSON.stringify(ids))
      .all<{ id: string }>();
    return new Set((results || []).map((r) => String(r.id)));
  } catch (e) {
    if (!/no such column: region/i.test(String(e))) console.error("eu mark: regions not read", String(e).slice(0, 200));
    return new Set();
  }
}
