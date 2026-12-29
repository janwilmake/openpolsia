// Phones in Twilio's Ireland region (phone-region.ts has the credentials):
//
// 1. prepareIreland: a phone account gets its token there and the same
//    dialing permissions. Nothing is handled there yet.
// 2. setNumberRegion: one number to Ireland or back. New numbers of EU
//    companies at the purchase; one that exists only by an admin's call
//    (/admin/api/company/:id/phone/region), after checkNumberRegion.
//    No call is lost: both regions have the number's addresses and we take
//    both signatures (phone-hook.ts), so during the minutes Twilio needs a
//    call works wherever it lands. A running call stays where it began.
//    A number that has texted +1 numbers keeps its texts in the US: Ireland
//    can't send those (text_choice).
// 3. phoneApi: a phone app asks Twilio at api.twilio.com with the company's
//    key; that address is in its own code. Its requests pass through
//    AppGateway (apps.ts), and this sends them to the region the number, the
//    call or the recording is in. So the apps that are live need no update,
//    none has a key for Ireland, and none can choose the US by mistake.
import { companyRegion } from "../../platform/company-region";
import { alertOwner } from "../../platform/owner-alert";
import { open } from "../../platform/secrets";
import { escapeHtml, type Env } from "../../platform/types";
import { liveNumbers, phoneAccount, noteStatus, setDialingPermissions, settleStatus, subCreds, type PhoneAccountRow, type PhoneEnv, type PhoneNumberRow } from "./phone";
import { readCapped } from "./phone-hook";
import { PHONE_KEY_NAME } from "./phone-keys";
import { BUSY, IRELAND, irelandCreds, irelandMain, keepIrelandToken, readIrelandToken, textsCanGo, withNumber } from "./phone-region";
import { TWILIO_HOSTS, TwilioError, accountsCreds, mainCreds, noNumbers, regionUrl, same, twilio, twilioList, type TwilioCreds } from "./twilio";

type Region = "ie1" | "us1";
const said = (e: unknown) => String((e as Error)?.message || e).slice(0, 300);
/** For phoneStatus, and what an app hears that tries it */
export const NO_US_TEXTS = "It can't text US or Canadian numbers from there (Twilio). To text those, ask support@firmkit.ai to send this number's texts through the US; its calls stay in Ireland.";

/** The account's credentials in Ireland, made ready when they aren't. Kept
 *  only once its dialing permissions there are set: without them no number of
 *  it goes there. Asked at Twilio each time, so a missing or wrong secret of
 *  ours stops a move: without it a stopped phone's calls there are harder to
 *  end. us: its credentials in the US. */
export async function prepareIreland(env: PhoneEnv, us: TwilioCreds): Promise<TwilioCreds> {
  const ie = await readIrelandToken(env, us.user, us.pass);
  const had = await irelandCreds(env, us.user).catch(() => null);
  if (had?.pass === ie.pass) return had;
  await setDialingPermissions(ie);
  await keepIrelandToken(env, ie);
  return ie;
}

// ---------- One number ----------

const FIELDS = ["voice_url", "voice_method", "voice_fallback_url", "voice_fallback_method", "sms_url", "sms_method", "sms_fallback_url", "sms_fallback_method", "status_callback", "status_callback_method"] as const;
const paramOf = (field: string) => field.split("_").map((w) => w[0].toUpperCase() + w.slice(1)).join("");
const numberAt = (c: TwilioCreds, sid: string) => `${TWILIO_HOSTS.api}/Accounts/${c.user}/IncomingPhoneNumbers/${sid}.json`;
const differs = (a: any, b: any) => FIELDS.filter((f) => String(a?.[f] || "") !== String(b?.[f] || ""));

/** Where a number's calls and texts go now, or why we don't touch it */
async function addressesOf(c: TwilioCreds, sid: string): Promise<any> {
  const n = await twilio(c, "GET", numberAt(c, sid));
  if (n?.voice_application_sid || n?.sms_application_sid || n?.trunk_sid) throw new Error("The number goes to a TwiML app or a trunk at Twilio, which this can't move.");
  if (!/\/api\/phone\//.test(String(n?.voice_url || ""))) throw new Error("The number's calls don't come to the platform (its voice URL).");
  return n;
}

/** Twilio's word on where a number is handled. None set: the US */
async function routeOf(us: TwilioCreds, number: string): Promise<{ voice: string; text: string }> {
  const r = await twilio(us, "GET", `${TWILIO_HOSTS.routes}/PhoneNumbers/${encodeURIComponent(number)}`).catch((e) => {
    if (e instanceof TwilioError && e.status === 404) return {};
    throw e;
  });
  return { voice: r?.voiceRegion || "us1", text: r?.messagingRegion || "us1" };
}
const isRoute = (a: { voice: string; text: string }, b: { voice: string; text: string }) => a.voice === b.voice && a.text === b.text;

/** The company's number and account. paused: also of a paused phone */
async function lineOf(env: PhoneEnv, companyId: string, number: string, paused: boolean): Promise<{ row: PhoneAccountRow; us: TwilioCreds; n: PhoneNumberRow } | { error: string }> {
  const row = await phoneAccount(env.DB, companyId);
  if (!row?.account_sid || (row.status !== "active" && row.status !== "suspended")) return { error: "The company's phone isn't on." };
  if (row.status === "suspended" && !paused) return { error: "The phone is paused: a number only goes to Ireland while it runs." };
  const us = await subCreds(env, row);
  if (!us) return { error: "The phone's credentials couldn't be read." };
  const n = (await liveNumbers(env.DB, companyId)).find((x) => x.number === number);
  return n ? { row, us, n } : { error: "Not one of the company's numbers." };
}

/** Has this number ever texted with a +1 number, by Twilio's records in the
 *  US (13 months)? More than we read: yes, as we can't say no. */
const MAX_TEXTS = 5000;
async function textedUs(us: TwilioCreds, number: string): Promise<boolean> {
  for (const [ours, theirs] of [["From", "to"], ["To", "from"]] as const) {
    const l = await twilioList(us, `${TWILIO_HOSTS.api}/Accounts/${us.user}/Messages.json`, "messages", { [ours]: number, PageSize: 1000 }, MAX_TEXTS);
    if (l.length >= MAX_TEXTS || l.some((m) => String(m?.[theirs] || "").startsWith("+1"))) return true;
  }
  return false;
}
/** Where its texts go when its calls go to Ireland, and why. The choice
 *  given now, else the one kept, else: a number that texted +1 numbers must
 *  not lose that in silence, so it stays in the US. keep: the choice to keep */
async function textsOf(env: PhoneEnv, us: TwilioCreds, n: PhoneNumberRow, given: Region | null): Promise<{ to: Region; keep: Region | null; why: string }> {
  const keep = given ?? n.text_choice ?? null;
  if (!(await textsCanGo(env, n))) return { to: "us1", keep, why: "a +1 or WhatsApp number: Twilio has no Ireland for its texts" };
  if (keep) return { to: keep, keep, why: "chosen" };
  if (n.text_region) return { to: IRELAND, keep, why: "there already" };
  return (await textedUs(us, n.number)) ? { to: "us1", keep: "us1", why: "it texts with US or Canadian numbers, which Ireland can't" } : { to: IRELAND, keep, why: "never texted with a US or Canadian number" };
}

/** Before a move, and after one: where the number is, what Twilio says, what
 *  stands in the way of `to`, and where its calls since the last move were
 *  handled. Changes nothing. */
export async function checkNumberRegion(env: PhoneEnv, companyId: string, number: string, to: Region, texts: Region | null = null) {
  const line = await lineOf(env, companyId, number, true);
  if ("error" in line) return { ok: false, problems: [line.error] };
  const { row, us, n } = line;
  const problems: string[] = [];
  if (row.status === "suspended") return { ok: to === "us1", number, now: { voice: n.voice_region || "us1", text: n.text_region || "us1" }, problems: [to === "us1" ? "The phone is paused: Twilio can't be asked. The way back works, and makes it active for less than a minute." : "The phone is paused: a number only goes to Ireland while it runs."] };
  if (to === IRELAND && (await companyRegion(env, companyId)) !== "eu") problems.push("Not an EU company: only numbers of EU companies go to Ireland.");
  if (to === IRELAND && !irelandMain(env)) problems.push("TWILIO_IE1_AUTH_TOKEN isn't set.");
  const no = (what: string) => (e: unknown) => (problems.push(`${what}: ${said(e)}`), null);
  let ie = await irelandCreds(env, us.user).catch(no("Ireland's credentials"));
  const prepared = !!ie;
  if (!ie) ie = await readIrelandToken(env, us.user, us.pass).catch(no("Ireland"));
  const twilioSays = await routeOf(us, number).catch(no("Twilio's routing"));
  const [inUs, inIreland] = [await addressesOf(us, n.sid).catch(no("the US addresses")), ie && (prepared || n.voice_region) ? await twilio(ie, "GET", numberAt(ie, n.sid)).catch(no("the addresses in Ireland")) : null];
  const calls: Record<string, number> = {};
  if (n.region_at && ie) for (const [name, c] of [["us1", us], ["ie1", ie]] as const) await twilioList(c, `${TWILIO_HOSTS.api}/Accounts/${c.user}/Calls.json`, "calls", { To: number, "StartTime>": n.region_at.slice(0, 10), PageSize: 50 }, 50).then((l) => (calls[name] = l.filter((x) => Date.parse(x?.date_created || x?.start_time) >= Date.parse(n.region_at!)).length), no(`calls in ${name}`));
  const text = to === IRELAND ? await textsOf(env, us, n, texts).catch(no("its texts until now")) : null;
  const now = { voice: n.voice_region || "us1", text: n.text_region || "us1" };
  if (twilioSays && !n.region_due && !isRoute(twilioSays, now)) problems.push("Twilio's routing isn't what we have on record.");
  if (now.text === IRELAND && !(await textsCanGo(env, n))) problems.push("Its texts are in Ireland and WhatsApp is on it now: they go back to the US within 15 minutes.");
  if (now.voice === IRELAND && inUs && inIreland && differs(inUs, inIreland).length) problems.push(`The addresses in the two regions differ: ${differs(inUs, inIreland).join(", ")}.`);
  return { ok: !problems.length, number, now, since: n.region_at || null, ...(n.region_due ? { unfinished: n.region_due } : {}), twilio: twilioSays, would: { voice: to, text: text?.to ?? "us1", ...(text ? { textsWhy: text.why } : {}) }, prepared, callsSince: calls, problems };
}

type Moved = { ok: true; number: string; voice: Region; text: Region } | { ok: false; error: string };

/** One number's calls and texts to Ireland, or back to the US. Safe to do
 *  again. Not ok: it is where it was, unless the text says otherwise. Never
 *  throws. texts: where its texts go, kept as its choice. */
export async function setNumberRegion(env: PhoneEnv, companyId: string, number: string, to: Region, o: { texts?: Region | null; now?: number } = {}): Promise<Moved> {
  try {
    const line = await lineOf(env, companyId, number, to === "us1");
    if ("error" in line) return { ok: false, error: line.error };
    const { row, us } = line;
    if (to === IRELAND && !irelandMain(env)) return { ok: false, error: "Twilio's Ireland region isn't set up on the platform (TWILIO_IE1_AUTH_TOKEN)." };
    if (to === IRELAND && (await companyRegion(env, companyId)) !== "eu") return { ok: false, error: "Not an EU company: only numbers of EU companies go to Ireland." };
    const now = o.now ?? Date.now();
    let woken = false;
    try {
      const moved = await withNumber(env, line.n.sid, async (n, lock): Promise<Moved> => {
        if (!n) return { ok: false, error: "Migration 0219 isn't applied." };
        // A paused account's own token is refused, and Twilio's routing takes
        // no other: active at Twilio for these seconds. Our record stays
        // paused, so its apps are refused (phoneApi) and its calls hung up (phone-hook.ts)
        if (row.status === "suspended") {
          // (never ready in Ireland: nothing would guard it, and no number of it is there)
          if (!(await noteStatus(env, us.user, now)).meta.changes) return { ok: false, error: "The phone is paused, and no number of it was ever in Ireland." };
          woken = true;
          await twilio((accountsCreds(env) || mainCreds(env))!, "POST", `${TWILIO_HOSTS.api}/Accounts/${us.user}.json`, { Status: "active" });
        }
        return move(env, us, n, lock, to, o.texts ?? null, now);
      });
      return moved ?? { ok: false, error: BUSY };
    } finally {
      // As our record says by now; not done (or never reached): the next check does it.
      // Another number of it on its way: the last one does this
      if (woken && !(await othersMove(env, companyId))) await settleStatus(env, row, now).catch((e) => console.error("phone: not paused again yet", companyId, noNumbers(e)));
    }
  } catch (e) {
    console.error("phone: number not moved", companyId, to, noNumbers(e));
    return { ok: false, error: said(e) };
  }
}

const othersMove = (env: PhoneEnv, companyId: string) =>
  env.DB.prepare(`SELECT 1 AS x FROM phone_number WHERE company_id = ? AND released_at IS NULL AND region_lock >= ? LIMIT 1`).bind(companyId, new Date().toISOString()).first().then((r) => !!r, () => false);

async function move(env: PhoneEnv, us: TwilioCreds, n: PhoneNumberRow, lock: string, to: Region, texts: Region | null, now: number): Promise<Moved> {
  const write = async (r: { voice: string; text: string }, since: string | null, due: Region | null, choice: Region | null) => {
    const w = await env.DB.prepare(`UPDATE phone_number SET voice_region = ?, text_region = ?, region_at = ?, region_due = ?, text_choice = ?, updated_at = ? WHERE sid = ? AND region_lock = ?`)
      .bind(r.voice === IRELAND ? IRELAND : null, r.text === IRELAND ? IRELAND : null, since, due, choice, new Date(now).toISOString(), n.sid, lock)
      .run();
    if (!w.meta.changes) throw new Error("this change took too long, and another one began");
  };
  const at = new Date(now).toISOString();
  const [had, choice, due] = [{ voice: n.voice_region || "us1", text: n.text_region || "us1" }, n.text_choice ?? null, n.region_due ?? null];
  const route = (r: { voice: string; text: string }, now: { text: string }) =>
    twilio(us, "POST", `${TWILIO_HOSTS.routes}/PhoneNumbers/${encodeURIComponent(n.number)}`, { voiceRegion: r.voice, ...(now.text !== r.text ? { messagingRegion: r.text } : {}) });
  try {
    const was = await routeOf(us, n.number);
    let [text, keep]: [Region, Region | null] = ["us1", texts ?? choice];
    if (to === IRELAND) {
      const ie = await prepareIreland(env, us);
      ({ to: text, keep } = await textsOf(env, us, n, texts));
      if (had.voice !== IRELAND) {
        const now = await addressesOf(us, n.sid);
        await twilio(ie, "POST", numberAt(ie, n.sid), Object.fromEntries(FIELDS.map((f) => [paramOf(f), String(now[f] || "")])));
        const wrong = differs(now, await addressesOf(ie, n.sid));
        if (wrong.length) throw new Error(`Twilio didn't take the number's ${wrong.join(", ")} in Ireland`);
      }
      // Back: its US addresses were kept in step (phone.ts assignNumber), so this needs nothing of Ireland
    } else await addressesOf(us, n.sid);
    const want = { voice: to, text };
    // Our record first: from the moment Twilio follows, the apps' texts must go there
    await write(want, isRoute(had, want) ? (n.region_at ?? at) : at, to, keep);
    if (!isRoute(was, want)) {
      const asked = await route(want, was).then(() => null, said);
      // No answer isn't a no: Twilio's own word counts
      let is = await routeOf(us, n.number).catch(() => null);
      if (is && !isRoute(is, want) && !isRoute(is, was)) {
        // Half of it: back to what it was
        await route(was, is).catch(() => {});
        is = await routeOf(us, n.number).catch(() => null);
        if (!is || !isRoute(is, was)) {
          // Not even that: our record says what Twilio said last, and it is brought where it belongs every 15 minutes
          const home = due ?? (was.voice === IRELAND ? IRELAND : "us1");
          await write(is ?? want, at, home, choice);
          await tellNotThere(env, n, home, asked || "it did half of a move");
          return { ok: false, error: `Twilio did half of the move and didn't undo it. Calls work in both regions; ${n.number} is brought back to ${home === IRELAND ? "Ireland" : "the US"} by itself, tried every 15 minutes.` };
        }
      }
      if (!is) return { ok: false, error: `Twilio didn't say whether ${n.number} moved. Calls work in both regions; this is finished by itself within 15 minutes.` };
      if (!isRoute(is, want)) throw new Error(asked || "Twilio kept the number where it was");
    }
    await write(want, isRoute(had, want) ? (n.region_at ?? at) : at, null, keep);
    return { ok: true, number: n.number, voice: to, text };
  } catch (e) {
    console.error("phone: number not moved", n.company_id, to, noNumbers(e));
    // As it was: tried again only when it was before. Can't be written: region_due may say `to`, which is then finished
    await write(had, n.region_at ?? null, due, choice).catch((err) => console.error("phone: a number's region not put back", noNumbers(err)));
    return { ok: false, error: said(e) };
  }
}

const tellNotThere = (env: PhoneEnv, n: PhoneNumberRow, due: Region, why: string) =>
  alertOwner(env, `phone_region:${n.sid}`, "Phone: a number isn't in its region yet", `<p>Company ${escapeHtml(n.company_id)}: number ${escapeHtml(n.sid)} should go to ${due === IRELAND ? "Ireland" : "the US"} and Twilio refuses (${escapeHtml(noNumbers(why))}). Its calls work meanwhile; tried again every 15 minutes.</p>`);

/** Every 15 minutes, after the limits (phone.ts phoneTick): moves that
 *  didn't finish, and texts in Ireland of a number WhatsApp was put on since.
 *  None begins after maxMs. Without our secret nothing goes to Ireland. */
export async function finishNumberRegions(env: PhoneEnv, now = Date.now(), maxMs = 60_000): Promise<void> {
  const until = Date.now() + maxMs;
  const { results } = await env.DB.prepare(
    `SELECT n.* FROM phone_number n JOIN phone_account a ON a.company_id = n.company_id
      WHERE (n.region_due = 'us1' OR (?1 AND (n.region_due IS NOT NULL OR (n.text_region IS NOT NULL AND EXISTS (SELECT 1 FROM whatsapp_sender w WHERE w.company_id = n.company_id AND w.number = n.number AND w.status != 'closed')))))
        AND (n.region_lock IS NULL OR n.region_lock < ?2) AND n.released_at IS NULL AND a.status = 'active' ORDER BY n.updated_at LIMIT 20`
  )
    .bind(irelandMain(env) ? 1 : 0, new Date().toISOString())
    .all<PhoneNumberRow>()
    .catch((e) => {
      // Before migration 0219
      if (/no such column/i.test(String((e as Error)?.message ?? e))) return { results: [] as PhoneNumberRow[] };
      throw e;
    });
  for (const n of results ?? []) {
    if (Date.now() > until) return;
    try {
      // (its phone went to a company outside the EU meanwhile: the US)
      const to = n.region_due === "us1" || (await companyRegion(env, n.company_id)) !== "eu" ? "us1" : IRELAND;
      const r = await setNumberRegion(env, n.company_id, n.number, to, { now });
      if (!r.ok && r.error !== BUSY) await tellNotThere(env, n, to, r.error);
    } catch (e) {
      console.error("phone: a move not finished", n.company_id, noNumbers(e));
    }
  }
}

// ---------- The phone apps' own requests ----------

/** What the apps' key may do (phone.ts PHONE_KEY_POLICY) and exists per
 *  region. Ireland is asked with the account's own token, which may do more:
 *  so nothing outside this list ever goes there. */
const ID = "[A-Za-z0-9_-]{1,64}";
const PATH = new RegExp(
  `^/2010-04-01/Accounts/(AC[0-9a-f]{32})/(Calls(?:/${ID}(?:/Recordings(?:/${ID})?)?)?|Messages(?:/${ID}(?:/Media(?:/${ID})?|/Feedback)?)?|Recordings(?:/${ID}(?:/Transcriptions(?:/${ID})?)?)?|Conferences(?:/${ID}(?:/(?:Participants|Recordings)(?:/${ID})?)?)?|Queues(?:/${ID}(?:/Members(?:/${ID})?)?)?|Transcriptions(?:/${ID})?)(?:\\.[a-z0-9]{3,4})?$`
);
const MAX_FORM = 64 * 1024;
/** Twilio takes up to 5 minutes to move a number; a text sent from the region
 *  it isn't in is refused (21663) and not sent, so the other one is asked */
const MOVING_MS = 10 * 60_000;
const WRONG_REGION = 21663;
const notNow = () => Response.json({ code: null, message: "Phone isn't available just now: try again in a minute.", status: 503 }, { status: 503 });
const noAnswer = () => Response.json({ code: null, message: "Twilio didn't answer.", status: 502 }, { status: 502 });
const digits = (s: string | null) => (s || "").replace(/\D/g, "");

const keyIn = (request: Request): string => {
  try {
    return atob((request.headers.get("authorization") || "").replace(/^Basic\s+/i, "")).split(":")[0];
  } catch {
    return "";
  }
};

/** An app's request to Twilio: the answer from Ireland, or the request to
 *  send as every other (to the US, with the app's own key). Only for the
 *  company's own phone key, and an account that is ready in Ireland. A paused
 *  one is refused here, in both regions, whatever Twilio thinks of it: it is
 *  active there for the seconds that a move takes. */
export async function phoneApi(request: Request, env: Env, companyId: string): Promise<Response | Request> {
  const u = new URL(request.url);
  // Other products of Twilio (Lookup, transcripts): only refused for a paused phone
  const m = /^api(\.[a-z0-9-]+){0,2}\.twilio\.com\.?$/i.test(u.hostname) ? PATH.exec(u.pathname) : null;
  let ie: TwilioCreds;
  let numbers: PhoneNumberRow[];
  try {
    const row = await env.DB.prepare(`SELECT a.* FROM phone_account a JOIN phone_region r ON r.account_sid = a.account_sid WHERE a.company_id = ?`).bind(companyId).first<PhoneAccountRow>();
    if (!row) return request;
    if (row.status === "suspended" && (u.pathname.includes(row.account_sid!) || keyIn(request) === row.key_sid)) return Response.json({ code: 20005, message: "Phone is paused for this company.", status: 403 }, { status: 403 });
    if (row.status !== "active" || m?.[1] !== row.account_sid || !["GET", "HEAD", "POST", "DELETE"].includes(request.method)) return request;
    const secret = row.key_secret_sealed && (await open(env.BETTER_AUTH_SECRET, companyId, PHONE_KEY_NAME, row.key_secret_sealed));
    // Another key (an old one, the app's own): Twilio says what it thinks of it
    if (!secret || !same(request.headers.get("authorization") || "", "Basic " + btoa(`${row.key_sid}:${secret}`))) return request;
    ie = (await irelandCreds(env, row.account_sid))!;
    numbers = await liveNumbers(env.DB, companyId);
  } catch (e) {
    if (!m || /no such table/i.test(said(e))) return request; // (not for the phone, or before migration 0219)
    console.error("phone: an app's region not read", companyId, said(e));
    // An EU company: not to the US on a guess. Others go on as ever
    return (await companyRegion(env as PhoneEnv, companyId).catch(() => "eu")) === "eu" ? notNow() : request;
  }
  const body = request.method === "POST" ? await readCapped(request, MAX_FORM) : null;
  if (request.method === "POST" && body === null) return new Response("Too large", { status: 413 });
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  const usUrl = `https://api.twilio.com${u.pathname}${u.search}`;
  const toUs = () => new Request(usUrl, { method: request.method, headers, body, signal: request.signal });
  const irish = async (): Promise<Response> => {
    const h = new Headers(headers);
    h.set("authorization", "Basic " + btoa(`${ie.user}:${ie.pass}`));
    // (by hand: the account's token goes to Twilio's own address only)
    const res = await fetch(regionUrl(usUrl, ie.region), { method: request.method, headers: h, body, signal: request.signal, redirect: "manual" });
    const next = res.status >= 300 && res.status < 400 && request.method === "GET" ? res.headers.get("location") : null;
    return next ? fetch(new URL(next, regionUrl(usUrl, ie.region)).toString(), { signal: request.signal }) : res;
  };
  const what = m![2].split("/");
  const text = what[0] === "Messages";
  const form = body === null ? u.searchParams : new URLSearchParams(body);
  const [from, to] = [form.get("From"), form.get("To")];
  const inIreland = (n: PhoneNumberRow) => !!(text ? n.text_region : n.voice_region);
  const creates = request.method === "POST" && (what.length === 1 || (what[0] === "Conferences" && what[2] === "Participants" && what.length === 3));
  try {
    if (creates || what.length === 1) {
      // By the company's number in it; without one: Ireland when it has a number there
      const own = numbers.find((n) => digits(n.number) === digits(from)) ?? (creates ? undefined : numbers.find((n) => digits(n.number) === digits(to)));
      const wa = /^whatsapp:/i.test(from || "") || /^whatsapp:/i.test(to || "");
      const there = text && (wa || (!own && creates && (form.has("MessagingServiceSid") || digits(to).startsWith("1")))) ? false : own ? inIreland(own) : numbers.some(inIreland);
      // Said here, as Twilio's own refusal doesn't say what to do
      if (text && creates && there && digits(to).startsWith("1")) return Response.json({ code: null, message: `This number's texts go through Ireland. ${NO_US_TEXTS}`, status: 400 }, { status: 400 });
      const moving = text && creates && own && !wa && (own.region_due || (own.region_at && Date.parse(own.region_at) > Date.now() - MOVING_MS));
      if (!moving) return there ? await irish() : toUs();
      const first = there ? await irish() : await fetch(toUs());
      const code = first.status === 400 ? ((await first.clone().json().catch(() => null)) as { code?: unknown } | null)?.code : null;
      return code !== WRONG_REGION ? first : there ? toUs() : await irish();
    }
    // A call, recording or text by its id: in the region that has it, first
    // where the numbers are. A region that doesn't answer is an answer: the
    // other's "not there" must not pass for it (an app would take a
    // recording for deleted)
    const inUs = () => fetch(toUs(), { redirect: "manual" });
    const ask = (one: () => Promise<Response>) => one().catch((e) => (console.error("phone: a region not reached for an app", companyId, noNumbers(e)), noAnswer()));
    const [first, second] = numbers.some(inIreland) ? [irish, inUs] : [inUs, irish];
    const res = await ask(first);
    if (res.status !== 404 && res.status < 500) return res;
    const other = await ask(second);
    const use = res.status === 404 || (other.status !== 404 && other.status < 500) ? other : res;
    await (use === res ? other : res).body?.cancel().catch(() => {});
    return use;
  } catch (e) {
    console.error("phone: Ireland not reached for an app", companyId, noNumbers(e));
    return noAnswer();
  }
}
