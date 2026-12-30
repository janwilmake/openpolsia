// The first run's pages (first-run.ts), in the start flow's look
// (start-pages.ts shell), light and dark, every text in strings/
// (interview). Links and plain forms: they work without script; the one
// small script only copies.
//
// /start/interview: Claude, Grok Bot and ChatGPT, big, the first two opening the founder's own
// AI with the message filled in (through /start/interview/go/<ai>, which
// counts the click), ChatGPT our listing there (counted too); right under them a person instead (Jan's /call, or a
// number Jan calls: /waitlist/call); then the message to copy for another AI.
// Before it, for a new account without a website or social yet (first-run.ts
// askLink): the home page's field and nothing else (joinForm: its label,
// examples and errors), posting to /start/interview.
// /start/plan: the summary and the plan their AI wrote, pasted and kept (old
// links only: linked from nowhere since 18 Dec; the plan comes by email).
// /add, /add/claude, /add/grok-bot: connect the founder's AI (which AI; its 4 steps).
import type { Brand } from "../brand";
import { fill, rich, stringsOf, type Lang } from "../strings";
import { CLIENTS } from "./clients";
import { CHATGPT_LISTING, icon, esc } from "./site-kit";
import { chatgptName, copyBox, copyScript, shell } from "./start-pages";
import { CHATGPT_PATH_CLIENT, startAiAddPath, startAiOptions } from "./start-ais";
import { JOIN_FORM_CSS, fieldExamples, joinForm } from "./join";
import { SIGN_OUT_PATH, SIGN_OUT_THEN_SIGN_IN } from "./account-nav";
import type { ConnectVideo, PlanError } from "../first-run";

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

/** What each of the three needs, under its name */
const hints = (v: FirstRunView) => {
  const s = stringsOf(v.lang).interview;
  // Not tried in ChatGPT's phone app yet (30 Dec 2026)
  return { claude: s.claudeHint, "grok-bot": s.grokBotHint, chatgpt: v.phone ? s.chatgptPhone : s.chatgptHint };
};
/** ChatGPT's tile opens our listing, not a chat: its name there, and what to say once connected */
const chatgptNote = (v: FirstRunView): string => {
  const t = stringsOf(v.lang);
  const app = CHATGPT_LISTING.name;
  return `${chatgptName(v.brand, t)}<p class="note">${rich(t.interview.chatgptNext, { app, say: fill(t.done.firstNew, { brand: app }) })}</p>`;
};

/** /start/interview. message: the whole interview, as the buttons fill it in */
export function interviewPageHTML(v: FirstRunView, o: { message: string }): string {
  const t = stringsOf(v.lang);
  const s = t.interview;
  const title = fill(s.title, { brand: v.brand.name });
  return shell(
    { ...v, inApp: false },
    title,
    `<h1>${esc(title)}</h1>
<p class="who">${esc(s.sub)}</p>
<ul class="opts big">${startAiOptions({ href: (ai) => (ai === "chatgpt" ? CHATGPT_PATH_CLIENT : `/start/interview/go/${ai}`), hint: hints(v), newTab: ["claude", "grok-bot", "chatgpt"] })}</ul>
<p class="note">${esc(s.send)}</p>
${chatgptNote(v)}
${PERSON(v.lang)}
<div class="more">
<details><summary>${esc(s.other)}</summary>${copyBox(t, o.message, { say: true })}</details>
</div>`,
    { script: copyScript(t), css: CSS }
  );
}

/** The field's colours in this flow's look (join.ts JOIN_FORM_CSS) */
const ASK_CSS = `.joins{--j-text:var(--ink);--j-bg:var(--card);--j-ink:var(--ink);--j-ph:var(--muted);--j-line:var(--rule);--j-ring:var(--leaf);margin-top:8px}
.join .cta{display:inline-flex;align-items:center;gap:6px;height:56px;padding:0 26px;border:0;border-radius:999px;background:var(--ink);color:var(--paper);font:600 18px var(--sans);cursor:pointer}
.join .cta svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:2}
.out{margin-top:28px;font-size:14px;color:var(--muted)}
.out button{border:0;background:none;padding:0;font:inherit;color:var(--forest);text-decoration:underline;cursor:pointer}`;

/** /start/interview before the interview: their website or social, one
 *  field (value: what they sent, shown again with its error); under it,
 *  small, who is signed in and a way out (the sign-in page after) */
export function askLinkPageHTML(v: FirstRunView, o: { value?: string; error?: string; email?: string } = {}): string {
  const t = stringsOf(v.lang);
  const phs = fieldExamples(v.lang);
  const out = `<form class="out" method="post" action="${SIGN_OUT_PATH}"><input type="hidden" name="then" value="${SIGN_OUT_THEN_SIGN_IN}">${o.email ? `${esc(o.email)} · ` : ""}${esc(t.interview.notYou)} <button type="submit">${esc(t.interview.signOut)}</button></form>`;
  return shell({ ...v, inApp: false }, t.landing.url, joinForm(v.lang, { placeholder: phs[0], examples: phs, value: o.value, error: o.error, action: v.path }) + out, { css: JOIN_FORM_CSS + ASK_CSS });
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
<textarea class="line" id="s" name="summary" rows="4" required${o.error === "summaryLong" || (o.error === "empty" && !o.summary) ? ' aria-invalid="true"' : ""}>${esc(o.summary)}</textarea>
<label for="p">${esc(s.planLabel)}</label>
<textarea class="line" id="p" name="plan" rows="12" required${o.error === "planLong" || (o.error === "empty" && !o.plan) ? ' aria-invalid="true"' : ""}>${esc(o.plan)}</textarea>
${err ? `<p class="err" role="alert">${esc(err)}</p>` : ""}
<button class="btn full${o.saved ? " plain" : ""}" type="submit">${esc(s.save)}</button>
</form>
${PERSON(v.lang)}
<p class="foot"><a href="/start/interview">${esc(s.back)}</a></p>`,
    { css: CSS }
  );
}

/** The short connect link with no AI (first-run.ts CONNECT_PATH): which AI.
 *  Claude and Grok Bot have their own steps, ChatGPT our listing; another AI: the guide (/start/ai) */
export function connectChooserHTML(v: FirstRunView): string {
  const s = stringsOf(v.lang).interview;
  const title = fill(s.addChoose, { brand: v.brand.name });
  return shell(
    { ...v, inApp: false },
    title,
    `<h1>${esc(title)}</h1>
<ul class="opts big">${startAiOptions({ href: startAiAddPath, hint: hints(v), newTab: ["chatgpt"] })}<li><a class="opt" href="/start/ai">${esc(s.addOther)}${icon("arrow")}</a></li></ul>
${chatgptNote(v)}
${PERSON(v.lang)}`,
    { css: CSS }
  );
}

/** One AI's connect page (first-run.ts ADD_PATHS): 4 steps, the last one
 *  back to the same chat to say "I installed it" (the interview then goes on).
 *  Claude: Jan's video when there is one, and the button to Claude's form
 *  (counted). Grok Bot adds it itself; the message to ask it, to copy. */
export function connectPageHTML(v: FirstRunView, o: { ai: "claude" | "grok-bot"; video: ConnectVideo | null; mcpUrl: string }): string {
  const t = stringsOf(v.lang);
  const s = t.interview;
  const name = CLIENTS.find((x) => x.ref === o.ai)!.name;
  const b = { brand: v.brand.name, ai: name, button: s.addButton };
  const title = fill(s.addTitle, b);
  const claude = o.ai === "claude";
  // Next to the steps, so the button stays in view on a phone; no
  // playsinline: a tap plays it full screen there (9:16, made for a phone)
  const video =
    claude && o.video
      ? `<video class="video" controls preload="metadata" poster="${esc(o.video.poster)}" width="1080" height="1920" aria-label="${esc(title)}"><source src="${esc(o.video.src)}" type="video/mp4"><track kind="captions" src="${esc(o.video.captions)}" srclang="en" label="English"></video>`
      : "";
  const steps = claude ? [s.addClaude1, s.addClaude2, s.addClaude3, s.addBack] : [s.addGrokBot1, s.addGrokBot2, s.addGrokBot3, s.addBack];
  const action = claude
    ? `<p><a class="btn full" href="/start/add/claude" rel="noopener">${esc(s.addButton)}</a></p>`
    : copyBox(t, fill(s.addGrokBotAsk, { link: o.mcpUrl }), { say: true });
  return shell(
    { ...v, inApp: false },
    title,
    `<h1>${esc(title)}</h1>
${video ? '<div class="with-video">' : ""}<ol class="steps">
${steps.map((x) => `<li>${esc(fill(x, b))}</li>`).join("\n")}
</ol>${video ? `${video}</div>` : ""}
${action}
${PERSON(v.lang)}
<p class="foot"><a href="/add?choose=1">${esc(s.addOther)}</a></p>`,
    { css: CSS + CONNECT_CSS, ...(claude ? {} : { script: copyScript(t) }) }
  );
}
const CONNECT_CSS = `
ol.steps{margin:18px 0 22px;padding-left:22px;font-size:18px;line-height:1.5}
ol.steps li{margin:8px 0}
.with-video{display:grid;grid-template-columns:minmax(0,1fr) 34%;gap:14px;align-items:start;margin:18px 0 22px}
.with-video ol.steps{margin:0}
.video{display:block;width:100%;height:auto;aspect-ratio:9/16;border-radius:14px;background:var(--rule)}
`;
