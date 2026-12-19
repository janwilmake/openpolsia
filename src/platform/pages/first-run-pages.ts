// The first run's pages (first-run.ts), in the start flow's look
// (start-pages.ts shell), light and dark, every text in strings/
// (interview). Links and plain forms: they work without script; the one
// small script only copies.
//
// /start/interview: Claude, Grok Bot and ChatGPT (not yet: says so), big, the first two opening the founder's own
// AI with the message filled in (through /start/interview/go/<ai>, which
// counts the click); right under them a person instead (Jan's /call, or a
// number Jan calls: /waitlist/call); then the message and the whole
// interview to copy for another AI. After a click the page asks every 4 s
// (READ_PATH) whether the AI read its start.md: "Claude is reading it", or
// after a minute without it, what usually stands in the way.
// /start/plan: the summary and the plan their AI wrote, pasted and kept (old
// links only: linked from nowhere since 18 Dec; the plan comes by email).
// /add, /add/claude, /add/grok-bot: connect the founder's AI (which AI; its 4 steps).
import type { Brand } from "../brand";
import { fill, stringsOf, type Lang } from "../strings";
import { CLIENTS } from "./clients";
import { icon, logo, esc } from "./site-kit";
import { copyBox, copyScript, shell } from "./start-pages";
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
.notyet{margin:16px 0;padding:14px 16px;border:1px solid var(--rule);border-radius:14px;font-size:16px;line-height:1.5}
.person a{color:var(--forest);font-weight:600}
.read{margin-top:14px}
.read.on{color:var(--forest)}
.nohelp{margin-top:10px;font-size:16px}
.nohelp p{margin:0 0 4px;font-weight:600}
.nohelp ul{margin:0;padding-left:20px}
.nohelp li{margin:3px 0}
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
 *  as served here; chatgpt: they tapped ChatGPT, which can't connect yet */
export function interviewPageHTML(v: FirstRunView, o: { message: string; skill: string; chatgpt?: boolean }): string {
  const t = stringsOf(v.lang);
  const s = t.interview;
  const ai = (ref: "claude" | "grok-bot", hint: string) => {
    const c = CLIENTS.find((x) => x.ref === ref)!;
    return `<li><a class="opt" href="/start/interview/go/${ref}" target="_blank" rel="noopener"><span class="tile">${logo(c.logo)}</span><span>${esc(c.name)}<small>${esc(hint)}</small></span>${icon("arrow")}</a></li>`;
  };
  const title = fill(s.title, { brand: v.brand.name });
  const gpt = CLIENTS.find((x) => x.ref === "chatgpt")!;
  const not = o.chatgpt ? `<p class="notyet" role="alert">${esc(fill(s.chatgptNot, { brand: v.brand.name }))} <a href="${gpt.path}">${esc(s.chatgptOwn)}</a></p>` : "";
  return shell(
    { ...v, inApp: false },
    title,
    `<h1>${esc(title)}</h1>
<p class="who">${esc(s.sub)}</p>
${not}<ul class="opts big">${ai("claude", s.claudeHint)}${ai("grok-bot", s.grokBotHint)}<li><a class="opt" href="${CHATGPT_PATH_CLIENT}"><span class="tile">${logo(gpt.logo)}</span><span>${esc(gpt.name)}</span>${icon("arrow")}</a></li></ul>
<p class="note">${esc(s.send)}</p>
<p class="wait read" id="read" role="status" hidden><i></i><span></span></p>
${notReadHelp(v.lang)}
${PERSON(v.lang)}
<div class="more">
<details id="other"><summary>${esc(s.other)}</summary>${copyBox(t, o.message, { say: true })}</details>
<details><summary>${esc(s.whole)}</summary>${copyBox(t, o.skill)}</details>
</div>`,
    { script: copyScript(t) + readScript(v.lang), css: CSS }
  );
}

const AI_NAMES = { claude: "Claude", "grok-bot": "Grok Bot" } as const;

/** Not read a minute after the click: what usually stands in the way, per AI */
function notReadHelp(lang: Lang): string {
  const s = stringsOf(lang).interview;
  const one = (ai: "claude" | "grok-bot") => {
    const name = AI_NAMES[ai];
    const other = AI_NAMES[ai === "claude" ? "grok-bot" : "claude"];
    const app = ai === "claude" ? fill(esc(s.notReadWeb), { link: '<a href="https://claude.ai/new" target="_blank" rel="noopener">claude.ai</a>' }) : esc(fill(s.notReadOther, { ai: other }));
    return `<div class="nohelp" data-for="${ai}" hidden><p>${esc(s.notRead)}</p><ul><li>${esc(s.notReadSend)}</li><li>${esc(fill(s.notReadSignIn, { ai: name }))}</li><li>${app}</li><li><a href="#other" data-open-other>${esc(s.notReadCopy)}</a></li></ul></div>`;
  };
  return one("claude") + one("grok-bot");
}

/** After a click on Claude or Grok Bot: asks every 4 s whether the AI read
 *  the interview (READ_PATH), only while the page is shown, for 5 minutes.
 *  Read: "<AI> is reading it" (named only when the fetch was that AI's, else "your AI"). None after a minute: the help for that AI */
const readScript = (lang: Lang) => {
  const s = stringsOf(lang).interview;
  const by = JSON.stringify({ claude: fill(s.readBy, { ai: "Claude" }), "grok-bot": fill(s.readBy, { ai: "Grok Bot" }), other: s.readByYours }).replace(/</g, "\\u003c");
  return `
(function () {
  var box = document.getElementById("read"), text = box.querySelector("span"), by = ${by};
  var ai = "", began = 0, timer = 0, asking = false, done = false;
  function help(on) {
    document.querySelectorAll(".nohelp").forEach(function (h) { h.hidden = !on || h.dataset.for !== ai; });
  }
  function next() {
    clearTimeout(timer);
    if (done || Date.now() - began > 300000) return;
    timer = setTimeout(ask, 4000);
  }
  function ask() {
    clearTimeout(timer);
    if (done || asking || document.hidden || !ai || Date.now() - began > 300000) return;
    asking = true;
    fetch(${JSON.stringify(READ_PATH_CLIENT)}, { cache: "no-store", credentials: "same-origin" }).then(function (r) {
      asking = false;
      if (!r.ok) return;
      return r.json().then(function (d) {
        if (d.read) {
          done = true;
          help(false);
          box.hidden = false;
          box.classList.add("on");
          // (the AI named only when its fetcher said so: Grok's often doesn't)
          text.textContent = "\u2713 " + (d.ai === ai ? by[ai] : by.other);
          return;
        }
        if (Date.now() - began > 60000) help(true);
        next();
      });
    }).catch(function () { asking = false; next(); });
  }
  document.querySelectorAll('a.opt[href^="/start/interview/go/"]').forEach(function (a) {
    a.addEventListener("click", function () {
      ai = a.getAttribute("href").split("/").pop();
      began = Date.now();
      done = false;
      box.hidden = true;
      box.classList.remove("on");
      help(false);
      next();
    });
  });
  document.querySelectorAll("[data-open-other]").forEach(function (a) {
    a.addEventListener("click", function () { document.getElementById("other").open = true; });
  });
  document.addEventListener("visibilitychange", function () { if (!document.hidden) ask(); });
})();
`;
};
/** first-run.ts READ_PATH (not imported: first-run.ts imports this file) */
const READ_PATH_CLIENT = "/start/interview/read";
/** first-run.ts CHATGPT_PATH */
const CHATGPT_PATH_CLIENT = "/start/interview/chatgpt";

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
 *  Claude and Grok Bot have their own steps; another AI: the guide (/start/ai) */
export function connectChooserHTML(v: FirstRunView): string {
  const s = stringsOf(v.lang).interview;
  const title = fill(s.addChoose, { brand: v.brand.name });
  const ai = (ref: "claude" | "grok-bot", hint: string) => {
    const c = CLIENTS.find((x) => x.ref === ref)!;
    return `<li><a class="opt" href="/add/${ref}"><span class="tile">${logo(c.logo)}</span><span>${esc(c.name)}<small>${esc(hint)}</small></span>${icon("arrow")}</a></li>`;
  };
  return shell(
    { ...v, inApp: false },
    title,
    `<h1>${esc(title)}</h1>
<ul class="opts big">${ai("claude", s.claudeHint)}${ai("grok-bot", s.grokBotHint)}<li><a class="opt" href="/start/ai">${esc(s.addOther)}${icon("arrow")}</a></li></ul>
${PERSON(v.lang)}`,
    { css: CSS }
  );
}

/** One AI's connect page (first-run.ts ADD_PATHS): 4 steps, the last one
 *  back to the same chat to say "I connected" (start.md then checks it).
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
