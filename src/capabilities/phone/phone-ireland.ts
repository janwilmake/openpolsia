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
// 3. phoneApi: a phone app asks Twilio at api.twilio.com with the company's
//    key; that address is in its own code. Its requests pass through
//    AppGateway (apps.ts), and this sends them to the region the number, the
//    call or the recording is in. So the apps that are live need no update,
//    none has a key for Ireland, and none can choose the US by mistake.
import { companyRegion } from "../../platform/company-region";
import { alertOwner } from "../../platform/owner-alert";
import { open } from "../../platform/secrets";
import { escapeHtml, type Env } from "../../platform/types";
import { activeAccount, liveNumbers, setDialingPermissions, type PhoneAccountRow, type PhoneEnv, type PhoneNumberRow } from "./phone";
import { readCapped } from "./phone-hook";
import { PHONE_KEY_NAME } from "./phone-keys";
import { IRELAND, irelandCreds, keepIrelandToken, readIrelandToken, textsRegion } from "./phone-region";
import { TWILIO_HOSTS, TwilioError, regionUrl, same, twilio, twilioList, type TwilioCreds } from "./twilio";

type Region = "ie1" | "us1";
const said = (e: unknown) => String((e as Error)?.message || e).slice(0, 300);

/** The account's credentials in Ireland, made ready when they aren't. Kept
 *  only once its dialing permissions there are set: without them no number of
 *  it goes there. us: its credentials in the US. */
export async function prepareIreland(env: PhoneEnv, us: TwilioCreds): Promise<TwilioCreds> {
  const had = await irelandCreds(env, us.user).catch(() => null);
  if (had) return had;
  const ie = await readIrelandToken(env, us.user, us.pass);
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

async function lineOf(env: PhoneEnv, companyId: string, number: string): Promise<{ row: PhoneAccountRow; us: TwilioCreds; n: PhoneNumberRow } | { error: string }> {
  const a = await activeAccount(env, companyId);
  if ("error" in a) return { error: a.error };
  const n = (await liveNumbers(env.DB, companyId)).find((x) => x.number === number);
  return n ? { row: a.row, us: a.creds, n } : { error: "Not one of the company's numbers." };
}

/** Before a move, and after one: where the number is, what Twilio says, what
 *  stands in the way of `to`, and where its calls since the last move were
 *  handled. Changes nothing. */
export async function checkNumberRegion(env: PhoneEnv, companyId: string, number: string, to: Region) {
  const line = await lineOf(env, companyId, number);
  if ("error" in line) return { ok: false, problems: [line.error] };
  const { us, n } = line;
  const problems: string[] = [];
  const no = (what: string) => (e: unknown) => (problems.push(`${what}: ${said(e)}`), null);
  let ie = await irelandCreds(env, us.user).catch(no("Ireland's credentials"));
  const prepared = !!ie;
  if (!ie) ie = await readIrelandToken(env, us.user, us.pass).catch(no("Ireland"));
  const twilioSays = await routeOf(us, number).catch(no("Twilio's routing"));
  const [inUs, inIreland] = [await addressesOf(us, n.sid).catch(no("the US addresses")), ie && (prepared || n.voice_region) ? await twilio(ie, "GET", numberAt(ie, n.sid)).catch(no("the addresses in Ireland")) : null];
  const calls: Record<string, number> = {};
  if (n.region_at && ie) for (const [name, c] of [["us1", us], ["ie1", ie]] as const) await twilioList(c, `${TWILIO_HOSTS.api}/Accounts/${c.user}/Calls.json`, "calls", { To: number, "StartTime>": n.region_at.slice(0, 10), PageSize: 50 }, 50).then((l) => (calls[name] = l.filter((x) => Date.parse(x?.date_created || x?.start_time) >= Date.parse(n.region_at!)).length), no(`calls in ${name}`));
  const text = to === IRELAND ? ((await textsRegion(env, n)) ?? "us1") : "us1";
  const now = { voice: n.voice_region || "us1", text: n.text_region || "us1" };
  if (twilioSays && !n.region_due && !isRoute(twilioSays, now)) problems.push("Twilio's routing isn't what we have on record.");
  if (now.voice === IRELAND && inUs && inIreland && differs(inUs, inIreland).length) problems.push(`The addresses in the two regions differ: ${differs(inUs, inIreland).join(", ")}.`);
  return { ok: !problems.length, number, now, since: n.region_at || null, ...(n.region_due ? { unfinished: n.region_due } : {}), twilio: twilioSays, would: { voice: to, text }, prepared, callsSince: calls, problems };
}

/** One number's calls and texts to Ireland, or back to the US. Safe to do
 *  again. Not ok: it is where it was, unless the text says otherwise. */
export async function setNumberRegion(env: PhoneEnv, companyId: string, number: string, to: Region, now = Date.now()): Promise<{ ok: true; number: string; voice: Region; text: Region } | { ok: false; error: string }> {
  const line = await lineOf(env, companyId, number);
  if ("error" in line) return { ok: false, error: line.error };
  const { us, n } = line;
  const at = new Date(now).toISOString();
  const db = env.DB;
  const set = (voice: string | null | undefined, text: string | null | undefined, since: string | null | undefined, due: Region | null) =>
    db.prepare(`UPDATE phone_number SET voice_region = ?, text_region = ?, region_at = ?, region_due = ?, updated_at = ? WHERE sid = ?`).bind(voice ?? null, text ?? null, since ?? null, due, at, n.sid).run();
  // What it goes back to when this fails: tried again only when it was before
  const undo = () => set(n.voice_region, n.text_region, n.region_at, n.region_due ?? null);
  let flipped = false;
  try {
    const text = to === IRELAND ? await textsRegion(env, n) : null;
    const want = { voice: to, text: text ?? "us1" };
    if (to === IRELAND || n.voice_region) {
      const ie = to === IRELAND ? await prepareIreland(env, us) : await irelandCreds(env, us.user);
      if (!ie) throw new Error("no credentials in Ireland");
      // From here a new address for the number is set in both regions (phone.ts assignNumber)
      await db.prepare(`UPDATE phone_number SET region_due = ? WHERE sid = ?`).bind(to, n.sid).run();
      const [from, into] = n.voice_region ? [ie, us] : [us, ie];
      if ((n.voice_region || "us1") !== to) {
        const now = await addressesOf(from, n.sid);
        await twilio(into, "POST", numberAt(into, n.sid), Object.fromEntries(FIELDS.map((f) => [paramOf(f), String(now[f] || "")])));
        const wrong = differs(now, await addressesOf(into, n.sid));
        if (wrong.length) throw new Error(`Twilio didn't take the number's ${wrong.join(", ")} in the other region`);
      }
    }
    const was = await routeOf(us, number);
    // Our record first: from the moment Twilio follows, the apps' texts must go there
    await set(want.voice === IRELAND ? IRELAND : null, text, at, to);
    flipped = true;
    if (!isRoute(was, want)) {
      const asked = await twilio(us, "POST", `${TWILIO_HOSTS.routes}/PhoneNumbers/${encodeURIComponent(number)}`, { voiceRegion: want.voice, ...(was.text !== want.text ? { messagingRegion: want.text } : {}) }).then(() => null, said);
      // No answer isn't a no: Twilio's own word counts
      const is = await routeOf(us, number).catch(() => null);
      if (!is) return { ok: false, error: `Twilio didn't say whether ${number} moved. Calls work in both regions; this is finished by itself within 15 minutes.` };
      if (!isRoute(is, want)) {
        // Half of it: back to what it was
        if (!isRoute(is, was)) await twilio(us, "POST", `${TWILIO_HOSTS.routes}/PhoneNumbers/${encodeURIComponent(number)}`, { voiceRegion: was.voice, messagingRegion: was.text });
        throw new Error(asked || "Twilio kept the number where it was");
      }
    }
    await db.prepare(`UPDATE phone_number SET region_due = NULL WHERE sid = ?`).bind(n.sid).run();
    return { ok: true, number, voice: to, text: want.text as Region };
  } catch (e) {
    console.error("phone: number not moved", companyId, to, flipped, said(e));
    await undo().catch((err) => console.error("phone: a number's region not put back", said(err)));
    return { ok: false, error: said(e) };
  }
}

/** Every 15 minutes (phone.ts phoneTick): moves that didn't finish */
export async function finishNumberRegions(env: PhoneEnv, now = Date.now()): Promise<void> {
  const { results } = await env.DB.prepare(
    `SELECT n.* FROM phone_number n JOIN phone_account a ON a.company_id = n.company_id WHERE n.region_due IS NOT NULL AND n.released_at IS NULL AND a.status = 'active' LIMIT 20`
  )
    .all<PhoneNumberRow>()
    .catch((e) => {
      // Before migration 0218
      if (/no such column/i.test(String((e as Error)?.message ?? e))) return { results: [] as PhoneNumberRow[] };
      throw e;
    });
  for (const n of results ?? []) {
    const r = await setNumberRegion(env, n.company_id, n.number, n.region_due!, now);
    if (!r.ok) await alertOwner(env, `phone_region:${n.sid}`, "Phone: a number isn't in its region yet", `<p>Company ${escapeHtml(n.company_id)}: a number should go to ${n.region_due === IRELAND ? "Ireland" : "the US"} and Twilio refuses (${escapeHtml(r.error)}). It works where it is; tried again every 15 minutes.</p>`);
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
const digits = (s: string | null) => (s || "").replace(/\D/g, "");

/** An app's request to Twilio: the answer from Ireland, or the request to
 *  send as every other (to the US, with the app's own key). Only for the
 *  company's own phone key, and an account that is ready in Ireland and
 *  active: a stopped one calls from nowhere, whatever Twilio does there. */
export async function phoneApi(request: Request, env: Env, companyId: string): Promise<Response | Request> {
  const u = new URL(request.url);
  const m = PATH.exec(u.pathname);
  if (!m || !["GET", "HEAD", "POST", "DELETE"].includes(request.method)) return request;
  let ie: TwilioCreds;
  let numbers: PhoneNumberRow[];
  try {
    const row = await env.DB.prepare(`SELECT a.* FROM phone_account a JOIN phone_region r ON r.account_sid = a.account_sid WHERE a.company_id = ? AND a.account_sid = ? AND a.status = 'active'`).bind(companyId, m[1]).first<PhoneAccountRow>();
    if (!row) return request;
    const secret = row.key_secret_sealed && (await open(env.BETTER_AUTH_SECRET, companyId, PHONE_KEY_NAME, row.key_secret_sealed));
    // Another key (an old one, the app's own): Twilio says what it thinks of it
    if (!secret || !same(request.headers.get("authorization") || "", "Basic " + btoa(`${row.key_sid}:${secret}`))) return request;
    ie = (await irelandCreds(env, row.account_sid))!;
    numbers = await liveNumbers(env.DB, companyId);
  } catch (e) {
    if (/no such table/i.test(said(e))) return request; // before migration 0218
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
  const what = m[2].split("/");
  const text = what[0] === "Messages";
  const form = body === null ? u.searchParams : new URLSearchParams(body);
  const [from, to] = [form.get("From"), form.get("To")];
  const inIreland = (n: PhoneNumberRow) => !!(text ? n.text_region : n.voice_region);
  const creates = request.method === "POST" && (what.length === 1 || (what[0] === "Conferences" && what[2] === "Participants" && what.length === 3));
  try {
    if (creates || what.length === 1) {
      // By the company's number in it; without one: Ireland when it has a number there
      const own = numbers.find((n) => digits(n.number) === digits(from)) ?? (creates ? undefined : numbers.find((n) => digits(n.number) === digits(to)));
      const there = text && (/^whatsapp:/i.test(from || "") || /^whatsapp:/i.test(to || "") || (!own && creates && (form.has("MessagingServiceSid") || digits(to).startsWith("1")))) ? false : own ? inIreland(own) : numbers.some(inIreland);
      const moving = text && creates && own && (own.region_due || (own.region_at && Date.parse(own.region_at) > Date.now() - MOVING_MS));
      if (!moving) return there ? await irish() : toUs();
      const first = there ? await irish() : await fetch(toUs());
      const code = first.status === 400 ? ((await first.clone().json().catch(() => null)) as { code?: unknown } | null)?.code : null;
      return code !== WRONG_REGION ? first : there ? toUs() : await irish();
    }
    // A call, recording or text by its id: in the region that has it. Ireland
    // not answering is an answer: the US's "not there" must not pass for it
    // (an app would take a recording for deleted)
    const res = await irish();
    if (res.status !== 404) return res;
    await res.body?.cancel().catch(() => {});
    return toUs();
  } catch (e) {
    console.error("phone: Ireland not reached for an app", companyId, said(e));
    return Response.json({ code: null, message: "Twilio didn't answer.", status: 502 }, { status: 502 });
  }
}
