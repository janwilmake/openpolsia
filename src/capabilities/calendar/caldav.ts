// CalDAV (RFC 4791): Apple's iCloud, Fastmail and every other calendar that
// speaks it, with an app password the person makes there. Found as the
// standard says: who am I, where are my calendars, which ones.
//
// The address may be theirs to type, so a request goes only to a public host
// over https, a redirect is followed by hand, and the password goes only to
// the site it was given for (the same registrable domain: iCloud sends each
// account on to a pNN-caldav.icloud.com). Nothing a server answers is shown
// as it came.
import { getDomain } from "tldts";
import { cappedText } from "../../platform/capped-body";
import { hostBlockReason } from "../../platform/net-guard";
import { CalendarError, MOST_EVENTS, nameOf, type Appointment, type CalendarApi, type OneCalendar } from "./calendar-kinds";
import { changeIcs, readIcs, simpleEvent, writeIcs, zoneIn, type IcsEvent } from "./ical";

const WAIT_MS = 20_000;
const MOST_BYTES = 4 * 1024 * 1024;
/** Elements of one answer */
const MOST_NODES = 100_000;
const MOST_HOPS = 5;

/** The ones with a button of their own: where to make the app password */
export const CALDAV_KNOWN = {
  apple: { label: "Apple", server: "https://caldav.icloud.com/", user: "Apple Account email", help: "https://support.apple.com/en-us/102654", where: "account.apple.com → Sign-In and Security → App-Specific Passwords" },
  fastmail: { label: "Fastmail", server: "https://caldav.fastmail.com/", user: "Fastmail address", help: "https://www.fastmail.help/hc/en-us/articles/360058752854-App-passwords", where: "Fastmail → Settings → Privacy & Security → App passwords (access: Calendars)" }
} as const;
export type CaldavKnown = keyof typeof CALDAV_KNOWN;
export const caldavLabel = (home: string | null): string => {
  const host = home && URL.canParse(home) ? new URL(home).hostname : "";
  return /(^|\.)icloud\.com$/.test(host) ? "Apple" : /(^|\.)fastmail\.com$/.test(host) ? "Fastmail" : getDomain(host) || "Calendar";
};

/** The address a person typed, as one we may ask, or why not */
export function caldavServer(raw: string): URL | { error: string } {
  const text = raw.trim();
  const full = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`;
  if (!URL.canParse(full) || text.length > 500) return { error: "That isn't a web address." };
  const u = new URL(full);
  const no = asking(u);
  return no ? { error: no } : u;
}
function asking(u: URL): string | null {
  if (u.protocol !== "https:") return "The address has to start with https://.";
  if (u.port && u.port !== "443") return "The server has to be on the normal https port.";
  if (u.username || u.password) return "Leave the name and password out of the address.";
  return hostBlockReason(u.hostname) ? "That address can't be used here." : null;
}

// ---------- XML: only names (without their prefix), nesting and text ----------
// (and the attribute "name" of a <comp>, as its text: what a calendar holds)

export interface Node {
  name: string;
  text: string;
  kids: Node[];
}
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decode = (s: string) =>
  s.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(\w+));/gi, (all, hex, dec, name) => {
    if (name) return ENTITIES[name] ?? all;
    const n = hex ? parseInt(hex, 16) : Number(dec);
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
  });
/** Throws for one that isn't whole: what is missing would read as "free" */
export function parseXml(xml: string): Node {
  const cutOff = () => new CalendarError("away", "The calendar server's answer wasn't whole.");
  let nodes = 0;
  const root: Node = { name: "", text: "", kids: [] };
  const open = [root];
  let at = 0;
  while (at < xml.length) {
    const lt = xml.indexOf("<", at);
    const top = open[open.length - 1];
    if (lt < 0) {
      if (xml.slice(at).trim()) throw cutOff();
      break;
    }
    if (lt > at) top.text += decode(xml.slice(at, lt));
    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt);
      if (end < 0) throw cutOff();
      top.text += xml.slice(lt + 9, end);
      at = end + 3;
      continue;
    }
    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt);
      if (end < 0) throw cutOff();
      at = end + 3;
      continue;
    }
    // (a ">" can be inside an attribute's quotes)
    let end = lt + 1;
    for (let q = ""; end < xml.length && (q || xml[end] !== ">"); end++) if (q ? xml[end] === q : xml[end] === '"' || xml[end] === "'") q = q ? "" : xml[end];
    if (end >= xml.length) throw cutOff();
    const tag = xml.slice(lt + 1, end);
    at = end + 1;
    if (tag[0] === "?" || tag[0] === "!") continue;
    const name = (tag.match(/^\/?\s*([^\s/>]+)/)?.[1] ?? "").split(":").pop()!.toLowerCase();
    if (tag[0] === "/") {
      if (open.length > 1) open.pop();
    } else {
      const node: Node = { name, text: name === "comp" ? decode(tag.match(/\bname\s*=\s*["']([^"']*)["']/)?.[1] ?? "") : "", kids: [] };
      if (++nodes > MOST_NODES || open.length > 100) throw new CalendarError("away", "The calendar server's answer is too long: ask for a shorter time.");
      top.kids.push(node);
      if (!tag.endsWith("/")) open.push(node);
    }
  }
  if (open.length > 1) throw cutOff();
  return root;
}
export function find(n: Node, ...names: string[]): Node | undefined {
  const [first, ...rest] = names;
  for (const k of n.kids) {
    const hit = k.name === first ? (rest.length ? find(k, ...rest) : k) : find(k, ...names);
    if (hit) return hit;
  }
}
/** The responses in a 207 */
function responses(text: string): Node[] {
  const list = parseXml(text).kids.find((k) => k.name === "multistatus");
  if (!list) throw new CalendarError("away", "The calendar server gave an answer we can't read.");
  return list.kids.filter((k) => k.name === "response");
}
/** "HTTP/1.1 507 Insufficient Storage" -> 507; none: 200 */
const statusOf = (n: Node): number => Number(n.kids.find((k) => k.name === "status")?.text.match(/\s(\d{3})\b/)?.[1] ?? 200);

// ---------- Requests ----------

interface Login {
  user: string;
  password: string;
}
interface Got {
  status: number;
  text: string;
  etag: string | null;
  url: string;
}
const basic = (l: Login) => "Basic " + btoa(String.fromCharCode(...new TextEncoder().encode(`${l.user}:${l.password}`)));

async function ask(l: Login, site: string, method: string, url: string, body?: string, headers: Record<string, string> = {}): Promise<Got> {
  let at = new URL(url);
  for (let hop = 0; hop <= MOST_HOPS; hop++) {
    if (asking(at) || siteOf(at) !== site) throw new CalendarError("away", "The calendar server sent us on to an address we don't use.");
    let res: Response;
    try {
      res = await fetch(at.href, { method, body, redirect: "manual", signal: AbortSignal.timeout(WAIT_MS), headers: { Authorization: basic(l), "User-Agent": "Firmkit Calendar", ...(body ? { "Content-Type": "application/xml; charset=utf-8" } : {}), ...headers } });
    } catch {
      console.log("caldav: no answer", at.hostname);
      throw new CalendarError("away", "The calendar server gave no answer.");
    }
    const to = res.headers.get("location");
    if ([301, 302, 303, 307, 308].includes(res.status) && to && URL.canParse(to, at)) {
      res.body?.cancel().catch(() => {});
      at = new URL(to, at);
      continue;
    }
    const text = await cappedText(res, MOST_BYTES).catch(() => null);
    if (text === null) throw new CalendarError("away", "The calendar server's answer is too long: ask for a shorter time.");
    return { status: res.status, text, etag: res.headers.get("etag"), url: at.href };
  }
  throw new CalendarError("away", "The calendar server keeps sending us on.");
}
function refused(r: Got): CalendarError {
  if (r.status === 401) return new CalendarError("reconnect", "The calendar doesn't take the app password.");
  if (r.status === 404 || r.status === 410) return new CalendarError("gone", "It isn't in the calendar any more.");
  return new CalendarError("away", `The calendar server refused (${r.status}).`);
}
// (a.synology.me and b.synology.me are two people's servers: private suffixes count)
const siteOf = (u: URL) => getDomain(u.hostname, { allowPrivateDomains: true }) ?? u.hostname;
const XML = '<?xml version="1.0" encoding="utf-8"?>';
const props = (inner: string) => `${XML}<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:s="http://calendarserver.org/ns/"><d:prop>${inner}</d:prop></d:propfind>`;
const DEPTH = (n: 0 | 1) => ({ Depth: String(n) });

/** Where their calendars are, from the server's address: also the check of the password */
export async function caldavHome(server: URL, l: Login): Promise<string> {
  const site = siteOf(server);
  const look = async (url: string, what: string) => {
    const r = await ask(l, site, "PROPFIND", url, props(`<${what}/>`), DEPTH(0));
    if (r.status === 401 || r.status === 403) throw refused({ ...r, status: 401 });
    let href: string | undefined;
    try {
      href = r.status === 207 ? find(parseXml(r.text), what.slice(2), "href")?.text.trim() : undefined;
    } catch {}
    return href && URL.canParse(href, r.url) ? new URL(href, r.url).href : null;
  };
  const wellKnown = new URL("/.well-known/caldav", server).href;
  let principal: string | null = null;
  for (const url of new Set([server.href, wellKnown, new URL("/", server).href])) {
    const home = await look(url, "c:calendar-home-set");
    if (home) return home;
    principal = await look(url, "d:current-user-principal");
    if (principal) break;
  }
  const home = principal && (await look(principal, "c:calendar-home-set"));
  if (!home) throw new CalendarError("gone", "No calendars were found at that address.");
  return home;
}

const HREF = /^https:\/\/[^\s<>"]{1,1500}$/;
const UID_END = "@firmkit.ai";
const utc = (ms: number) => new Date(ms).toISOString().replace(/[-:]|\.\d{3}/g, "");

export function caldavApi(home: string, l: Login, zone: string): CalendarApi {
  const site = siteOf(new URL(home));
  const turn = (e: IcsEvent, id: string): Appointment => ({ id, start: e.start, end: e.end, allDay: e.allDay, title: e.title, location: e.location, notes: e.notes, busy: e.busy, repeats: e.repeats, guests: e.guests, hidden: e.hidden, key: e.uid.endsWith(UID_END) ? e.uid.slice(0, -UID_END.length) : undefined });
  let tz: string | null = null;
  const file = async (id: string) => {
    const r = await ask(l, site, "GET", id);
    if (r.status !== 200) throw refused(r);
    return r;
  };
  return {
    async zone() {
      return tz;
    },
    async calendars() {
      const r = await ask(l, site, "PROPFIND", home, props("<d:resourcetype/><d:displayname/><d:current-user-privilege-set/><c:supported-calendar-component-set/><c:calendar-timezone/>"), DEPTH(1));
      if (r.status !== 207) throw refused(r);
      const out: OneCalendar[] = [];
      for (const x of responses(r.text)) {
        const href = x.kids.find((k) => k.name === "href")?.text.trim();
        const type = find(x, "resourcetype");
        const url = href && URL.canParse(href, r.url) ? new URL(href, r.url).href : "";
        // (a subscribed calendar has the type "subscribed", and a source)
        const subscribed = !!type && !!find(type, "subscribed");
        if (!type || (!find(type, "calendar") && !subscribed) || !HREF.test(url)) continue;
        // (no such set: it takes everything)
        const comps = find(x, "supported-calendar-component-set")?.kids.filter((k) => k.name === "comp");
        if (comps?.length && !comps.some((k) => k.text.toUpperCase() === "VEVENT")) continue;
        const rights = find(x, "current-user-privilege-set");
        const write = !subscribed && (!rights || ["write", "write-content", "bind", "all"].some((n) => find(rights, n)));
        // Another person's calendar, shared with them
        const shared = !!find(type, "shared");
        const name = nameOf(find(x, "displayname")?.text);
        const own = write && !shared && !/^(birthdays|verjaardagen|geburtstage|anniversaires|cumpleaños)$/i.test(name);
        out.push({ id: url, name, on: own, main: false, own, write });
        tz ??= own ? zoneIn(find(x, "calendar-timezone")?.text) : null;
      }
      // No server says which one is the main one in a way they all share: the first of their own
      const main = out.find((c) => c.own) ?? out.find((c) => c.write);
      if (main) main.main = true;
      return out;
    },
    async events(calendar, from, until) {
      const q = `${XML}<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="${utc(from)}" end="${utc(until)}"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;
      const r = await ask(l, site, "REPORT", calendar, q, DEPTH(1));
      if (r.status !== 207) throw refused(r);
      const out: Appointment[] = [];
      for (const x of responses(r.text)) {
        const href = x.kids.find((k) => k.name === "href")?.text.trim();
        const data = find(x, "calendar-data")?.text;
        const status = [statusOf(x), ...x.kids.filter((k) => k.name === "propstat").map(statusOf)].find((n) => n >= 300);
        // (deleted in between)
        if (!data && status === 404) continue;
        // Any other part that is missing (507: it cut the list short): not the whole answer
        if (!href || !data || !URL.canParse(href, r.url)) throw new CalendarError("away", "The calendar server left something out.");
        const id = new URL(href, r.url).href;
        for (const e of readIcs(data, from, until, zone, l.user)) out.push(turn(e, id));
        if (out.length > MOST_EVENTS) throw new CalendarError("away", "There are too many appointments in this time: ask for a shorter one.");
      }
      return out.sort((a, b) => a.start - b.start);
    },
    async event(_calendar, id) {
      const r = await file(id);
      const e = readIcs(r.text, -8.64e14, 8.64e14, zone, l.user, true)[0];
      if (!e) throw new CalendarError("gone", "It isn't in the calendar any more.");
      return { ...turn(e, id), repeats: e.repeats || !simpleEvent(r.text, l.user) };
    },
    async add(calendar, key, e) {
      const id = new URL(`${key}.ics`, calendar.endsWith("/") ? calendar : `${calendar}/`).href;
      const r = await ask(l, site, "PUT", id, writeIcs(key + UID_END, e), { "Content-Type": "text/calendar; charset=utf-8", "If-None-Match": "*" });
      // (412: it is there already)
      if (![200, 201, 204, 412].includes(r.status)) throw refused(r);
      return { id, there: r.status === 412 };
    },
    async change(_calendar, id, c) {
      const r = await file(id);
      const put = await ask(l, site, "PUT", id, changeIcs(r.text, c), { "Content-Type": "text/calendar; charset=utf-8", ...(r.etag ? { "If-Match": r.etag } : {}) });
      if (![200, 201, 204].includes(put.status)) throw refused(put);
    },
    async remove(_calendar, id) {
      const r = await ask(l, site, "DELETE", id);
      if (![200, 202, 204, 404, 410].includes(r.status)) throw refused(r);
    }
  };
}
