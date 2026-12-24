// /start's three AIs (first-run-pages.ts interviewPageHTML), the one
// component: also /account's Connected agents (account-pages.ts). Light on
// purpose (clients and site-kit only), so the account pages can use it.
import { CLIENTS } from "./clients";
import { esc, icon, logo } from "./site-kit";

/** first-run.ts CHATGPT_PATH: ChatGPT, which can't connect yet (that page says so) */
export const CHATGPT_PATH_CLIENT = "/start/interview/chatgpt";

/** /start's three AIs, in its order: Claude, Grok Bot, ChatGPT (which can't
 *  connect yet: CHATGPT_PATH says so) */
export const START_AIS = ["claude", "grok-bot", "chatgpt"] as const;
export type StartAi = (typeof START_AIS)[number];
/** Where each one is added (first-run.ts addPath; ChatGPT: CHATGPT_PATH) */
export const startAiAddPath = (ai: StartAi): string =>
  ai === "chatgpt" ? CHATGPT_PATH_CLIENT : `/add/${ai}`;
/** The three as equal options (class opt: the page styles them): href per
 *  AI, a hint under the name and a new tab where given */
export function startAiOptions(o: {
  href: (ai: StartAi) => string;
  hint?: Partial<Record<StartAi, string>>;
  newTab?: StartAi[];
}): string {
  return START_AIS.map((ref) => {
    const c = CLIENTS.find((x) => x.ref === ref)!;
    const hint = o.hint?.[ref];
    return `<li><a class="opt" href="${esc(o.href(ref))}"${o.newTab?.includes(ref) ? ' target="_blank" rel="noopener"' : ""}><span class="tile">${logo(c.logo)}</span><span>${esc(c.name)}${hint ? `<small>${esc(hint)}</small>` : ""}</span>${icon("arrow")}</a></li>`;
  }).join("");
}
