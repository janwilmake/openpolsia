// The Setup card (Firmkit company files: plans/setup-plan.md, step 5): a
// company's setup plan (setup-plan.ts planFor) as a short checklist, on its
// page (/dashboard/<company>, the owner's) and on /connect?company=.
// - The open and begun items are the list: the menu's words and the plan's
//   why (a begun one, or one that waits: where it stands, "Meta reviews it"; socials with
//   channels chosen: a line per channel, social-channels.ts). Each open one has
//   a small "Not for us" (POST SETUP_HIDE_PATH: setup-plan.ts hideItem),
//   and a page may put its own controls under an item (/connect: the
//   networks under socials, Get paid under payments).
// - One Set up button: the founder's AI (routines-button.ts stepClient and
//   opener: Claude's and ChatGPT's links fill the message in, else it is
//   copied) with setupPrompt, the menu's words only. No company name or
//   slug in the link: it is a URL other sites see.
// - Under the list one line: what is done, and what the founder said is not
//   for them, each with undo.
// - It takes the company page's Next line's place, except for a step that
//   guards the plan (CARD_GUARDS): that one stays above it, as today.
// (The line is a div: a form inside a p would close the p.)
// Pure: the checks render it (scripts/setup-card-test.ts).
import { channelsWait, SETUP_MENU, shownNote, type PlanRow, type SetupItemId } from "../setup-plan";
import type { StepId } from "../founder-step";
import type { Brand } from "../brand";
import { escapeHtml } from "../types";
import { opener, stepClient, YOUR_AI, type RoutinesButton } from "./routines-button";

/** POST {company, item, undo}: "Not for us", or undone (worker.ts) */
export const SETUP_HIDE_PATH = "/api/setup/hide";

/** The steps that stay as the Next line above the card (placeOf,
 *  founder-step.ts): a card that's needed, Stripe's form half done, a page
 *  not live; and no AI connected, where Set up has nothing to open */
export const CARD_GUARDS: readonly StepId[] = ["connect", "live", "card", "payForm"];
export const isGuard = (step: StepId | null | undefined): boolean => !!step && CARD_GUARDS.includes(step);

export interface SetupCardView {
  company: { id: string };
  rows: readonly PlanRow[];
  /** "Not for us": item -> when (setup-plan.ts CompanyPlan.hidden) */
  hidden: Readonly<Record<string, string>>;
  /** The AIs they connected; none: their AI is connected first (/start/ai) */
  routines?: RoutinesButton;
  /** A page's own controls under an item, HTML made by that page (escaped there) */
  controls?: Partial<Record<SetupItemId, string>>;
}

const label = (r: { item: SetupItemId }) => SETUP_MENU[r.item].label;
/** The rows still to do, in the plan's order */
export const todoRows = (rows: readonly PlanRow[]): PlanRow[] => rows.filter((r) => r.state === "open" || r.state === "started");

/** ... that can be set up now: not socials while the channels left can't be connected here yet */
const settable = (rows: readonly PlanRow[]): PlanRow[] => todoRows(rows).filter((r) => !channelsWait(r));

/** What the Set up button hands to their AI: the menu's words only, never a
 *  company's name, slug or the why (the team's AI wrote that) */
export const setupPrompt = (rows: readonly PlanRow[], brand: Brand): string =>
  `Use ${brand.name}: set up the next items of my company's setup plan: ${settable(rows).map(label).join(", ")}. One at a time; show me the price and ask before anything that costs money.`;

const DOT = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-label="open" role="img"><circle cx="12" cy="12" r="7"/></svg>`;
const BEGUN = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-label="begun" role="img"><circle cx="12" cy="12" r="7"/><path d="M12 5a7 7 0 0 1 0 14z" fill="currentColor"/></svg>`;

function hideForm(companyId: string, item: SetupItemId, undo: boolean, text: string, name: string): string {
  return `<form method="post" action="${SETUP_HIDE_PATH}" class="later"><input type="hidden" name="company" value="${escapeHtml(companyId)}"><input type="hidden" name="item" value="${escapeHtml(item)}">${undo ? `<input type="hidden" name="undo" value="1">` : ""}<button type="submit" aria-label="${escapeHtml(`${text}: ${name}`)}">${text}</button></form>`;
}

/** The card; nothing for a company with no plan ([]: a holding, an internal tool) */
export function setupCard(v: SetupCardView, brand: Brand): string {
  if (!v.rows.length) return "";
  const todo = todoRows(v.rows);
  const item = (r: PlanRow) => {
    const begun = r.state === "started";
    // (socials with channels chosen: a line per channel, the ones to do first)
    const lines = r.channelLines?.length ? [shownNote(r), ...r.channelLines].filter((x): x is string => !!x) : [begun ? r.note : (r.note ?? r.why)].filter((x): x is string => !!x);
    const own = v.controls?.[r.item] ?? "";
    const hide = begun ? "" : hideForm(v.company.id, r.item, false, "Not for us", label(r));
    return `<li class="${begun ? "begun" : "todo"}" data-item="${escapeHtml(r.item)}"><span class="ck">${begun ? BEGUN : DOT}</span><span class="what"><span class="name">${escapeHtml(label(r))}</span>${lines.map((l) => `<small>${escapeHtml(l)}</small>`).join("")}</span><span class="end">${own}${hide}</span></li>`;
  };
  // Their AI as the Next line opens it; none connected: connect one first; not known: copied
  const b = v.routines;
  const client = b ? stepClient(b.clients) : YOUR_AI;
  const button = !settable(todo).length ? "" : client ? opener(client, b ?? { phone: false }, setupPrompt(v.rows, brand), "cta", "Set up") : `<a class="cta" href="/start/ai">Set up</a>`;
  const done = v.rows.filter((r) => r.state === "done").map(label);
  const notForUs = v.rows.filter((r) => r.state === "later" && Object.hasOwn(v.hidden, r.item));
  // (later, not clicked away: the daily ideas they turned off)
  const off = v.rows.filter((r) => r.state === "later" && !Object.hasOwn(v.hidden, r.item)).map(label);
  // (done, and a channel of its type for later)
  const later = v.rows.filter((r) => r.state === "done").flatMap((r) => r.laterLines ?? []);
  const parts = [
    done.length ? `<span>Done: ${escapeHtml(done.join(", "))}</span>` : "",
    later.length ? `<span>Later: ${escapeHtml(later.join(" "))}</span>` : "",
    notForUs.length ? `<span>Not for us: ${notForUs.map((r) => `${escapeHtml(label(r))} ${hideForm(v.company.id, r.item, true, "undo", label(r))}`).join(", ")}</span>` : "",
    off.length ? `<span>Turned off: ${escapeHtml(off.join(", "))}</span>` : ""
  ].filter(Boolean);
  return `<div class="card sc" id="setup"><div class="sc-h"><h2>Setup</h2>${button}</div>${todo.length ? `<ul class="rows sc-list">${todo.map(item).join("")}</ul>` : ""}${parts.length ? `<div class="sc-done">${parts.join(" · ")}</div>` : ""}</div>`;
}

/** The card's look, with the page's variables (--card, --rule, --muted, --forest, --sans) */
export const SETUP_CARD_CSS = `
.sc{margin:0 0 16px}
.sc-h{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:12px 0 8px}
.sc-h h2{margin:0}
.sc-list li{flex-wrap:wrap;align-items:flex-start}
.sc .ck{display:grid;place-items:center;width:22px;height:22px;flex:none;color:var(--muted)}
.sc .ck svg{width:18px;height:18px}
.sc .begun .ck{color:var(--forest)}
.sc .what{display:grid;gap:2px;min-width:0;flex:1 1 200px}
.sc .what .name{white-space:normal;overflow-wrap:anywhere}
.sc .what small{font-size:13px;color:var(--muted);overflow-wrap:anywhere}
.sc .end{flex-wrap:wrap;justify-content:flex-end;white-space:normal;gap:6px 10px;max-width:100%}
.sc .end .cta.sec{padding:6px 14px;font-size:13.5px}
.sc-done{margin:0;padding:10px 0 12px;border-top:1px solid var(--rule);font-size:13.5px;color:var(--muted);overflow-wrap:anywhere}
.sc-done .later{display:inline}
.sc-done .later button{font-size:12.5px}
@media (max-width:640px){.sc .end{flex:1 1 100%;margin-left:32px;justify-content:flex-start}}`;
