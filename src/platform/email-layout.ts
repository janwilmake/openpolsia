// One look for our own emails to people (platform mail, both brands): the
// brand's logo and name at the top, the body in one column (at most 600 px,
// the system font at 16 px), links and the one button in the brand's accent,
// and a small grey footer: the brand, who runs it, the site and, when the
// caller gives one, why they get this email. Letter-like: no banners, no
// grids. The plain-text part of each email is the caller's, unchanged.
//
// Every platform email has it. Most are written as text only: their HTML is
// made from that text as they are sent (finishEmail, letterLayout), so both
// parts say the same. In the HTML the words are the link and an address is
// never written out (EmailLink; the check set email-layout has the few that
// are, with why). A few write their own body and call emailLayout: its
// answer is the only LaidOutHtml, and PlatformEmail.html (mail.ts) takes only
// that, so raw HTML to sendPlatformEmail fails the typecheck. A letter from
// Jan himself (personal) has no look: it reads as one person's mail. The check
// set email-layout (scripts/email-layout-test.ts) fails on email sent around
// this, and lists the letters and the other doors with their reasons (apps'
// and founders' own mail, alerts to the admins).
//
// Mail clients: tables for the frame and the button (Outlook), styles inline
// with the dark-mode colours in a <style> on top (clients that drop it keep
// the light ones: dark text on white, never white on white), color-scheme
// meta for Apple Mail and Outlook's dark mode.
import { env as workerEnv } from "cloudflare:workers";
import { dbOf } from "./db-read-only";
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
    `<tr><td class="el-body" style="font-family:${FONT};font-size:16px;line-height:1.6;color:${INK};word-break:break-word;overflow-wrap:anywhere">${o.bodyHtml}</td></tr>` +
    `<tr><td class="el-foot" style="padding:20px 0 0;border-top:1px solid ${RULE};font-family:${FONT};font-size:12px;line-height:1.6;color:${MUTED}">` +
    `${footer}${o.why ? `<br>${e(o.why)}` : ""}</td></tr>` +
    `</table><!--[if mso]></td></tr></table><![endif]-->` +
    `</td></tr></table></body></html>`) as LaidOutHtml;
}

/** True for HTML made by emailLayout (for the checks). */
export const isLaidOut = (html: unknown): html is LaidOutHtml => typeof html === "string" && html.startsWith("<!doctype html>") && html.includes(`${LAYOUT_MARK}="1"`);

/** An address in an email's text and what the HTML shows instead: the words
 *  are the link. Only our code writes these: an address that isn't in the
 *  list (in a company's name, an AI's update, a customer's words) stays
 *  written out, so nobody else's words ever hide where a link goes. */
export interface EmailLink {
  /** As in the text */
  url: string;
  /** Words before it on its line, as in the text: they become the link */
  words?: string;
  /** The main link, on a button with these words: the first such address in
   *  the text. Two for one address: the one the text says before it */
  button?: string;
  /** With button, for what signs in or confirms: also written out, small, so they see where it goes or can copy it */
  full?: boolean;
  /** Shown in its place, for an address that is the news itself (a domain's name) */
  show?: string;
}

/** How an email made from its text looks */
export interface Look {
  links?: EmailLink[];
  /** Short for a first link that is the button (connect-welcome.ts) */
  button?: { label: string; url: string };
  why?: string;
  lang?: string;
}

const URLS = /https:\/\/[^\s<>"]*[^\s<>".,;:!?)\]]/g;
const isItem = (line: string): boolean => /^\s*- /.test(line);
const anchor = (url: string, words: string): string => `<a href="${escapeHtml(url)}">${escapeHtml(words)}</a>`;

/** The words right before an address: "Off now. Turn it on: " is "Turn it
 *  on", with "Off now." before it. Also for one of our own texts with the
 *  address still to be filled in (wordsFor) */
function clause(before: string): { rest: string; words: string } {
  const t = led(before).colon;
  // The last sentence that ended before it (a loop: the text can be anyone's, and as long)
  let i = t.length - 1;
  while (i > 0 && !(/\s/.test(t[i]) && ".?!".includes(t[i - 1]))) i--;
  return i > 0 ? { rest: t.slice(0, i), words: t.slice(i).trim() } : { rest: "", words: t.trim() };
}
/** What was before an address, without what led to it: its colon, and "at" too */
function led(before: string): { colon: string; all: string; was: boolean } {
  const t = before.trimEnd(), colon = t.endsWith(":") ? t.slice(0, -1).trimEnd() : t;
  const all = /\sat$/.test(colon) ? colon.slice(0, -3).trimEnd() : colon;
  return { colon, all, was: all !== t };
}
/** In a text of ours (strings/), the words before this address: they are
 *  the link in every language */
export const wordsFor = (template: string, address: string): string => {
  const line = template.split("\n").find((l) => l.includes(address)) ?? "";
  return clause(line.slice(0, line.indexOf(address)).replace(/^- /, "")).words;
};

/** A line as HTML: the words of ours as links, any other address as it is.
 *  gone: this address only goes (the button under it has it). Once through
 *  the line, however long and however many addresses (it can be anyone's) */
function linked(line: string, links: EmailLink[], gone?: string): string {
  const end = line.trimEnd().length;
  // held: what stays between the words and their address, still to be written
  let out = "", held = "", at = 0;
  for (const m of line.matchAll(URLS)) {
    if (m.index < at) continue;
    const [url] = m, before = held + line.slice(at, m.index);
    held = "";
    at = m.index + url.length;
    const ours = links.filter((l) => l.url === url);
    const l = url === gone ? { words: "" } : ours.find((l) => l.words && before.includes(l.words));
    if (!l) {
      out += escapeHtml(before) + anchor(url, ours.find((l) => l.show)?.show ?? url);
      continue;
    }
    if (url === gone) gone = undefined;
    const w = l.words ? before.lastIndexOf(l.words) : 0, head = before.slice(0, w), between = before.slice(w + l.words!.length);
    const whole = !out && !head;
    out += escapeHtml(head) + (l.words ? anchor(url, l.words) : "");
    if (between.endsWith("(")) {
      // "(https://...)" goes, "(https://..., section 5)" keeps the rest
      held = led(between.slice(0, -1)).all;
      if (line[at] === ")") at++;
      else {
        held += " (";
        if (",;".includes(line[at] || " ")) at++;
        while (at < end && /\s/.test(line[at])) at++;
      }
    } else {
      const was = led(between);
      // (words that are the whole line need no full stop)
      held = was.all + (was.was && at >= end && !whole ? "." : "");
    }
  }
  return out + escapeHtml(held + line.slice(at));
}

/** A letter from a person (PlatformEmail.personal): paragraphs, the words
 *  as links, nothing else, as from anyone's mail app */
function personLetter(text: string, links: EmailLink[]): string {
  return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px">${text.trim().split(/\n\s*\n/).map((b) => `<p>${b.split("\n").map((l) => linked(l, links)).join("<br>")}</p>`).join("")}</div>`;
}

/** An email's HTML from its text part, so both say the same: paragraphs,
 *  "- " lists, the words as links, one button. The words on the button
 *  aren't said twice. */
export function letterLayout(brand: Brand, text: string, look: Look = {}): LaidOutHtml {
  const links = look.links ?? [];
  let placed = false;
  const button = (l: EmailLink): string => {
    placed = true;
    return emailButton(brand, l.button!, l.url) + (l.full ? `<p class="el-full" style="${MUTED_STYLE};word-break:break-all"><a href="${escapeHtml(l.url)}" class="el-muted" style="${MUTED_STYLE}">${escapeHtml(l.url)}</a></p>` : "");
  };
  let html = "";
  for (const block of text.trim().split(/\n\s*\n/)) {
    let p: string[] = [], li: string[] = [];
    const flush = () => {
      if (p.length) html += `<p>${p.join("<br>")}</p>`;
      if (li.length) html += `<ul>${li.map((l) => `<li>${l}</li>`).join("")}</ul>`;
      p = [], li = [];
    };
    for (const line of block.split("\n").map((l) => l.trim())) {
      if (isItem(line)) {
        if (p.length) flush();
        li.push(linked(line.replace(/^- /, ""), links));
        continue;
      }
      if (li.length) flush();
      const urls: string[] = line.match(URLS) ?? [];
      const onIt = (l: EmailLink) => clause(line.slice(0, line.indexOf(l.url))).words.toLowerCase() === l.button!.toLowerCase();
      const mains = placed ? [] : links.filter((l) => l.button && urls.includes(l.url));
      const main = mains.find(onIt) ?? mains[0];
      if (!main) {
        if (line) p.push(linked(line, links));
        continue;
      }
      const at = line.indexOf(main.url);
      const before = line.slice(0, at), after = line.slice(at + main.url.length);
      const rest = after.replace(/^[.,;]?\s*/, "");
      if (onIt(main)) {
        const said = clause(before).rest;
        if (said) p.push(linked(said, links));
        flush();
        html += button(main);
        if (rest) p.push(linked(rest, links));
        continue;
      }
      const said = rest ? linked(line, links, main.url) : linked(before.trim(), links);
      if (said) p.push(said);
      flush();
      html += button(main);
    }
    flush();
  }
  return emailLayout({ brand, bodyHtml: html, why: look.why, lang: look.lang });
}

/** The recipient's account is the BV's (entity.ts partyOf); no account, or
 *  not known: no */
async function bvAccount(to: string): Promise<boolean> {
  const env = workerEnv as unknown as Partial<Env>;
  const db = dbOf(env);
  const read = () => db!.prepare(`SELECT "createdAt" AS at FROM "user" WHERE lower(email) = ?`).bind(to.toLowerCase()).first<{ at: string }>();
  const u = db && env.BV_FROM ? await read().catch(read).catch(() => null) : null;
  return !!u && partyOf({ BV_FROM: env.BV_FROM! }, u.at) === BV;
}

/** The HTML part as it is sent (mail.ts platformEmailOutcome): made from
 *  the text when the caller gave none, the footer's party filled in. */
export async function finishEmail(o: { brand: Brand; to: string; text: string; html?: string; look?: Look; personal?: boolean }): Promise<string> {
  // (a text in the brand's words has its links in them too)
  const b = o.look?.button;
  const links = [...(b ? [{ url: b.url, button: b.label }] : []), ...(o.look?.links ?? [])].map((l) => (o.text.includes(l.url) ? l : { ...l, url: brandText(l.url, o.brand) }));
  if (o.personal) return personLetter(o.text, links);
  const html = o.html ?? letterLayout(o.brand, o.text, { ...o.look, links });
  return html.includes(PARTY) ? html.replace(PARTY, (await bvAccount(o.to)) ? escapeHtml(BV_LINE) : "") : html;
}

/** The addresses a reader sees in an email's HTML, but for a line to copy
 *  (emailCode) and the one under a button (EmailLink.full) */
export const writtenOut = (html: string): string[] =>
  html
    .replace(/<(head|style)\b[^]*?<\/\1>|<!--[^]*?-->|<p class="el-(?:full|code)"[^]*?<\/p>/g, "")
    .replace(/<[^>]*>/g, " ")
    .match(/https?:\/\/[^\s<]+/g) ?? [];
