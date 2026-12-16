// The rows of /connect (connect-setup.ts) and their CSS, apart so the
// dashboard's page code stays light (as get-paid-button.ts).
import { GET_PAID_PATH, SETUP_PATH, type SetupItem } from "../founder-step";
import { routinesButton, ROUTINES_LINE, type RoutinesButton } from "./routines-button";
import type { Brand } from "../brand";
import { escapeHtml } from "../types";

/** The networks shown, in this order, when anyone can connect them now (social.ts ids) */
export const SETUP_NETWORKS: readonly string[] = ["linkedin", "instagram", "facebook", "tiktok", "x", "linkedin_page", "youtube", "threads", "pinterest", "bluesky", "gbp", "mastodon"];

export interface Owned {
  id: string;
  slug: string;
  name: string | null;
}
type Net = { id: string; label: string };

const CHECK = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-label="done" role="img"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>`;
const DOT = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-label="open" role="img"><circle cx="12" cy="12" r="7"/></svg>`;

export interface ConnectView {
  company: Owned;
  /** Their other companies, for the switch */
  others: Owned[];
  open: SetupItem[];
  /** Voice's two halves */
  allowSeen: boolean;
  confirmOn: boolean;
  /** Shown at all: payments always; voice with a Claude connection */
  voice: boolean;
  /** The networks anyone can connect now, and the ones connected (social.ts NETWORK_LABEL) */
  networks: Net[];
  connected: Net[];
  routines: RoutinesButton;
  /** Why the last click didn't work (a fixed text) */
  error?: string | null;
}

/** The page's body (pure: the checks render it too) */
export function connectBody(v: ConnectView, brand: Brand): string {
  const name = escapeHtml(v.company.name || v.company.slug);
  const id = encodeURIComponent(v.company.id);
  const row = (item: SetupItem, label: string, end: string) => {
    const done = !v.open.includes(item);
    return `<li class="${done ? "done" : "todo"}"><span class="ck">${done ? CHECK : DOT}</span><span class="name">${label}</span><span class="end">${end}</span></li>`;
  };
  const pay = row("pay", "Payments", v.open.includes("pay") ? `<a class="cta sec" href="${GET_PAID_PATH}?company=${id}">Get paid</a>` : "takes payments");
  const on = new Set(v.connected.map((n) => n.id));
  const chip = (n: Net) => (on.has(n.id) ? `<span class="on">${CHECK}${escapeHtml(n.label)}</span>` : `<button class="chip" type="submit" name="network" value="${escapeHtml(n.id)}">${escapeHtml(n.label)}</button>`);
  const shown = [...new Map([...v.connected, ...v.networks].map((n) => [n.id, n])).values()].filter((n) => SETUP_NETWORKS.includes(n.id)).sort((a, b) => SETUP_NETWORKS.indexOf(a.id) - SETUP_NETWORKS.indexOf(b.id));
  const socials = row(
    "social",
    "Socials",
    shown.length ? `<form method="post" action="${SETUP_PATH}" class="chips"><input type="hidden" name="company" value="${escapeHtml(v.company.id)}">${shown.map(chip).join("")}</form>` : v.open.includes("social") ? "" : "connected"
  );
  const ideas = row("ideas", "Daily ideas", v.open.includes("ideas") ? routinesButton(v.routines, brand) : "on");
  const half = (on: boolean, label: string, href: string) => (on ? `<span class="on">${CHECK}${label}</span>` : `<a class="cta sec" href="${href}">${label}</a>`);
  const ai = v.routines.clients[0]?.ref === "claude" ? "?ai=claude" : "";
  const voice = v.voice ? row("voice", "Voice", `${half(v.allowSeen, "Always allow", `/help${ai}#voice`)}${half(v.confirmOn, "Confirm in the chat", "/account")}`) : "";
  const switcher = v.others.length
    ? `<p class="others">${v.others.map((c) => `<a href="${SETUP_PATH}?company=${encodeURIComponent(c.slug)}">${escapeHtml(c.name || c.slug)}</a>`).join(" · ")}</p>`
    : "";
  const error = v.error ? `<p class="notice">${escapeHtml(v.error)}</p>` : "";
  return `<h1 class="su-h">Set up ${name}</h1>${ROUTINES_LINE}${error}<div class="card su-card"><ul class="rows su">${pay}${socials}${ideas}${voice}</ul></div>${switcher}`;
}

export const CONNECT_CSS = `
h1.su-h{overflow-wrap:anywhere;min-width:0}
.su-card{margin-top:18px;box-sizing:border-box;max-width:100%;min-width:0}
.rows.su li>*{min-width:0}
.su .name{white-space:normal;overflow-wrap:anywhere}
.su .end>*,.su .chip{max-width:100%}
.others{overflow-wrap:anywhere}
.rows.su li{flex-wrap:wrap;min-height:52px}
.su .ck{display:grid;place-items:center;width:22px;height:22px;flex:none;color:var(--muted)}
.su .ck svg{width:18px;height:18px}
.su .done .ck{color:var(--forest)}
.su .done .name{color:var(--muted);font-weight:400}
.su .end{flex-wrap:wrap;justify-content:flex-end;white-space:normal;gap:6px 8px}
.su .on{display:inline-flex;align-items:center;gap:4px;color:var(--forest);font-size:13.5px}
.su .on svg{width:14px;height:14px}
.su .chips{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:6px 8px}
.su .chip{font:600 13.5px var(--sans);color:var(--ink);background:transparent;border:1px solid var(--rule);border-radius:999px;padding:6px 13px;cursor:pointer}
.su .chip:hover{border-color:var(--muted)}
.su .cta.sec{padding:6px 14px;font-size:13.5px}
.others{margin:12px 2px 0;font-size:13.5px;color:var(--muted)}
.others a{color:var(--muted)}
@media (max-width:640px){.su .end{flex:1 1 100%;margin-left:36px;justify-content:flex-start}.su .chips{justify-content:flex-start}}`;
