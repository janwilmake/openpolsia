// The interview's card on /dashboard (account-pages.ts), for someone
// without a company, a team or an AI: Start (the interview, first-run.ts)
// and a person under it. A module of its own, light: the page checks
// bundle account-pages.ts without the worker.
import { fill, stringsOf, type Lang } from "../strings";
import { escapeHtml as esc } from "../types";

/** In the dashboard's own look (.empty, .cta). brand: its name */
export function interviewCard(lang: Lang, brand: string): string {
  const t = stringsOf(lang);
  const s = t.interview;
  return `<h1>${esc(fill(s.title, { brand }))}</h1>
<div class="empty" lang="${lang}"><span class="muted">${esc(s.sub)}</span><a class="cta big" href="/start/interview">${esc(t.landing.start)}</a><span class="muted">${esc(s.person)} <a href="/call">${esc(s.call)}</a> · <a href="/waitlist/call">${esc(s.number)}</a></span></div>`;
}
