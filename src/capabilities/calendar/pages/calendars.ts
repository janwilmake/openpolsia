// What a person sees of their calendars: the connect page
// (/connect/calendar, calendar-connect.ts) in the look of the other connect
// pages, and "Calendars" on /account. Plain forms, no script.
import { page } from "../../../mcp/pages/mcp-secret";
import { escapeHtml } from "../../../platform/types";
import { CALDAV_KNOWN, type CaldavKnown } from "../caldav";
import type { CalendarProvider } from "../calendar-kinds";
import { LEVELS, LEVEL_TEXT, type CompanyCalendar } from "../calendar-share";
import { writeTarget, zoneOf, type CalendarAccount } from "../calendars";

export const CALENDAR_CONNECT = "/connect/calendar";
export const ACCOUNT_CALENDARS_API = "/api/account/calendars";
export const CALENDARS_HOME = "/account#calendars";

/** Who gets what of it: on the connect page, before anything is connected */
export const WHO_SEES =
  "It stays yours. A company with only you in it can see your appointments and add new ones. In a company with more people, the others, their AIs and its apps only see when you're free or busy, until you share more. Your appointments are read when asked and not stored.";

export type Kind = "google" | "microsoft" | CaldavKnown | "other";
/** The buttons, for the kinds that are open */
export const kindsOf = (open: CalendarProvider[]): Kind[] => [
  ...(open.includes("google") ? (["google"] as const) : []),
  ...(open.includes("microsoft") ? (["microsoft"] as const) : []),
  ...(open.includes("caldav") ? (["apple", "fastmail", "other"] as const) : [])
];
export const KIND_LABEL: Record<Kind, string> = { google: "Google", microsoft: "Microsoft (Outlook)", apple: CALDAV_KNOWN.apple.label, fastmail: CALDAV_KNOWN.fastmail.label, other: "Another calendar (CalDAV)" };

/** Pick a kind; or the form of one that takes an app password */
export function connectCalendarHTML(v: { kinds: Kind[]; kind?: Kind; user?: string; server?: string; error?: string }): string {
  const error = v.error ? `<div class="box">${escapeHtml(v.error)}</div>` : "";
  const k = v.kind;
  if (!k || k === "google" || k === "microsoft") {
    const button = (x: Kind) =>
      x === "google" || x === "microsoft"
        ? `<form method="post" action="${CALENDAR_CONNECT}" style="margin:0 0 10px"><button type="submit" name="kind" value="${x}">${KIND_LABEL[x]}</button></form>`
        : `<p style="margin:0 0 10px"><a href="${CALENDAR_CONNECT}?with=${x}">${KIND_LABEL[x]}</a></p>`;
    return page("Connect your calendar", `<h1>Connect your calendar</h1>\n${error}<p class="can">${WHO_SEES}</p>\n${(k ? [k] : v.kinds).map(button).join("\n")}${k ? `<p class="can"><a href="${CALENDAR_CONNECT}">Another calendar</a></p>` : ""}`);
  }
  const known = k === "other" ? null : CALDAV_KNOWN[k];
  return page(
    `Connect your ${known?.label ?? "calendar"}`,
    `<h1>Connect your ${known ? `${known.label} calendar` : "calendar"}</h1>
${error}<p class="can">${WHO_SEES}</p>
<form method="post" action="${CALENDAR_CONNECT}" style="margin-top:16px"><input type="hidden" name="kind" value="${k}">
${known ? "" : `<input type="text" name="server" aria-label="CalDAV address" placeholder="https://caldav.example.com" value="${escapeHtml(v.server ?? "")}" autocomplete="url" autocapitalize="off" spellcheck="false" required>\n`}<input type="text" name="user" aria-label="${known?.user ?? "User name"}" placeholder="${known?.user ?? "User name"}" value="${escapeHtml(v.user ?? "")}" autocomplete="username" autocapitalize="off" spellcheck="false" required>
<input type="password" name="password" aria-label="App password" placeholder="App password" autocomplete="off" autocapitalize="off" spellcheck="false" required>
<button type="submit">Connect</button>
</form>
<p class="can">An app password, never your own password.${known ? ` Make one here: <a href="${known.help}" target="_blank" rel="noopener noreferrer">${escapeHtml(known.where)}</a>.` : " Make one in that service's security settings, if it has them."}</p>
<p class="can"><a href="${CALENDAR_CONNECT}">Another calendar</a></p>`
  );
}

export function calendarConnectedHTML(v: { label: string; again: boolean; on: string[]; total: number; /** Companies that only see free or busy now */ partly: string[] }): string {
  const names = v.on.length > 6 ? `${v.on.slice(0, 6).join(", ")} and ${v.on.length - 6} more` : v.on.join(", ");
  return page(
    "Calendar connected",
    `<h1>${v.again ? "Already connected" : "Connected"}</h1>
<p class="can">${v.again ? `<b>${escapeHtml(v.label)}</b> was connected already. Its sign-in is renewed.` : `Connected <b>${escapeHtml(v.label)}</b> to your account.`} ${v.on.length ? `On: ${escapeHtml(names)}${v.total > v.on.length ? ` (${v.on.length} of ${v.total})` : ""}.` : "None of its calendars is on yet."}</p>
<p class="can"><a href="${CALENDARS_HOME}">Choose which calendars count</a></p>${
      v.partly.length
        ? `\n<form method="post" action="${ACCOUNT_CALENDARS_API}"><input type="hidden" name="do" value="share"><input type="hidden" name="company" value="all">
<p class="can">${escapeHtml(v.partly.join(", "))} only see${v.partly.length === 1 ? "s" : ""} when you're free or busy. Let all your companies see your appointments and add new ones? That means everyone in them and their AIs; their apps can add, but never read the details.</p>
<p><button type="submit" name="level" value="on">Share with all my companies</button></p></form>`
        : ""
    }`
  );
}

// ---------- /account ----------

export interface AccountCalendars {
  open: CalendarProvider[];
  accounts: CalendarAccount[];
  companies: CompanyCalendar[];
}
const POST = `<form method="post" action="${ACCOUNT_CALENDARS_API}"`;
const hidden = (o: Record<string, string>) => Object.entries(o).map(([k, v]) => `<input type="hidden" name="${k}" value="${escapeHtml(v)}">`).join("");

export function accountCalendarsHTML(v: AccountCalendars): string {
  if (!v.open.length && !v.accounts.length) return "";
  const target = writeTarget(v.accounts);
  const account = (a: CalendarAccount) => {
    const rows = a.calendars
      .map((c) => {
        const into = target?.row.id === a.id && target.calendar.id === c.id;
        const set = (to: string, text: string, label: string) => `${POST}>${hidden({ do: "set", account: a.id, calendar: c.id })}<button class="sec sm" name="to" value="${to}" aria-label="${escapeHtml(label)}">${text}</button></form>`;
        return `<li><span>${escapeHtml(c.name)}${into ? `<small>New appointments go in here</small>` : ""}</span>${c.on && c.write && !into ? set("write", "Add new ones here", `Add new appointments to ${c.name}`) : ""}<small>${c.on ? "On" : "Off"}</small>${c.on ? set("off", "Turn off", `Turn off ${c.name}`) : set("on", "Turn on", `Turn on ${c.name}`)}</li>`;
      })
      .join("");
    return `<div class="ca"><div class="cah"><strong>${escapeHtml(a.label)}</strong>${a.last_error ? `<a class="cta sm" href="${CALENDAR_CONNECT}">Connect again</a>` : ""}${POST} onsubmit="return confirm('Disconnect it? Your companies and their apps can no longer see or use it.')">${hidden({ do: "disconnect", account: a.id })}<button class="sec sm">Disconnect</button></form></div>${a.last_error ? `<p class="hint">Its sign-in stopped working. Until you connect it again, nobody can plan with your calendar.</p>` : ""}<ul>${rows}</ul></div>`;
  };
  const shares = v.companies
    .map(
      (c) =>
        `<li><span>${escapeHtml(c.companyName)}</span>${POST}>${hidden({ do: "share", company: c.company })}<select name="level" aria-label="What ${escapeHtml(c.companyName)} can do">${LEVELS.map((l) => `<option value="${l}"${l === c.level ? " selected" : ""}>${LEVEL_TEXT[l]}</option>`).join("")}</select><button class="sec sm">Save</button></form></li>`
    )
    .join("");
  return `<section class="card" id="calendars" aria-labelledby="calendars-h"><h2 id="calendars-h">Calendars</h2>${
    v.accounts.length
      ? `<p class="hint">What is on counts as one calendar. Your companies never see which calendar an appointment is in.</p>${v.accounts.map(account).join("")}<ul class="cs"><li><span>Your time zone</span>${POST}>${hidden({ do: "zone" })}<input type="text" name="zone" value="${escapeHtml(zoneOf(v.accounts))}" aria-label="Your time zone" maxlength="64" spellcheck="false" required><button class="sec sm">Save</button></form></li></ul>${shares ? `<h3>What your companies can do</h3><ul class="cs">${shares}</ul>` : ""}`
      : `<p class="hint">Connect yours, so your AI and your booking pages can plan around it.</p>`
  }${v.open.length ? `<p class="caa"><a class="${v.accounts.length ? "sec" : "cta"} sm" href="${CALENDAR_CONNECT}">${v.accounts.length ? "Connect another" : "Connect a calendar"}</a></p>` : ""}</section>`;
}
export const ACCOUNT_CALENDARS_CSS = `
#calendars h3{font-size:15px;margin:18px 0 6px}
#calendars ul{list-style:none;margin:8px 0;padding:0;font-size:14px}
#calendars li{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:8px 0}
#calendars li>span{flex:1;min-width:140px;overflow-wrap:anywhere}
#calendars small{font-size:12px;color:var(--muted)}
#calendars li>span small{display:block}
#calendars form{display:flex;gap:8px;max-width:100%}
#calendars input[type=text]{min-width:0;width:180px;max-width:100%;font-size:14px}
#calendars select{min-width:0;max-width:100%}
.ca{padding:12px 0;border-top:1px solid var(--rule)}
.cah{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.cah strong{flex:1;min-width:160px;overflow-wrap:anywhere}
.caa{margin-top:12px}
`;

/** A company's page: ask once whether it gets more */
export const calendarAskHTML = (r: CompanyCalendar): string =>
  `${POST} class="notice" id="share-calendar">${hidden({ do: "share", company: r.company, from: "company" })}Share your calendar with ${escapeHtml(r.companyName)}? Everyone in it and their AIs can see your appointments and add new ones then, and its apps can add them. Now ${r.level === "off" ? "they only see when you're free or busy" : "they see nothing of it"}. <button class="cta sm" name="level" value="on">Share</button> <button class="sec sm" name="level" value="${r.level}">No</button></form>`;
/** ... and whose calendars it can use, under its team */
export const companyCalendarsHTML = (rows: CompanyCalendar[], userId: string): string => {
  const seen = rows.filter((r) => r.level !== "hidden" || r.userId === userId);
  const what = { on: "appointments", off: "free or busy only", hidden: "nothing shared" };
  return seen.length ? `<p class="hint">Calendars: ${seen.map((r) => `${r.userId === userId ? "yours" : escapeHtml(r.name)} (${what[r.level]})`).join(", ")}. Each person chooses on <a href="${CALENDARS_HOME}">their account page</a>.</p>` : "";
};
