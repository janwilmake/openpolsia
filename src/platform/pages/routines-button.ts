// "Turn on daily ideas" on the dashboard: opens the founder's own AI with a
// message that sets up the one scheduled task (the setup-routines skill does
// the rest). The message is in the founder's language and theirs to change
// before they send it. Once the task is on (ideas/state.ts): one quiet line.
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
import type { Brand } from "../brand";
import { fill, stringsOf, type Lang } from "../strings";
import { daysToEmail, justOn, type IdeasStatus } from "../ideas/state";
import { escapeHtml } from "../types";

export const turnOnMessage = (brand: Brand, lang: Lang): string => fill(stringsOf(lang).ideas.turnOnMessage, { brand: brand.name });

/** (also the daily ideas' links: ideas/links.ts) */
export const LINKS: Partial<Record<AppRef, { href: (message: string) => string; copy?: true; computer?: true }>> = {
  claude: { href: (m) => `https://claude.ai/new?q=${encodeURIComponent(m)}` },
  chatgpt: { href: (m) => `https://chatgpt.com/?prompt=${encodeURIComponent(m)}`, copy: true },
  "claude-code": { href: (m) => `claude-cli://open?q=${encodeURIComponent(m)}`, copy: true, computer: true },
  cursor: { href: (m) => `https://cursor.com/link/prompt?text=${encodeURIComponent(m)}`, computer: true }
};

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

/** A link that fills the message in, or a button that copies it */
function opener(c: NamedClient, b: RoutinesButton, message: string, cls: string, label: string): string {
  const link = c.ref ? LINKS[c.ref] : undefined;
  const open = link && !(link.computer && b.phone) ? link : null;
  const name = escapeHtml(c.name || "Other");
  const copy = !open || open.copy ? ` data-copy="${escapeHtml(message)}" data-ai="${name}"` : "";
  if (!open) return `<button type="button" class="${cls}"${copy}>${label}</button>`;
  const href = open.href(message);
  return `<a class="${cls}" href="${escapeHtml(href)}"${href.startsWith("https:") ? ' target="_blank" rel="noopener"' : ""}${copy}>${label}</a>`;
}

export function routinesButton(b: RoutinesButton, brand: Brand, now = Date.now()): string {
  const s = b.ideas;
  // Just turned on: not asked again, not called on yet, and when the next email can come
  if (s && justOn(s)) {
    const days = daysToEmail(s.nextFrom, b.timeZone ?? null, now);
    return `<span class="ideas-on">Daily ideas start ${new Intl.RelativeTimeFormat("en", { numeric: "auto" }).format(days, "day")}</span>`;
  }
  if (s?.lastRun && s.state === "on") return `<span class="ideas-on">Daily ideas on<small>last run ${lastRun(s.lastRun, now)}</small></span>`;
  if (!b.clients.length) return `<a class="cta sec" href="/start/ai">${LABEL}</a>`;
  const message = turnOnMessage(brand, b.lang);
  const [only] = b.clients;
  if (b.clients.length === 1) return opener(only, b, message, "cta sec", only.ref ? `${LABEL}<span class="in"> in ${escapeHtml(only.name)}</span>` : LABEL);
  const item = (c: NamedClient) => opener(c, b, message, "it", `<span>${escapeHtml(c.name || "Other")}</span>${c.host ? `<small>${escapeHtml(c.host)}</small>` : ""}`);
  return `<details class="rt"><summary class="cta sec">${LABEL}<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m7 10 5 5 5-5"/></svg></summary><div class="menu">${b.clients.map(item).join("")}</div></details>`;
}

/** Where "Copied" is said, under the page's head (its own line, hidden until then) */
export const ROUTINES_LINE = `<div class="notice copied" id="copied" role="status" hidden></div>`;

export const ROUTINES_CSS = `
.acts{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.cta.sec{background:transparent;color:var(--ink);border:1px solid var(--rule);padding:8px 17px;cursor:pointer;font:600 14px var(--sans)}
.cta.sec:hover{border-color:var(--muted)}
.ideas-on{font-size:14px;color:var(--muted)}
.ideas-on small{margin-left:8px;font-size:12.5px}
.rt{position:relative}
.rt summary{list-style:none}
.rt summary::-webkit-details-marker{display:none}
.rt .menu{position:absolute;left:0;top:calc(100% + 6px);z-index:6;display:grid;width:max-content;min-width:100%;max-width:min(340px,calc(100vw - 36px));padding:5px;background:var(--card);border:1px solid var(--rule);border-radius:12px;box-shadow:0 6px 20px rgba(0,0,0,.12)}
.rt .it{display:flex;align-items:baseline;gap:8px;min-width:0;padding:8px 12px;border:0;border-radius:8px;font:600 14px var(--sans);color:var(--ink);text-align:left;text-decoration:none;white-space:nowrap}
.rt .it:hover{background:var(--leaf)}
.rt .it span,.rt .it small{overflow:hidden;text-overflow:ellipsis}
.rt .it small{flex:none;max-width:60%;font-weight:400;font-size:12.5px;color:var(--muted)}
:is(.cta,.it):focus-visible{outline:2px solid var(--forest);outline-offset:2px}
[hidden]{display:none!important}
@media (min-width:641px){.rt .menu{left:auto;right:0}}
.cta .in{margin-left:-4px}
@media (max-width:640px){.cta .in{display:none}}`;

// Copies on the click, then the link opens by itself. The names and the
// message come from the page's own attributes and go in as text. Without
// clipboard access the message is shown, to copy by hand.
export const ROUTINES_SCRIPT = `(function () {
  var line = document.getElementById('copied'), menu = document.querySelector('.rt');
  document.querySelectorAll('[data-copy]').forEach(function (el) {
    el.addEventListener('click', function () {
      var text = el.getAttribute('data-copy');
      function say(t) { line.textContent = t; line.hidden = false; }
      function copied() { say('Copied. Paste it in ' + el.getAttribute('data-ai') + '.'); }
      function shown() { say(text); }
      if (navigator.clipboard) navigator.clipboard.writeText(text).then(copied, shown); else shown();
    });
  });
  if (!menu) return;
  document.addEventListener('click', function (e) { if (!menu.contains(e.target) || e.target.closest('.it')) menu.open = false; });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') menu.open = false; });
})();`;
