// One look for our own emails to people (platform mail, both brands): the
// brand's logo and name at the top, the body in one column (at most 600 px,
// the system font at 16 px), links and the one button in the brand's accent,
// and a small grey footer: the brand, who runs it, the site and, when the
// caller gives one, why they get this email. Letter-like: no banners, no
// grids. The plain-text part of each email is the caller's, unchanged.
//
// Every platform email with an HTML part goes through emailLayout: its
// answer is the only LaidOutHtml, and PlatformEmail.html (mail.ts) takes only
// that, so raw HTML to sendPlatformEmail fails the typecheck. The check set
// email-layout (scripts/email-layout-test.ts) renders each one in both brands
// and fails on email HTML written anywhere else in src/ (its list says which
// files may, and why: apps' and founders' own mail, alerts to the admins).
//
// Mail clients: tables for the frame and the button (Outlook), styles inline
// with the dark-mode colours in a <style> on top (clients that drop it keep
// the light ones: dark text on white, never white on white), color-scheme
// meta for Apple Mail and Outlook's dark mode.
import { env as workerEnv } from "cloudflare:workers";
import { brandText, type Brand, type BrandId } from "./brand";
import { BV, BV_ALL_FROM, partyOf } from "./entity";
import { escapeHtml, type Env } from "./types";

/** Email HTML made by emailLayout, the only kind a platform email sends */
export type LaidOutHtml = string & { readonly __emailLayout: true };

/** In each laid-out email: what the check looks for */
export const LAYOUT_MARK = "data-email-layout";

const FONT = `-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif`;
/** The one colour of a brand's links and button: the site's green
 *  (public/mcp.html --forest), and the one for dark mode */
export const ACCENT: Record<BrandId, { light: string; dark: string }> = {
  openpolsia: { light: "#2f5d46", dark: "#8fc3a5" },
  firmkit: { light: "#2f5d46", dark: "#8fc3a5" }
};
const INK = "#14130f";
const MUTED = "#6b6a62";
const RULE = "#e6e4de";

/** The logo on the brand's own site (logo.ts serves it on every host): a
 *  PNG, as Gmail and Outlook show no SVG */
export const logoUrl = (brand: Brand): string => `https://${brand.siteDomain}/logo-512.png`;

/** The BV and its address in the footer, on its account's mail: each one
 *  made since BV_FROM, and every one from BV_ALL_FROM (entity.ts). On mail
 *  to an account still with W, or to someone without one, nobody is named
 *  (notices.ts moveProblem keeps the BV's name out of W's mail too). */
const BV_LINE = `${BV.name}, ${BV.address.replace(/, the Netherlands$/, "")} · `;
/** Where the footer's party goes when the email is sent (finishEmail) */
const PARTY = "<!--el-party-->";

/** The footer's line starts with this and ends on the site: how an answer
 *  that quotes it is read (ideas/replies.ts) */
export const footerStart = (brand: Brand): string => `${brand.name} · `;

/** The one button of an email (a table: Outlook shows no padding on a
 *  link), in the brand's accent. label: plain text. */
export function emailButton(brand: Brand, label: string, url: string): string {
  const e = escapeHtml;
  return (
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 20px"><tr>` +
    `<td class="el-btn" bgcolor="${ACCENT[brand.id].light}" style="border-radius:999px;background:${ACCENT[brand.id].light}">` +
    `<a href="${e(url)}" class="el-btn-a" style="display:inline-block;padding:12px 22px;border-radius:999px;font-family:${FONT};font-size:15px;font-weight:600;line-height:1.2;color:#ffffff;text-decoration:none">${e(label)}</a>` +
    `</td></tr></table>`
  );
}

/** A line to paste (a URL, a command): monospace on a light grey. */
export function emailCode(code: string): string {
  return `<p class="el-code" style="margin:0 0 16px;padding:10px 14px;background:#f3f2ee;border-radius:6px;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:14px;word-break:break-all">${escapeHtml(code)}</p>`;
}

/** Small grey text in the body (a note under a link, the reminder count) */
export const MUTED_STYLE = `color:${MUTED};font-size:13px`;

export interface EmailLayout {
  brand: Brand;
  /** The body, HTML the caller escaped (p, ul, a, strong, emailButton,
   *  emailCode). Classes for dark mode: el-muted on grey text, el-rule on a
   *  line between parts */
  bodyHtml: string;
  /** The line a mail app shows after the subject, plain text */
  preheader?: string;
  /** One line in the footer: why they get this email, plain text */
  why?: string;
  /** The html lang (a BCP 47 tag) */
  lang?: string;
  /** The account is the BV's. Left out: looked up as the email is sent
   *  (finishEmail), the BV from BV_ALL_FROM */
  bv?: boolean;
  now?: number;
}

/** The whole email HTML around the body. */
export function emailLayout(o: EmailLayout): LaidOutHtml {
  const e = escapeHtml;
  const b = o.brand;
  const party = o.bv || (o.now ?? Date.now()) >= Date.parse(BV_ALL_FROM) ? e(BV_LINE) : o.bv === false ? "" : PARTY;
  const css =
    `:root{color-scheme:light dark;supported-color-schemes:light dark}` +
    `body{margin:0;padding:0;-webkit-text-size-adjust:100%;text-size-adjust:100%}` +
    `.el-body p{margin:0 0 16px}.el-body ul,.el-body ol{margin:0 0 16px;padding-left:22px}.el-body li{margin:0 0 6px}` +
    `.el-body a{color:${ACCENT[b.id].light}}.el-foot a{color:${MUTED}}` +
    `@media (prefers-color-scheme:dark){` +
    `body,.el-bg{background:#161614!important}.el-ink,.el-body{color:#ecebe5!important}` +
    `.el-muted,.el-foot,.el-foot a{color:#9a9a92!important}.el-foot,.el-rule{border-color:#34332f!important}` +
    `.el-body a{color:${ACCENT[b.id].dark}!important}.el-body a.el-muted{color:#9a9a92!important}.el-btn{background:${ACCENT[b.id].dark}!important}.el-body a.el-btn-a{color:#10261a!important}` +
    `.el-code{background:#262622!important}\n}`;
  const pre = o.preheader ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all">${e(o.preheader)}</div>` : "";
  const footer = `${e(footerStart(b))}${party}<a href="https://${b.siteDomain}/" style="color:${MUTED}">${e(b.siteDomain)}</a>`;
  return (`<!doctype html><html lang="${e(o.lang || "en")}" ${LAYOUT_MARK}="1"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark"><style>${css}</style></head>` +
    `<body class="el-bg" style="margin:0;padding:0;background:#ffffff">${pre}` +
    `<table role="presentation" class="el-bg" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#ffffff"><tr><td align="center" style="padding:28px 16px 32px">` +
    `<!--[if mso]><table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px">` +
    `<tr><td style="padding:0 0 28px"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>` +
    `<td style="padding:0 10px 0 0;vertical-align:middle"><img src="${e(logoUrl(b))}" width="28" height="28" alt="${e(b.name)}" style="display:block;border:0;border-radius:7px"></td>` +
    `<td class="el-ink" style="vertical-align:middle;font-family:${FONT};font-size:16px;font-weight:700;color:${INK}">${e(b.name)}</td>` +
    `</tr></table></td></tr>` +
    `<tr><td class="el-body" style="font-family:${FONT};font-size:16px;line-height:1.6;color:${INK}">${o.bodyHtml}</td></tr>` +
    `<tr><td class="el-foot" style="padding:20px 0 0;border-top:1px solid ${RULE};font-family:${FONT};font-size:12px;line-height:1.6;color:${MUTED}">` +
    `${footer}${o.why ? `<br>${e(o.why)}` : ""}</td></tr>` +
    `</table><!--[if mso]></td></tr></table><![endif]-->` +
    `</td></tr></table></body></html>`) as LaidOutHtml;
}

/** True for HTML made by emailLayout (for the checks). */
export const isLaidOut = (html: unknown): boolean => typeof html === "string" && html.startsWith("<!doctype html>") && html.includes(`${LAYOUT_MARK}="1"`);

/** How an email made from its text looks: the one button (its link must be
 *  in the text), and whether that link is also written out under it. */
export interface Look {
  button?: { label: string; url: string };
  fullLink?: boolean;
  why?: string;
  lang?: string;
}

const URLS = /https:\/\/[^\s<>"]*[^\s<>".,;:!?)\]]/g;
const linked = (line: string): string => {
  let out = "", at = 0;
  for (const m of line.matchAll(URLS)) {
    out += `${escapeHtml(line.slice(at, m.index))}<a href="${escapeHtml(m[0])}">${escapeHtml(m[0])}</a>`;
    at = m.index + m[0].length;
  }
  return out + escapeHtml(line.slice(at));
};

/** An email's HTML from its text part, so both say the same: paragraphs,
 *  "- " lists, links. The line that ends on the button's link keeps its
 *  words and gets the button under it (words that are the label: only the
 *  button); a link inside a sentence stays there, the button follows. */
export function letterLayout(brand: Brand, text: string, look: Look = {}): LaidOutHtml {
  const btn = look.button;
  const withUrl = (l: string) => !!btn && [...l.matchAll(URLS)].some((m) => m[0] === btn.url);
  let placed = false;
  const button = (): string => {
    placed = true;
    const e = escapeHtml;
    return emailButton(brand, btn!.label, btn!.url) + (look.fullLink ? `<p class="el-muted" style="${MUTED_STYLE};word-break:break-all"><a href="${e(btn!.url)}" class="el-muted" style="${MUTED_STYLE}">${e(btn!.url)}</a></p>` : "");
  };
  const body = text.trim().split(/\n\s*\n/).map((block) => {
    let html = "", p: string[] = [], li: string[] = [];
    const flush = () => {
      if (p.length) html += `<p>${p.join("<br>")}</p>`;
      if (li.length) html += `<ul>${li.map((l) => `<li>${l}</li>`).join("")}</ul>`;
      p = [], li = [];
    };
    let after = false;
    for (const l of block.split("\n")) {
      if (!placed && !after && withUrl(l) && !/^\s*- /.test(l)) {
        const words = l.trim().endsWith(btn!.url) ? l.trim().slice(0, -btn!.url.length).trim() : null;
        if (words === null) p.push(linked(l)), (after = true);
        else {
          if (words && words.replace(/:$/, "").toLowerCase() !== btn!.label.toLowerCase()) p.push(linked(words));
          flush();
          html += button();
        }
      } else if (/^\s*- /.test(l)) {
        if (p.length) flush();
        li.push(linked(l.replace(/^\s*- /, "")));
      } else {
        if (li.length) flush();
        p.push(linked(l));
      }
    }
    flush();
    return html + (after ? button() : "");
  });
  return emailLayout({ brand, bodyHtml: body.join(""), why: look.why, lang: look.lang });
}

/** The recipient's account is the BV's (entity.ts partyOf); no account, or
 *  not known: no */
async function bvAccount(to: string): Promise<boolean> {
  const env = workerEnv as unknown as Partial<Env>;
  const read = () => env.DB!.prepare(`SELECT "createdAt" AS at FROM "user" WHERE lower(email) = ?`).bind(to.toLowerCase()).first<{ at: string }>();
  const u = env.DB && env.BV_FROM ? await read().catch(read).catch(() => null) : null;
  return !!u && partyOf({ BV_FROM: env.BV_FROM! }, u.at) === BV;
}

/** The HTML part as it is sent (mail.ts platformEmailOutcome): made from
 *  the text when the caller gave a look, the footer's party filled in. */
export async function finishEmail(o: { brand: Brand; to: string; text: string; html?: string; look?: Look }): Promise<string | undefined> {
  // (a text in the brand's words has its link in them too)
  const button = o.look?.button && { ...o.look.button, url: o.text.includes(o.look.button.url) ? o.look.button.url : brandText(o.look.button.url, o.brand) };
  const html = o.html ?? (o.look ? letterLayout(o.brand, o.text, { ...o.look, button }) : undefined);
  return html?.includes(PARTY) ? html.replace(PARTY, (await bvAccount(o.to)) ? escapeHtml(BV_LINE) : "") : html;
}
