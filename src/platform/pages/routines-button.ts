// "Turn on daily ideas" on the dashboard: opens the founder's own AI with a
// message that sets up the one scheduled task (the setup-routines skill does
// the rest). The message is in the founder's language and theirs to change
// before they send it. Once the task is on (ideas/state.ts): one quiet line
// that says what the last run did ("3 ideas emailed today", a menu of the
// last email's ideas, each opening the AI like the email's button), and
// "change or stop", a message to the AI the routine runs in.
//
// One connected AI: the button opens it (and names it, where there is room). Several: a small menu of them.
// None: the start flow's "Which AI do you use?".
//
// How each one takes the message (checked 12 Dec 2026):
// - Claude: claude.ai/new?q= fills the box and doesn't send (seen in a
//   signed-in account; support.claude.com documents the same q for the
//   desktop app's link).
// - Cursor: cursor.com/link/prompt?text= (its docs: filled in, never run).
// - ChatGPT: chatgpt.com/?prompt= fills the box and doesn't send, seen
//   signed out only and in no docs, so the message is copied as well. Not
//   ?q=: that one sends at once.
// - Claude Code: claude-cli://open?q= (its docs). It does nothing on a
//   computer where Claude Code never ran, so copied as well.
// - Any other, and Claude Code or Cursor on a phone: only copied.
// The links are ours, chosen by what the connection proved (appOf), never
// by the name a client gave itself.
import type { AppRef, NamedClient } from "../../mcp/mcp-clients";
import { brandText, type Brand } from "../brand";
import type { Step } from "../founder-step";
import { fill, isLang, stringsOf, type Lang } from "../strings";
import { daysToEmail, justOn, type IdeasStatus, type LastIdeas } from "../ideas/state";
import { escapeHtml } from "../types";

export const turnOnMessage = (brand: Brand, lang: Lang): string => fill(stringsOf(lang).ideas.turnOnMessage, { brand: brand.name });

/** (also the daily ideas' links: ideas/links.ts) */
export const LINKS: Partial<Record<AppRef, { href: (message: string) => string; copy?: true; computer?: true }>> = {
  claude: { href: (m) => `https://claude.ai/new?q=${encodeURIComponent(m)}` },
  chatgpt: { href: (m) => `https://chatgpt.com/?prompt=${encodeURIComponent(m)}`, copy: true },
  "claude-code": { href: (m) => `claude-cli://open?q=${encodeURIComponent(m)}`, copy: true, computer: true },
  cursor: { href: (m) => `https://cursor.com/link/prompt?text=${encodeURIComponent(m)}`, computer: true }
};

/** Not in LINKS yet: no connection of theirs has shown us what proves it
 *  (mcp-clients.ts), so these go by the name. The worst a false name gets is
 *  a link to the real Grok. Checked 16 Dec 2026: Grok asks "Send this
 *  message?" first; Grok Bot's web link opens its app with the box filled in,
 *  nothing sent (docs.grok.com/grok-bot/deep-links). */
export const BY_NAME: Record<string, (message: string) => string> = {
  Grok: (m) => `https://grok.com/?q=${encodeURIComponent(m)}`,
  "Grok Bot": (m) => `https://cursor.com/grok-bot/link/v1/prompt?text=${encodeURIComponent(m)}`
};

/** What to call an app in a sentence (also ideas/links.ts) */
export const AI_NAME: Partial<Record<AppRef, string>> = { claude: "Claude", chatgpt: "ChatGPT", "claude-code": "Claude Code", cursor: "Cursor", perplexity: "Perplexity", pally: "Pally", poke: "Poke" };

/** One link that turns it on, for an email or a page without our script: the
 *  app itself where a link is sure to fill the message in, else the
 *  dashboard, which has the button */
export function turnOnUrl(brand: Brand, lang: Lang, app: string | null): string {
  const link = app ? LINKS[app as AppRef] : undefined;
  return link && !link.copy && !link.computer ? link.href(turnOnMessage(brand, lang)) : `https://${brand.siteDomain}/dashboard`;
}

export interface RoutinesButton {
  clients: NamedClient[];
  /** null: not known */
  ideas?: IdeasStatus | null;
  /** The last ideas email, null: none (or not known) */
  last?: LastIdeas | null;
  lang: Lang;
  phone: boolean;
  /** Where the founder is, null: not known */
  timeZone?: string | null;
}

const LABEL = "Turn on daily ideas";

/** "today", "yesterday" (UTC days, as the runs are kept) */
function lastRun(at: string, now: number): string {
  const days = Math.round((Date.parse(new Date(now).toISOString().slice(0, 10)) - Date.parse(at.slice(0, 10))) / 86400_000);
  return new Intl.RelativeTimeFormat("en", { numeric: "auto" }).format(-days, "day");
}

/** "12 Dec", where the founder is */
const dayOf = (at: string, timeZone: string | null | undefined): string => new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: timeZone || "UTC" });

/** An app the ideas were written in, by the name we give it; null: not one we know */
const aiOf = (app: string | null | undefined): NamedClient | null => (app && AI_NAME[app as AppRef] ? { ref: app as AppRef, name: AI_NAME[app as AppRef]!, host: "" } : null);
/** (also the setup card's Set up: setup-card.ts) */
export const YOUR_AI: NamedClient = { ref: null, name: "your AI", host: "" };

export const CHEVRON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m7 10 5 5 5-5"/></svg>`;

/** On: "Daily ideas: 3 ideas emailed today ▾" (or "nothing new today ▾",
 *  then the menu says when the last ones went out) · change or stop */
function onLine(b: RoutinesButton, brand: Brand, ran: string, now: number): string {
  const last = b.last;
  const when = lastRun(ran, now);
  const sent = last && last.at.slice(0, 10) === ran.slice(0, 10) ? last.ideas.length : 0;
  const what = sent ? `${sent} idea${sent === 1 ? "" : "s"} emailed ${when}` : `nothing new ${when}`;
  const idea = (i: LastIdeas["ideas"][number]) =>
    opener(aiOf(i.app) ?? YOUR_AI, b, fill(stringsOf(isLang(i.lang) ? i.lang : "en").ideas.message, { brand: brand.name, title: i.title, code: i.code }), "it", `<span>${escapeHtml(i.title)}</span><small>${escapeHtml(i.company)}</small>`);
  const shown = last
    ? `<details class="rt"><summary>${what}${CHEVRON}</summary><div class="menu">${sent ? "" : `<small class="hd">Emailed ${dayOf(last.at, b.timeZone)}</small>`}${last.ideas.map(idea).join("")}</div></details>`
    : `<span>${what}</span>`;
  // In the AI the routine runs in (the app of its last ideas), else the one used last
  const runsIn = aiOf(last?.ideas[0]?.app) ?? b.clients[0] ?? YOUR_AI;
  return `<div class="ideas-on">Daily ideas: ${shown}${opener(runsIn, b, fill(stringsOf(b.lang).ideas.changeMessage, { brand: brand.name }), "chg", "change or stop")}</div>`;
}

/** A small menu that hands one message to an AI (the dashboard's delete):
 *  Open in Claude, Open in Grok Bot (both filled in, not sent), Copy prompt */
export function promptMenu(o: { message: string; label: string; summary: string; cls: string }): string {
  const m = escapeHtml(o.message);
  return `<details class="rt ${o.cls}"><summary title="${escapeHtml(o.label)}" aria-label="${escapeHtml(o.label)}">${o.summary}</summary><div class="menu">` +
    `<a class="it" href="${escapeHtml(LINKS.claude!.href(o.message))}" target="_blank" rel="noopener">Open in Claude</a>` +
    `<a class="it" href="${escapeHtml(BY_NAME["Grok Bot"](o.message))}" target="_blank" rel="noopener">Open in Grok Bot</a>` +
    `<button type="button" class="it" data-copy="${m}" data-ai="your AI">Copy prompt</button></div></details>`;
}

/** POST {step}: the dashboard's "later" (worker.ts) */
export const STEP_LATER_PATH = "/api/step/later";
/** POST {what}: the dashboard's quiet answer, "Always allow is on" (worker.ts) */
export const STEP_SAID_PATH = "/api/step/said";

/** A link that fills the message in, or a button that copies it (also the
 *  setup card's Set up: setup-card.ts) */
export function opener(c: NamedClient, b: Pick<RoutinesButton, "phone">, message: string, cls: string, label: string): string {
  const link = c.ref ? LINKS[c.ref] : undefined;
  const open = link && !(link.computer && b.phone) ? link : null;
  const name = escapeHtml(c.name || "Other");
  const copy = !open || open.copy ? ` data-copy="${escapeHtml(message)}" data-ai="${name}"` : "";
  if (!open) return `<button type="button" class="${cls}"${copy}>${label}</button>`;
  const href = open.href(message);
  return `<a class="${cls}" href="${escapeHtml(href)}"${href.startsWith("https:") ? ' target="_blank" rel="noopener"' : ""}${copy}>${label}</a>`;
}

/** The AI a next step opens: the one they used last, but a chat app before
 *  a coding tool (Claude Code, Cursor). A founder whose agent at the
 *  terminal calls us all day still posts and talks to customers in Claude,
 *  ChatGPT or Grok: "draft my first post" shouldn't open a terminal.
 *  Only coding tools: the last one. */
export const stepClient = (clients: NamedClient[]): NamedClient | undefined =>
  clients.find((c) => !(c.ref && LINKS[c.ref]?.computer)) ?? clients[0];

/** The dashboard's one next step (founder-step.ts): what it is, and the
 *  button: the AI they used last (stepClient) opened with the message, or a page. None
 *  for a step with its own button here (daily ideas) or nothing to do.
 *  later: the step's id, for a quiet "later" that hides it a while.
 *  note: a sentence after it (Get paid: a country Stripe doesn't take). */
export function nextLine(step: Step | null, b: RoutinesButton | undefined, brand: Brand, later?: string | null, note?: string | null): string {
  if (!step?.next || !step.button) return "";
  const { label } = step.button;
  const client = (b && stepClient(b.clients)) ?? YOUR_AI;
  // /help opens with their AI picked (help.ts reads ?ai=)
  const ai = client.ref === "claude" ? "claude" : /^grok bot$/i.test(client.name) ? "grok-bot" : client.ref === "chatgpt" ? "chatgpt" : null;
  const href = (h: string) => (ai && h.startsWith("/help") ? h.replace(/^\/help/, `/help?ai=${ai}`) : h);
  const button = "href" in step.button
    ? `<a class="cta" href="${escapeHtml(href(step.button.href))}">${escapeHtml(label)}</a>`
    : b && opener(client, b, brandText(step.button.say, brand), "cta", escapeHtml(label));
  // "later": hidden for a few weeks (founder-step.ts stepLater)
  const hide = later ? `<form method="post" action="${STEP_LATER_PATH}" class="later"><input type="hidden" name="step" value="${escapeHtml(later)}"><button type="submit">later</button></form>` : "";
  // A quiet answer that is theirs to give (founder-step.ts Step.said)
  const said = step.said ? `<form method="post" action="${STEP_SAID_PATH}" class="later"><input type="hidden" name="what" value="${escapeHtml(step.said.what)}"><button type="submit">${escapeHtml(step.said.label)}</button></form>` : "";
  return button ? `<div class="next"><span><b>Next:</b> ${escapeHtml(step.next)}${note ? ` ${escapeHtml(note)}` : ""}</span><span class="acts">${hide}${said}${button}</span></div>` : "";
}

export function routinesButton(b: RoutinesButton, brand: Brand, now = Date.now()): string {
  const s = b.ideas;
  // Just turned on: not asked again, not called on yet, and when the next email can come
  if (s && justOn(s)) {
    const days = daysToEmail(s.nextFrom, b.timeZone ?? null, now);
    return `<span class="ideas-on">Daily ideas start ${new Intl.RelativeTimeFormat("en", { numeric: "auto" }).format(days, "day")}</span>`;
  }
  if (s?.lastRun && s.state === "on") return onLine(b, brand, s.lastRun, now);
  if (!b.clients.length) return `<a class="cta sec" href="/start/ai">${LABEL}</a>`;
  const message = turnOnMessage(brand, b.lang);
  const [only] = b.clients;
  if (b.clients.length === 1) return opener(only, b, message, "cta sec", only.ref ? `${LABEL}<span class="in"> in ${escapeHtml(only.name)}</span>` : LABEL);
  const item = (c: NamedClient) => opener(c, b, message, "it", `<span>${escapeHtml(c.name || "Other")}</span>${c.host ? `<small>${escapeHtml(c.host)}</small>` : ""}`);
  return `<details class="rt"><summary class="cta sec">${LABEL}${CHEVRON}</summary><div class="menu">${b.clients.map(item).join("")}</div></details>`;
}

/** The menus' look (details.rt: promptMenu, the dashboard's, /billing's
 *  Edit with AI): the page's variables (--card, --rule, --ink, --leaf,
 *  --forest, --muted, --sans) */
export const PROMPT_MENU_CSS = `.rt{position:relative}
.rt summary{list-style:none;cursor:pointer}
.rt summary::-webkit-details-marker{display:none}
.rt .menu{position:absolute;left:0;top:calc(100% + 6px);z-index:6;display:grid;width:max-content;min-width:100%;max-width:min(340px,calc(100vw - 36px));padding:5px;background:var(--card);border:1px solid var(--rule);border-radius:12px;box-shadow:0 6px 20px rgba(0,0,0,.12)}
.rt .it{display:flex;align-items:baseline;gap:8px;min-width:0;padding:8px 12px;border:0;border-radius:8px;font:600 14px var(--sans);color:var(--ink);text-align:left;text-decoration:none;white-space:nowrap}
.rt .it:hover{background:var(--leaf)}
.rt button.it{background:none;cursor:pointer}
.rt .it span,.rt .it small{overflow:hidden;text-overflow:ellipsis}
.rt .it small{flex:none;max-width:60%;font-weight:400;font-size:12.5px;color:var(--muted)}
:is(.it,.rt summary):focus-visible{outline:2px solid var(--forest);outline-offset:2px}
[hidden]{display:none!important}
@media (min-width:641px){.rt .menu{left:auto;right:0}}`;

/** Where "Copied" is said, under the page's head (its own line, hidden until then) */
export const ROUTINES_LINE = `<div class="notice copied" id="copied" role="status" hidden></div>`;

export const ROUTINES_CSS = `
.acts{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.cta.sec{background:transparent;color:var(--ink);border:1px solid var(--rule);padding:8px 17px;cursor:pointer;font:600 14px var(--sans)}
.cta.sec:hover{border-color:var(--muted)}
.later button{padding:0;border:0;background:none;font:13px var(--sans);color:var(--muted);text-decoration:underline;cursor:pointer}
.later button:hover{color:var(--ink)}
.next{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin:0 0 16px;padding:14px 18px;background:var(--leaf);border-radius:14px;font-size:15px}
.ideas-on{font-size:14px;color:var(--muted)}
div.ideas-on{display:flex;align-items:center;gap:6px}
.ideas-on summary{display:inline-flex;align-items:center;gap:2px;color:var(--ink);cursor:pointer;text-decoration:underline;text-decoration-color:var(--rule);text-underline-offset:3px}
.ideas-on summary svg{width:14px;height:14px}
.ideas-on .chg{margin-left:4px;padding:0;border:0;background:none;font:12.5px var(--sans);color:var(--muted);text-decoration:underline;cursor:pointer}
.ideas-on .chg:hover,.ideas-on summary:hover{color:var(--ink);text-decoration-color:currentColor}
.rt .hd{display:block;padding:4px 12px 2px;font-size:12px;color:var(--muted)}
${PROMPT_MENU_CSS}
:is(.cta,.chg):focus-visible{outline:2px solid var(--forest);outline-offset:2px}
.cta .in{margin-left:-4px}
@media (max-width:640px){.cta .in{display:none}}`;

// Copies on the click, then the link opens by itself. The names and the
// message come from the page's own attributes and go in as text. Without
// clipboard access the message is shown, to copy by hand. Every menu
// (details.rt, also Add to ▾) closes on a click outside it, on its items
// and on Escape.
export const ROUTINES_SCRIPT = `(function () {
  var line = document.getElementById('copied'), menus = document.querySelectorAll('.rt');
  document.querySelectorAll('[data-copy]').forEach(function (el) {
    el.addEventListener('click', function () {
      var text = el.getAttribute('data-copy');
      function say(t) { if (line) { line.textContent = t; line.hidden = false; } }
      function copied() { say('Copied. Paste it in ' + el.getAttribute('data-ai') + '.'); }
      function shown() { say(text); }
      if (navigator.clipboard) navigator.clipboard.writeText(text).then(copied, shown); else shown();
    });
  });
  document.addEventListener('click', function (e) { menus.forEach(function (m) { if (!m.contains(e.target) || e.target.closest('.it')) m.open = false; }); });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') menus.forEach(function (m) { if (m.open && m.contains(document.activeElement)) m.querySelector('summary').focus(); m.open = false; });
  });
})();`;
