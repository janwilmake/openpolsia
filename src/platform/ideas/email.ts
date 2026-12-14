// The daily ideas email (sendIdeas, ideas.ts): for each idea the company,
// its status (our numbers, then one line of the AI's), the pitch and one
// button. The AI's words go in as plain text: one line each, escaped, and
// nothing in them becomes a link (a mail client makes "acme.com" one by
// itself), so only our own links can be clicked. Figures: the AI writes
// {visitors} and the like, we fill in the real ones (fillNumbers).
import { brandMail, type Brand } from "../brand";
import { fill, langTag, stringsOf, type Lang } from "../strings";
import { escapeHtml } from "../types";
import { moneyLine, type Numbers } from "./facts";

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

/** Where it is deleted: the dashboard, whose bin asks the founder's AI */
export const deleteUrl = (brand: Brand): string => `https://${brand.siteDomain}/dashboard`;

/** On the button itself: some mail apps drop the style sheet */
const BUTTON = "display:inline-block;padding:12px 20px;border-radius:999px;background:#1f5135;color:#ffffff;font-weight:600;text-decoration:none";
const CSS = `
body{margin:0;background:#fff;color:#1d1d1b}
.w{max-width:520px;margin:0 auto;padding:24px 18px 32px;font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
.i{padding:0 0 26px;margin:0 0 26px;border-bottom:1px solid #e6e4de}
.c{font-size:14px;font-weight:700}
.m{font-size:14px;color:#6a6862}
.i h2{margin:14px 0 6px;font-size:20px;line-height:1.3}
.i p{margin:0 0 16px}
.d{margin:16px 0 0;font-size:12.5px}
.d a,.f a{color:#6a6862}
.f{font-size:13px;color:#6a6862}
@media (prefers-color-scheme:dark){body{background:#161614!important;color:#f0efe9!important}.i{border-color:#34332f}.m,.f,.d a,.f a{color:#a9a69d!important}.b{background:#8fd0a8!important;color:#10261a!important}}`;

export function ideasEmail(o: { brand: Brand; lang: Lang; ideas: EmailIdea[]; stopUrl: string; now: number; /** Several emails did nothing: ask what would */ ask?: boolean; /** The one to see what it is like: the button that turns it on */ turnOn?: string }): { text: string; html: string } {
  const s = stringsOf(o.lang).ideas;
  const e = escapeHtml;
  const text: string[] = [];
  let html = "";
  for (const i of o.ideas) {
    const [name, status, title, pitch, button] = [i.company.name, i.status, i.title, i.pitch, i.button].map(unlinked);
    const ours = statusLine(i, o.lang, o.now);
    const remove = left(i, o.now) ? fill(s.remove, { company: name }) : "";
    const del = deleteUrl(o.brand);
    text.push(name, ...(ours ? [ours] : []), ...(status ? [status] : []), "", title, pitch, "", `${button}: ${i.url}`, "", ...(remove ? [`${remove}: ${del}`, ""] : []), "---", "");
    html +=
      `<div class="i"><div class="c">${e(name)}</div><div class="m">${[ours, status].filter(Boolean).map(e).join("<br>")}</div>` +
      `<h2>${e(title)}</h2><p>${e(pitch)}</p><a class="b" style="${BUTTON}" href="${e(i.url)}">${e(button)}</a>${remove ? `<div class="d"><a href="${e(del)}">${e(remove)}</a></div>` : ""}</div>`;
  }
  if (o.ask) {
    text.push(s.ask, "");
    html += `<p>${e(s.ask)}</p>`;
  }
  if (o.turnOn) {
    text.push(`${s.everyDay}: ${o.turnOn}`, "");
    html += `<p><a class="b" style="${BUTTON}" href="${e(o.turnOn)}">${e(s.everyDay)}</a></p>`;
  }
  const [before, after] = s.footer.split("{stop}");
  text.push(`${before}${s.stop}: ${o.stopUrl}`);
  html += `<div class="f">${e(before)}<a href="${e(o.stopUrl)}">${e(s.stop)}</a>${e(after)}</div>`;
  return {
    text: text.join("\n"),
    html: `<!doctype html><html lang="${langTag(o.lang)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark"><style>${CSS}</style></head><body><div class="w">${html}</div></body></html>`
  };
}

export const ideasAddress = (brand: Brand): string => brandMail(brand).ideas;
