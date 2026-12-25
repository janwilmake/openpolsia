// The daily ideas email (sendIdeas, ideas.ts): first what waits for the
// founder's approval and what their routines did (news.ts), if anything;
// then for each idea the company,
// its status (our numbers, then one line of the AI's), the pitch and one
// button. The AI's words go in as plain text: one line each, escaped, and
// nothing in them becomes a link (a mail client makes "acme.com" one by
// itself), so only our own links can be clicked. Figures: the AI writes
// {visitors} and the like, we fill in the real ones (fillNumbers).
import { brandMail, type Brand } from "../brand";
import { fill, langTag, stringsOf, type Lang } from "../strings";
import { emailButton, emailLayout, MUTED_STYLE, type LaidOutHtml } from "../email-layout";
import { escapeHtml } from "../types";
import { INBOX_PATH } from "../confirmations";
import { moneyLine, type Numbers } from "./facts";
import type { News, RoutineNews } from "./news";

/** Outside text as one line: no control, invisible or direction characters */
export const oneLine = (v: unknown): string =>
  String(v ?? "")
    .replace(/[\s\u2028\u2029]+/g, " ")
    .replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cn}]/gu, "")
    .replace(/ {2,}/g, " ")
    .trim();

/** A word joiner (invisible) after each dot, @, colon and slash inside a
 *  word: the text reads the same, but no mail client links it */
export const unlinked = (s: string): string => s.replace(/(?<=\S)[.@:/。．](?=\S)/gu, "$&\u2060");

export const NUMBERS = ["visitors", "visitorsBefore", "signups", "signupsBefore", "revenue", "revenueBefore"] as const;
const numberText = (n: Numbers, key: (typeof NUMBERS)[number], lang: Lang): string => {
  const v = n[key];
  return typeof v === "number" ? v.toLocaleString(langTag(lang)) : moneyLine(v, key === "revenue" ? n.revenueBefore : n.revenue);
};
export const fillNumbers = (s: string, n: Numbers, lang: Lang): string => s.replace(/\{(\w+)\}/g, (m, k) => ((NUMBERS as readonly string[]).includes(k) ? numberText(n, k as (typeof NUMBERS)[number], lang) : m));

/** What is wrong with a text's figures, or null: a number that isn't ours
 *  (a company's own name may have one), or a {name} we don't know */
export function figureProblem(s: string, companyNames: string[]): string | null {
  let t = s;
  for (const name of [...companyNames].sort((a, b) => b.length - a.length)) if (name) t = t.split(name).join(" ");
  const unknown = [...t.matchAll(/\{([^}]*)\}/g)].map((m) => m[1]).find((k) => !(NUMBERS as readonly string[]).includes(k));
  if (unknown !== undefined) return `{${unknown.slice(0, 30)}} isn't one of ours`;
  return /(?<![\p{L}\p{N}])\p{N}/u.test(t) ? "has a figure in it" : null;
}

export interface EmailIdea {
  company: { id: string; name: string };
  /** ISO, or null: unknown */
  lastActive: string | null;
  numbers: Numbers;
  status: string;
  title: string;
  pitch: string;
  button: string;
  url: string;
}

/** "Last active yesterday · 7 days: visitors 41 (was 30) · forms sent 2 (was 1)": ours,
 *  only what isn't zero, and no "was" for a company that is new here */
export function statusLine(i: Pick<EmailIdea, "lastActive" | "numbers">, lang: Lang, now: number): string {
  const s = stringsOf(lang).ideas;
  const parts: string[] = [];
  if (i.lastActive) {
    const days = Math.max(0, Math.round((Date.parse(new Date(now).toISOString().slice(0, 10)) - Date.parse(i.lastActive.slice(0, 10))) / 86400_000));
    parts.push(fill(s.active, { when: new Intl.RelativeTimeFormat(langTag(lang), { numeric: "auto" }).format(-days, "day") }));
  }
  const n = i.numbers;
  const t = (k: (typeof NUMBERS)[number]) => numberText(n, k, lang);
  const was = (k: (typeof NUMBERS)[number], known = n.measuredBefore) => (known ? fill(s.was, { before: t(k) }) : "");
  const week = [
    ...(n.visitors || n.visitorsBefore ? [fill(s.visitors, { n: t("visitors") }) + was("visitorsBefore")] : []),
    ...(n.signups || n.signupsBefore ? [fill(s.signups, { n: t("signups") }) + was("signupsBefore")] : []),
    ...(n.revenue.length || n.revenueBefore.length ? [fill(s.revenue, { n: t("revenue") }) + was("revenueBefore", n.measuredBefore || !!n.revenueBefore.length)] : [])
  ];
  if (week.length) parts.push(s.week + week.join(" · "));
  return parts.join(" · ");
}

/** A company nobody visits or works on: its email offers to delete it */
const left = (i: Pick<EmailIdea, "lastActive" | "numbers">, now: number): boolean => i.numbers.quiet && !!i.lastActive && now - Date.parse(i.lastActive) >= 7 * 86400_000;

const RULE_STYLE = "margin:0 0 24px;padding:0 0 4px;border-bottom:1px solid #e6e4de";
const H2_STYLE = "margin:0 0 12px;font-size:20px;line-height:1.3";

/** Where it is deleted: the dashboard, whose bin asks the founder's AI */
export const deleteUrl = (brand: Brand): string => `https://${brand.siteDomain}/dashboard`;

/** What a routine did at one company: our numbers, unless an idea below has them */
export type EmailNews = Omit<News, "did"> & { did: (RoutineNews & { numbers: Numbers | null })[] };

/** The subject of an email without ideas */
export function newsSubject(n: News, lang: Lang): string {
  const s = stringsOf(lang).ideas;
  if (!n.did.length) return fill(s.waiting, { n: n.waiting.toLocaleString(langTag(lang)) });
  return n.did.length === 1 ? `${oneLine(n.did[0].company.name)}: ${s.didAt}` : s.did;
}

export function ideasEmail(o: { brand: Brand; lang: Lang; news?: EmailNews; ideas: EmailIdea[]; stopUrl: string; now: number; /** Several emails did nothing: ask what would */ ask?: boolean; /** The one to see what it is like: the button that turns it on */ turnOn?: string }): { text: string; html: LaidOutHtml } {
  const s = stringsOf(o.lang).ideas;
  const e = escapeHtml;
  const text: string[] = [];
  let html = "";
  if (o.news?.waiting) {
    const line = fill(s.waiting, { n: o.news.waiting.toLocaleString(langTag(o.lang)) });
    const url = `https://${o.brand.siteDomain}${INBOX_PATH}`;
    text.push(line, `${s.approvals}: ${url}`, "", "---", "");
    html += `<div class="el-rule" style="${RULE_STYLE}"><h2 style="${H2_STYLE}">${e(line)}</h2>${emailButton(o.brand, s.approvals, url)}</div>`;
  }
  if (o.news?.did.length) {
    text.push(s.did, "");
    html += `<div class="el-rule" style="${RULE_STYLE}"><h2 style="${H2_STYLE}">${e(s.did)}</h2>`;
    for (const d of o.news.did) {
      const name = unlinked(oneLine(d.company.name));
      const ours = d.numbers ? statusLine({ lastActive: null, numbers: d.numbers }, o.lang, o.now) : "";
      const lines = [...d.lines.map((l) => unlinked(l.failed ? fill(s.failed, { what: l.text }) : l.text)), ...(d.more ? [fill(s.more, { n: String(d.more) })] : [])];
      text.push(name, ...(ours ? [ours] : []), ...lines.map((l) => `- ${l}`), "");
      html +=
        `<div style="font-size:14px;font-weight:700">${e(name)}</div>${ours ? `<div class="el-muted" style="${MUTED_STYLE}">${e(ours)}</div>` : ""}` +
        `<ul style="margin:6px 0 18px;padding:0 0 0 20px">${lines.map((l) => `<li style="margin:0 0 6px">${e(l)}</li>`).join("")}</ul>`;
    }
    text.push("---", "");
    html += "</div>";
  }
  for (const i of o.ideas) {
    const [name, status, title, pitch, button] = [i.company.name, i.status, i.title, i.pitch, i.button].map(unlinked);
    const ours = statusLine(i, o.lang, o.now);
    const remove = left(i, o.now) ? fill(s.remove, { company: name }) : "";
    const del = deleteUrl(o.brand);
    text.push(name, ...(ours ? [ours] : []), ...(status ? [status] : []), "", title, pitch, "", `${button}: ${i.url}`, "", ...(remove ? [`${remove}: ${del}`, ""] : []), "---", "");
    html +=
      `<div class="el-rule" style="${RULE_STYLE}"><div style="font-size:14px;font-weight:700">${e(name)}</div><div class="el-muted" style="${MUTED_STYLE}">${[ours, status].filter(Boolean).map(e).join("<br>")}</div>` +
      `<h2 style="margin:14px 0 6px;font-size:20px;line-height:1.3">${e(title)}</h2><p>${e(pitch)}</p>${emailButton(o.brand, button, i.url)}${remove ? `<p><a href="${e(del)}" class="el-muted" style="${MUTED_STYLE}">${e(remove)}</a></p>` : ""}</div>`;
  }
  if (o.ask) {
    text.push(s.ask, "");
    html += `<p>${e(s.ask)}</p>`;
  }
  if (o.turnOn) {
    text.push(`${s.everyDay}: ${o.turnOn}`, "");
    html += emailButton(o.brand, s.everyDay, o.turnOn);
  }
  const [before, after] = s.footer.split("{stop}");
  text.push(`${before}${s.stop}: ${o.stopUrl}`);
  html += `<p class="el-muted" style="${MUTED_STYLE}">${e(before)}<a href="${e(o.stopUrl)}" class="el-muted" style="${MUTED_STYLE}">${e(s.stop)}</a>${e(after)}</p>`;
  return {
    text: text.join("\n"),
    html: emailLayout({ brand: o.brand, bodyHtml: html, lang: langTag(o.lang), now: o.now })
  };
}

export const ideasAddress = (brand: Brand): string => brandMail(brand).ideas;
