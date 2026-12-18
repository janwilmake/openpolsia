// The first run's two pages (first-run.ts), in the start flow's look
// (start-pages.ts shell), light and dark, every text in strings/
// (interview). Links and plain forms: they work without script; the one
// small script only copies.
//
// /start/interview: Claude and Grok Bot, big, each opening the founder's own
// AI with the message filled in (through /start/interview/go/<ai>, which
// counts the click); right under them a person instead (Jan's /call, or a
// number Jan calls: /waitlist/call); then the message and the whole
// interview to copy for another AI, and the paste page.
// /start/plan: the summary and the plan their AI wrote, pasted and kept.
import type { Brand } from "../brand";
import { fill, stringsOf, type Lang } from "../strings";
import { CLIENTS } from "./clients";
import { icon, logo, esc } from "./site-kit";
import { copyBox, copyScript, shell } from "./start-pages";
import type { PlanError } from "../first-run";

export interface FirstRunView {
  brand: Brand;
  lang: Lang;
  nonce: string;
  phone: boolean;
  path: string;
}

const CSS = `
.opts.big .opt{min-height:84px;font-size:21px}
.opts.big .opt .tile{width:50px;height:50px;border-radius:13px}
.opts.big .opt .tile .logo{width:27px;height:27px}
.opts.big+.note{margin-top:10px}
.person{margin-top:14px;font-size:16px}
.person a{color:var(--forest);font-weight:600}
.more{margin-top:30px;border-top:1px solid var(--rule);padding-top:18px}
textarea.line{height:auto;min-height:120px;padding:12px 16px;font:16px/1.5 var(--sans);resize:vertical}
textarea#p{min-height:260px}
form label{margin-top:18px}
`;

const PERSON = (lang: Lang) => {
  const s = stringsOf(lang).interview;
  return `<p class="person">${esc(s.person)} <a href="/call">${esc(s.call)}</a> · <a href="/waitlist/call">${esc(s.number)}</a></p>`;
};

/** /start/interview. message: the one the buttons fill in; skill: start.md
 *  as served here; saved: they pasted a plan already */
export function interviewPageHTML(v: FirstRunView, o: { message: string; skill: string; saved: boolean }): string {
  const t = stringsOf(v.lang);
  const s = t.interview;
  const ai = (ref: "claude" | "grok-bot", hint: string) => {
    const c = CLIENTS.find((x) => x.ref === ref)!;
    return `<li><a class="opt" href="/start/interview/go/${ref}" target="_blank" rel="noopener"><span class="tile">${logo(c.logo)}</span><span>${esc(c.name)}<small>${esc(hint)}</small></span>${icon("arrow")}</a></li>`;
  };
  return shell(
    { ...v, inApp: false },
    s.title,
    `<h1>${esc(s.title)}</h1>
<p class="who">${esc(s.sub)}</p>
<ul class="opts big">${ai("claude", s.claudeHint)}${ai("grok-bot", s.grokBotHint)}</ul>
<p class="note">${esc(s.send)}</p>
${PERSON(v.lang)}
<div class="more">
<details><summary>${esc(s.other)}</summary>${copyBox(t, o.message, { say: true })}</details>
<details><summary>${esc(s.whole)}</summary>${copyBox(t, o.skill)}</details>
<p class="note">${o.saved ? `${icon("check")} ` : ""}${esc(s.pasteAsk)} <a href="/start/plan">${esc(s.pasteLink)}</a></p>
</div>`,
    { script: copyScript(t), css: CSS }
  );
}

/** /start/plan: what they pasted (shown again), its error, or saved */
export function firstPlanPageHTML(v: FirstRunView, o: { summary: string; plan: string; error?: PlanError; saved?: boolean }): string {
  const s = stringsOf(v.lang).interview;
  const err =
    o.error === "empty" ? s.empty : o.error === "summaryLong" ? fill(s.tooLong, { max: "2,000" }) : o.error === "planLong" ? fill(s.tooLong, { max: "8,000" }) : o.error === "failed" ? s.failed : "";
  const done = o.saved ? `<p class="in">${icon("check")}<span>${esc(s.saved)}</span></p><p><a class="btn" href="/start/ai">${esc(s.connect)}</a></p>` : "";
  return shell(
    { ...v, inApp: false },
    s.planTitle,
    `<h1>${esc(s.planTitle)}</h1>
<p class="who">${esc(s.planSub)}</p>
${done}<form method="post" action="/start/plan">
<label for="s">${esc(s.summaryLabel)}</label>
<textarea class="line" id="s" name="summary" rows="4" maxlength="2000" required${o.error === "summaryLong" || (o.error === "empty" && !o.summary) ? ' aria-invalid="true"' : ""}>${esc(o.summary)}</textarea>
<label for="p">${esc(s.planLabel)}</label>
<textarea class="line" id="p" name="plan" rows="12" maxlength="8000" required${o.error === "planLong" || (o.error === "empty" && !o.plan) ? ' aria-invalid="true"' : ""}>${esc(o.plan)}</textarea>
${err ? `<p class="err" role="alert">${esc(err)}</p>` : ""}
<button class="btn full${o.saved ? " plain" : ""}" type="submit">${esc(s.save)}</button>
</form>
${PERSON(v.lang)}
<p class="foot"><a href="/start/interview">${esc(s.back)}</a></p>`,
    { css: CSS }
  );
}

/** The dashboard of someone without a company, a team or an AI
 *  (account-pages.ts): the interview first, a person under it. In the
 *  dashboard's own look (.empty, .cta) */
export function interviewCard(lang: Lang): string {
  const t = stringsOf(lang);
  const s = t.interview;
  return `<h1>${esc(s.title)}</h1>
<div class="empty" lang="${lang}"><span class="muted">${esc(s.sub)}</span><a class="cta big" href="/start/interview">${esc(t.landing.start)}</a><span class="muted">${esc(s.person)} <a href="/call">${esc(s.call)}</a> · <a href="/waitlist/call">${esc(s.number)}</a></span></div>`;
}
