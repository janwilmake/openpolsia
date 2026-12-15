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
import type { Brand } from "./brand";
import { BV, BV_ALL_FROM } from "./entity";
import { escapeHtml } from "./types";

/** Email HTML made by emailLayout, the only kind a platform email sends */
export type LaidOutHtml = string & { readonly __emailLayout: true };

/** In each laid-out email: what the check looks for */
export const LAYOUT_MARK = "data-email-layout";

const FONT = `-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif`;
const INK = "#14130f";
const MUTED = "#6b6a62";
const RULE = "#e6e4de";

/** The logo on the brand's own site (logo.ts serves it on every host): a
 *  PNG, as Gmail and Outlook show no SVG */
export const logoUrl = (brand: Brand): string => `https://${brand.siteDomain}/logo-512.png`;

/** Who runs the service, for the footer: the BV, once every account is
 *  its (entity.ts BV_ALL_FROM); before that some are still W's, so none is
 *  named (notices.ts moveProblem keeps the BV's name out of their mail too). */
export function footerParty(now = Date.now()): string | null {
  return now >= Date.parse(BV_ALL_FROM) ? `${BV.name}, ${BV.address.replace(/, the Netherlands$/, "")}` : null;
}

/** The footer's line starts with this and ends on the site: how an answer
 *  that quotes it is read (ideas/replies.ts) */
export const footerStart = (brand: Brand): string => `${brand.name} · `;

/** The one button of an email (a table: Outlook shows no padding on a
 *  link), in the brand's accent. label: plain text. */
export function emailButton(brand: Brand, label: string, url: string): string {
  const e = escapeHtml;
  return (
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 20px"><tr>` +
    `<td class="el-btn" bgcolor="${brand.accent.light}" style="border-radius:999px;background:${brand.accent.light}">` +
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
  /** For the footer's party (footerParty) */
  now?: number;
}

/** The whole email HTML around the body. */
export function emailLayout(o: EmailLayout): LaidOutHtml {
  const e = escapeHtml;
  const b = o.brand;
  const party = footerParty(o.now);
  const css =
    `:root{color-scheme:light dark;supported-color-schemes:light dark}` +
    `body{margin:0;padding:0;-webkit-text-size-adjust:100%;text-size-adjust:100%}` +
    `.el-body p{margin:0 0 16px}.el-body ul,.el-body ol{margin:0 0 16px;padding-left:22px}.el-body li{margin:0 0 6px}` +
    `.el-body a{color:${b.accent.light}}.el-foot a{color:${MUTED}}` +
    `@media (prefers-color-scheme:dark){` +
    `body,.el-bg{background:#161614!important}.el-ink,.el-body{color:#ecebe5!important}` +
    `.el-muted,.el-foot,.el-foot a{color:#9a9a92!important}.el-foot,.el-rule{border-color:#34332f!important}` +
    `.el-body a{color:${b.accent.dark}!important}.el-body a.el-muted{color:#9a9a92!important}.el-btn{background:${b.accent.dark}!important}.el-body a.el-btn-a{color:#10261a!important}` +
    `.el-code{background:#262622!important}\n}`;
  const pre = o.preheader ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all">${e(o.preheader)}</div>` : "";
  const footer = `${e(footerStart(b))}${party ? `${e(party)} · ` : ""}<a href="https://${b.siteDomain}/" style="color:${MUTED}">${e(b.siteDomain)}</a>`;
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
