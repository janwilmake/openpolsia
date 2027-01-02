// What env.COMPANY gives the company's inbox app beside its emails
// (app-company-run.ts checked who asks: the owner, in the live app
// APP_COMPANY_MAIL only, writes from its own pages):
//
// - social, answerSocial: the social inbox (social/inbox.ts), read where it
//   is kept, and answered through replySocial's own card with its rules and
//   caps, which the owner's press approves at once.
// - phone, deletePhone: the texts and calls of the company's numbers, read
//   from Twilio's own records each time, in every region they can be in
//   (phone-region.ts). We keep no copy. Its recordings and voicemails stay with the
//   phone app. Deleting is for good: the phone app's line (a signed POST to
//   /phone/forget, when it has that), then Twilio's record.
//
// Everything here is someone else's words: the app shows it as text, never
// as HTML, and marks it itself when it hands it to an AI.
import type { AppCompanyAnswer } from "./app-company";
import type { CompanyApps } from "./apps";
import type { McpDeps } from "../../mcp/mcp-tools";
import type { ToolContext } from "../../mcp/tools/context";
import { MAX_PENDING_CARDS, decideCard, markDecidedBy, pendingCardCount } from "../../platform/cards";
import { REPLY_MODES, SOCIAL_REPLY_ACTION, accountsMap, answerRefusal, ensureInboxTable, inboxAccounts, msgById, netLabel, ownAnswerRefusal, socialReplyCardActions, type ReplyMode, type SocialMessage } from "../social/inbox";
import { usableAccounts, type AccountRow } from "../social/social";
import { xAnswerCostLine } from "../social/x-price";
import { liveNumbers, phoneAccount, subCreds, type PhoneAccountRow, type PhoneEnv } from "../phone/phone";
import { accountPlaces } from "../phone/phone-region";
import { TWILIO_HOSTS, TwilioError, accountsCreds, noNumbers, twilio, twilioList, type Params, type TwilioCreds } from "../phone/twilio";

/** One page: what the app shows at once */
export const INBOX_PAGE = 50;
/** How long a text with a sign-in code is readable here */
export const CODE_SHOWN_MS = 24 * 3600_000;

export interface PageCursor {
  at: string;
  id: string;
}
/** "<ISO time>|<id>"; undefined: not one of ours */
export function pageCursor(v: unknown): PageCursor | undefined {
  const m = typeof v === "string" && v.length <= 100 ? /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)\|(\w{1,64})$/.exec(v) : null;
  return m && Number.isFinite(Date.parse(m[1])) ? { at: m[1], id: m[2] } : undefined;
}
const cursorOf = (x: PageCursor) => `${x.at}|${x.id}`;
const fail = (error: string, status: number): AppCompanyAnswer => ({ error, status });

// ---------- Social ----------

const payloadOf = (row: { payload: string }): Record<string, unknown> => {
  try {
    return JSON.parse(row.payload) || {};
  } catch {
    return {};
  }
};

/** WhatsApp, ours or through Unipile: its handle is its number */
const onWhatsApp = (a: Pick<AccountRow, "network">) => /^(unipile_)?whatsapp$/.test(a.network);
/** The phone number WhatsApp is on, as readPhone's numbers have it: one inbox
 *  per number. Ours is in the account's key (waKey), so also once it's off. */
const whatsappNumber = (network: string, key: string, a?: Pick<AccountRow, "network" | "handle">): { number?: string | null } =>
  network === "whatsapp" ? { number: key.replace(/^wa/, "+") } : a && onWhatsApp(a) ? { number: a.handle } : {};
/** What the account is called there: its username, else its page's or
 *  channel's name; on WhatsApp its own name. */
export function accountName(a: Pick<AccountRow, "network" | "handle" | "name">): string | null {
  const handle = onWhatsApp(a) ? null : a.handle?.trim();
  return handle ? (handle.startsWith("@") ? handle : "@" + handle) : a.name?.trim() || null;
}

/** A page of the social inbox with what was answered and whether each can be. */
export async function readSocial(ctx: ToolContext, before: PageCursor | null) {
  const sql = ctx.sql;
  ensureInboxTable(sql);
  const accounts = accountsMap(await inboxAccounts(ctx.env, ctx.db, ctx.companyId));
  const rows = [
    ...sql.exec(`SELECT * FROM social_message ${before ? "WHERE (received_at, id) < (?, ?)" : ""} ORDER BY received_at DESC, id DESC LIMIT ?`, ...(before ? [before.at, before.id] : []), INBOX_PAGE + 1)
  ] as SocialMessage[];
  const page = rows.slice(0, INBOX_PAGE);
  const cards = [
    ...sql.exec(
      `SELECT id, status, payload, decided_at FROM card WHERE kind = 'social_reply' AND json_valid(payload) AND json_extract(payload, '$.messageId') IN (SELECT value FROM json_each(?)) ORDER BY created_at`,
      JSON.stringify(page.map((m) => m.id))
    )
  ] as { id: string; status: string; payload: string; decided_at: string | null }[];
  const messages = page.map((m) => {
    const account = accounts.get(m.account_key);
    const mine = cards.map((c) => ({ ...c, p: payloadOf(c) })).filter((c) => c.p.messageId === m.id);
    const waiting = mine.find((c) => c.id === m.reply_card_id && c.status === "pending");
    const can = (mode: ReplyMode): true | string =>
      (!account || account.network !== m.network
        ? "The account it came to isn't connected any more."
        : account.owner_kind === "colleague"
          ? "It came to a colleague's own account: answer through your AI, and they approve it."
          : account.last_error === "reconnect"
            ? "The connection stopped working: connect the account again."
            : ownAnswerRefusal(account, ctx.mcp?.userId) || answerRefusal(sql, m, mode)) || true;
    return {
      id: m.id,
      network: m.network,
      label: netLabel(m.network),
      account: account?.label ?? null,
      accountKey: m.account_key,
      ...whatsappNumber(m.network, m.account_key, account),
      kind: m.kind,
      thread: m.thread_ref,
      from: m.author_name || m.author_handle || m.author_id,
      handle: m.author_handle,
      text: m.body,
      url: m.url,
      at: m.received_at,
      edited: m.edited_at,
      repliedAt: m.replied_at,
      windowEnds: m.window_ends_at,
      answers: mine.filter((c) => c.status === "done").map((c) => ({ text: String(c.p.text ?? ""), at: c.decided_at })),
      // A draft their AI made, still to be approved
      waiting: waiting ? { card: waiting.id, text: String(waiting.p.text ?? "") } : null,
      // An answer was cut off while it was sent: it may have gone out
      unsure: !!m.sending_at && !mine.some((c) => c.status === "sending"),
      can: { reply: can("reply"), dm: can("dm"), private: can("private_reply") },
      costs: m.network === "x" ? xAnswerCostLine(m.kind === "dm") : null
    };
  });
  const last = page[page.length - 1];
  // Its people's own: read where they share them (inbox-share.ts), else by name only
  const own = new Set([...accounts.values()].map((a) => `${a.network}:${a.account_id}`));
  const personal = (await usableAccounts(ctx.db, ctx.companyId)).filter((a) => a.owner_kind === "user" && !own.has(`${a.network}:${a.account_id}`));
  const shownAs = (a: AccountRow & { label: string }) => ({ key: a.account_key, network: a.network, label: a.label, name: accountName(a), ...whatsappNumber(a.network, a.account_key, a) });
  return {
    messages,
    accounts: [...[...accounts.values()].map((a) => (a.owner_kind === "user" ? { ...shownAs(a), personal: true, read: true } : shownAs(a))), ...[...accountsMap(personal).values()].map((a) => ({ ...shownAs(a), personal: true, read: false }))],
    cursor: rows.length > page.length && last ? cursorOf({ at: last.received_at, id: last.id }) : null
  };
}

/** Messages being answered now, in this company's object: a second press meanwhile sends nothing */
const answering = new Set<string>();
const SENDING = "An answer to this message is being sent right now.";

/** The owner's press on Send: replySocial's card (its checks; a waiting
 *  draft is replaced), approved at once (sendSocialReply: once, its caps,
 *  what X costs). Not sent: the card waits in the approvals, unless it can
 *  never go. */
export async function answerSocial(
  ctx: ToolContext,
  a: { id: unknown; text: unknown; opts: unknown },
  o: { by: string; userId: string; app: string; draft: (input: Record<string, unknown>) => Promise<AppCompanyAnswer> }
): Promise<AppCompanyAnswer> {
  const sql = ctx.sql;
  const opts = (a.opts && typeof a.opts === "object" ? a.opts : {}) as { mode?: unknown; repliedAt?: unknown; again?: unknown };
  const mode = opts.mode ?? "reply";
  if (typeof a.id !== "string" || typeof a.text !== "string" || !(REPLY_MODES as readonly unknown[]).includes(mode) || (opts.repliedAt !== null && typeof opts.repliedAt !== "string"))
    return fail('answerSocial(id, text, { mode, repliedAt, again }): mode "reply", "dm" or "private_reply"; repliedAt as social() gave it (null when it wasn\'t answered).', 400);
  if (!ctx.env) return fail("Answering isn't available here.", 503);
  ensureInboxTable(sql);
  const sender = { sql, resendApiKey: "", companySlug: ctx.companySlug, companyName: ctx.companyName };
  const key = `${ctx.companyId}|${a.id}`;
  if (answering.has(key)) return fail(SENDING, 409);
  answering.add(key);
  try {
    const m = msgById(sql, a.id);
    if (!m) return fail("This message isn't in the inbox any more.", 404);
    if (m.replied_at !== opts.repliedAt) return fail("An answer to this message went out meanwhile. Look at it again before you send another.", 409);
    const busy = () => [...sql.exec("SELECT 1 FROM card WHERE kind = 'social_reply' AND status = 'sending' AND json_valid(payload) AND json_extract(payload, '$.messageId') = ? LIMIT 1", m.id)].length > 0;
    if (busy()) return fail(SENDING, 409);
    // Cut off mid-send (a restart): it may have gone out, and a new draft would clear that mark
    if (m.sending_at && opts.again !== true) return fail("An answer to this message was cut off while it was sent, and may have gone out. Check there first; send it again only if it didn't arrive.", 409);
    if (pendingCardCount(sql) >= MAX_PENDING_CARDS) return fail(`${MAX_PENDING_CARDS} things already wait for your approval. Approve or reject one first, then send this.`, 409);
    const account = accountsMap(await inboxAccounts(ctx.env, ctx.db, ctx.companyId)).get(m.account_key);
    if (account?.owner_kind === "colleague") return fail("It came to a colleague's own account: answer through your AI, and they approve it.", 403);
    const theirs = account && ownAnswerRefusal(account, o.userId);
    if (theirs) return fail(theirs, 403);
    const made = await o.draft({ messageId: m.id, text: a.text, mode });
    if (!("ok" in made)) return made;
    const card = String((made.data as { card?: unknown })?.card ?? "");
    // Approved elsewhere meanwhile (the approvals). From here to decideCard's claim nothing else runs
    if (busy() || msgById(sql, m.id)?.replied_at !== m.replied_at) {
      await decideCard(sender, card, "reject", undefined, undefined, {});
      return fail("An answer to this message went out meanwhile. Look at it again before you send another.", 409);
    }
    const actions = socialReplyCardActions({ env: ctx.env, sql, companyId: async () => ctx.companyId });
    const out = await decideCard(sender, card, "approve", undefined, undefined, { ...actions, [SOCIAL_REPLY_ACTION]: (p) => actions[SOCIAL_REPLY_ACTION](p, o.userId) });
    markDecidedBy(sql, card, o.by, `app ${o.app}`);
    ctx.onDataChange?.("card");
    if ("error" in out) return fail(out.error, 400);
    return { ok: true, data: { sent: true, result: out.card.result ?? null } };
  } finally {
    answering.delete(key);
  }
}

// ---------- Texts and calls ----------

/** What one list read takes: the newest page, and an older one (from its days on, 1,000 a request) */
const FIRST = 200;
const OLDER = 5000;
/** A forwarded call this long (seconds) counts as picked up: a shorter one can be the founder's own voicemail */
const SURELY_ANSWERED = 60;

export interface PhoneItem {
  /** Twilio's id (SM, MM or CA...) */
  id: string;
  kind: "text" | "call";
  /** From the company */
  out: boolean;
  /** The company's number */
  number: string;
  /** The other side */
  with: string;
  at: string;
  /** text: received, sent, delivered, failed; call: answered, missed, ongoing, ended (over, and Twilio's record doesn't say for sure whether somebody picked up) */
  status: string;
  /** A call's length */
  seconds: number | null;
  /** A text's words; null: a sign-in code of over a day old */
  text: string | null;
  /** It reads as a sign-in code */
  code: boolean;
  /** Pictures and files sent with a text (how many; they stay at Twilio) */
  files: number;
}

const isoOf = (...v: unknown[]): string | null => {
  for (const x of v) {
    const t = typeof x === "string" && x ? Date.parse(x) : NaN;
    if (Number.isFinite(t)) return new Date(t).toISOString();
  }
  return null;
};

const CODE_WORD = /\b(?:codes?|otp|2fa|pin|passcode|password|verif\w*|authenti\w*|log[- ]?in|sign[- ]?in|wachtwoord|inlog\w*|anmelde\w*|bestätigung\w*|código|codice|contraseña)\b/i;
/** A text that holds a sign-in code: a number of 4 to 8 digits (or 3-3, or letters and digits as G-123456), and a word for one */
export function looksLikeCode(text: string): boolean {
  return CODE_WORD.test(text) && /(?:^|[^\d+.,€$£-])(?:[A-Z]{1,3}-)?(?:\d{4,8}|\d{3}[ -]\d{3})(?![\d]|[.,]\d)/.test(text);
}

/** One of Twilio's messages as the app gets it; null: WhatsApp's (in the social inbox) or unusable */
export function textItem(m: any, now = Date.now()): PhoneItem | null {
  const at = isoOf(m?.date_sent, m?.date_created);
  if (!at || !/^(SM|MM)[0-9a-f]{32}$/.test(String(m?.sid)) || /^whatsapp:/i.test(String(m.from)) || /^whatsapp:/i.test(String(m.to))) return null;
  const out = m.direction !== "inbound";
  const body = String(m.body ?? "").slice(0, 4000);
  const code = looksLikeCode(body);
  const s = String(m.status ?? "");
  return {
    id: m.sid,
    kind: "text",
    out,
    number: String((out ? m.from : m.to) ?? ""),
    with: String((out ? m.to : m.from) ?? ""),
    at,
    status: !out ? "received" : s === "failed" || s === "undelivered" || s === "canceled" ? "failed" : s === "delivered" ? "delivered" : "sent",
    seconds: null,
    text: code && now - Date.parse(at) > CODE_SHOWN_MS ? null : body,
    code,
    files: Number(m.num_media) || 0
  };
}

/** One call with its legs (the calls a <Dial> in it made) as the app gets it. */
export function callItem(c: any, legs: any[]): PhoneItem | null {
  const at = isoOf(c?.start_time, c?.date_created);
  if (!at || !/^CA[0-9a-f]{32}$/.test(String(c?.sid))) return null;
  // A call from the browser (client:...) comes in at Twilio, and goes out to its leg's number
  const browser = /^client:/i.test(String(c.from));
  const out = browser || c.direction !== "inbound";
  // Out: "call me first" rings the founder, and its leg the customer
  const leg = out ? legs.find((l) => l?.to && !/^client:/i.test(String(l.to))) : undefined;
  const going = (x: any) => ["queued", "ringing", "in-progress"].includes(String(x?.status));
  const over = (x: any) => ["no-answer", "busy", "failed", "canceled"].includes(String(x?.status));
  const seconds = Number(c.duration) || 0;
  let status = "ended";
  if (going(c)) status = "ongoing";
  else if (over(c)) status = "missed";
  else if (legs.length && legs.every(over)) status = "missed";
  else if (leg ? leg.status === "completed" : legs.some((l) => l?.status === "completed" && Number(l.duration) >= SURELY_ANSWERED)) status = "answered";
  return {
    id: c.sid,
    kind: "call",
    out,
    number: String((out ? leg?.from ?? c.from : c.to) ?? ""),
    with: String((out ? leg?.to ?? c.to : c.from) ?? ""),
    at,
    status,
    seconds,
    text: null,
    code: false,
    files: 0
  };
}

/** A cursor's id that comes after every one of Twilio's: what has its time is still to come */
const FROM_HERE = "zz";
type Place = { region: string; who: TwilioCreds[] };
type PhoneDeps = McpDeps & { apps: CompanyApps };

async function placesOf(d: PhoneDeps): Promise<{ env: PhoneEnv; row: PhoneAccountRow; places: Place[] } | null> {
  const env = d.env as unknown as PhoneEnv | undefined;
  const row = env ? await phoneAccount(d.db, d.companyId) : null;
  if (!env || !row?.account_sid || (row.status !== "active" && row.status !== "suspended")) return null;
  const places = await accountPlaces(env, row, await subCreds(env, row), accountsCreds(env));
  if (!places.length) throw new Error("no credentials for the company's phone");
  return { env, row, places };
}

/** As the account itself, else as our main account (a paused phone refuses its own) */
async function asEither<T>(p: Place, fn: (c: TwilioCreds) => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn(p.who[i]);
    } catch (e) {
      if (!(e instanceof TwilioError && (e.status === 401 || e.status === 403)) || i + 1 >= p.who.length) throw e;
    }
  }
}
const TWILIO_DOWN = "Twilio, the phone company, didn't answer. Try again in a minute.";
const base = (row: PhoneAccountRow) => `${TWILIO_HOSTS.api}/Accounts/${row.account_sid}`;

/** A page of texts and calls together, newest first. ai: for their AI, which
 *  gets no sign-in code, however new. */
export async function readPhone(d: PhoneDeps, before: PageCursor | null, ai = false, now = Date.now()): Promise<AppCompanyAnswer> {
  let lists: { kind: "text" | "call"; rows: any[]; full: boolean }[];
  let at: Awaited<ReturnType<typeof placesOf>>;
  try {
    at = await placesOf(d);
    if (!at) return { ok: true, data: { items: [], numbers: [], names: {}, cursor: null } };
    const { row, places } = at;
    const max = before ? OLDER : FIRST;
    // Twilio filters by day: up to two days after, so a call's legs past midnight are there too, whether or not it counts that day itself
    const until = before ? new Date(Date.parse(before.at) + 2 * 86400_000).toISOString().slice(0, 10) : null;
    lists = await Promise.all(
      places.flatMap((p) =>
        ([["text", "Messages", "messages", "DateSent<"], ["call", "Calls", "calls", "StartTime<"]] as const).map(async ([kind, path, key, upTo]) => {
          const params: Params = { PageSize: Math.min(max, 1000), ...(until ? { [upTo]: until } : {}) };
          const rows = await asEither(p, (c) => twilioList(c, `${base(row)}/${path}.json`, key, params, max, { timeoutMs: 10_000 }));
          return { kind, rows, full: rows.length >= max };
        })
      )
    );
  } catch (e) {
    console.error("inbox app: phone not read", d.companyId, noNumbers(e));
    return fail(TWILIO_DOWN, 503);
  }
  const items = new Map<string, PhoneItem>();
  // A list that was cut says nothing of what is older than its last row
  let horizon = "";
  for (const l of lists) {
    const times = l.rows.map((r) => isoOf(r?.date_sent, r?.start_time, r?.date_created)).filter((t): t is string => !!t);
    if (l.full && times.length) horizon = [horizon, times.reduce((a, b) => (a < b ? a : b))].sort()[1];
    const legs = new Map<string, any[]>();
    if (l.kind === "call") for (const c of l.rows) if (c?.parent_call_sid) legs.set(c.parent_call_sid, [...(legs.get(c.parent_call_sid) ?? []), c]);
    for (const r of l.rows) {
      const x = l.kind === "text" ? textItem(r, now) : r?.parent_call_sid ? null : callItem(r, legs.get(r?.sid) ?? []);
      if (x) items.set(x.id, ai && x.code ? { ...x, text: null } : x);
    }
  }
  if (before && horizon >= before.at) return fail("There were too many texts or calls around that day to read them here: see them at Twilio or in the phone app.", 503);
  const after = (x: PageCursor, y: PageCursor) => x.at < y.at || (x.at === y.at && x.id < y.id);
  const sorted = [...items.values()].sort((a, b) => (after(a, b) ? 1 : -1)).filter((x) => x.at > horizon && (!before || after(x, before)));
  const page = sorted.slice(0, INBOX_PAGE);
  const last = page[page.length - 1];
  const lines = await liveNumbers(d.db, d.companyId);
  const names = Object.fromEntries(lines.filter((n) => n.name).map((n) => [n.number, n.name]));
  return { ok: true, data: { items: page, numbers: lines.map((n) => n.number), names, cursor: last && sorted.length > page.length ? cursorOf(last) : horizon ? cursorOf({ at: horizon, id: FROM_HERE }) : null } };
}

/** Delete one text or call for good: the phone app's line first, Twilio's
 *  record last, so that what fails on the way is still listed here and can be
 *  deleted again. */
export async function deletePhone(d: PhoneDeps, id: unknown): Promise<AppCompanyAnswer> {
  const m = typeof id === "string" ? /^(SM|MM|CA)[0-9a-f]{32}$/.exec(id) : null;
  if (!m) return fail("deletePhone(id): the id of a text or call from phone().", 400);
  const sid = id as string;
  const call = m[1] === "CA";
  try {
    const at = await placesOf(d);
    if (!at) return fail("The company's phone isn't on.", 404);
    const { row, places } = at;
    const url = `${base(row)}/${call ? "Calls" : "Messages"}/${sid}`;
    const missing = (e: unknown) => {
      if (e instanceof TwilioError && e.status === 404) return null;
      throw e;
    };
    // Where it is: one region has it
    let found: { place: Place; record: any } | null = null;
    for (const place of places) {
      const record = await asEither(place, (c) => twilio(c, "GET", `${url}.json`, {}, { timeoutMs: 10_000 })).catch(missing);
      if (record?.sid === sid) {
        found = { place, record };
        break;
      }
    }
    if (!found) return fail("This text or call isn't there any more.", 404);
    const { place, record } = found;
    const list = (path: string, key: string, params: Params) => asEither(place, (c) => twilioList(c, `${base(row)}/${path}.json`, key, { ...params, PageSize: 50 }, 50));
    const legs = call ? await list("Calls", "calls", { ParentCallSid: sid }) : [];
    const item = call ? callItem(record, legs) : textItem(record);
    if (!item || record.parent_call_sid) return fail("This text or call can't be deleted here.", 400);
    if (item.status === "ongoing") return fail("This call is still going on. Delete it when it is over.", 409);
    const app = await forgetInApps(d, sid, call);
    if (typeof app === "string") return fail(`The phone app "${app}" didn't answer, so nothing is deleted at Twilio yet. Try again in a minute.`, 503);
    const drop = (path: string) => asEither(place, (c) => twilio(c, "DELETE", `${base(row)}/${path}.json`)).catch(missing);
    if (call) {
      const legSids = legs.map((l) => String(l?.sid)).filter((s) => /^CA[0-9a-f]{32}$/.test(s));
      for (const s of [...legSids, sid]) {
        for (const r of await list("Recordings", "recordings", { CallSid: s })) if (/^RE[0-9a-f]{32}$/.test(String(r?.sid))) await drop(`Recordings/${r.sid}`);
      }
      for (const s of legSids) await drop(`Calls/${s}`);
    }
    await drop(`${call ? "Calls" : "Messages"}/${sid}`);
    return { ok: true, data: { deleted: true, app } };
  } catch (e) {
    console.error("inbox app: phone record not deleted", d.companyId, noNumbers(e));
    return fail("It isn't deleted everywhere yet: Twilio, the phone company, refused or didn't answer. Try again in a minute.", 503);
  }
}

/** Every phone app of the company's numbers deletes its own line, sound and
 *  text of it (one app can text from another's number). false: one has no way
 *  to (an older one), or there is none to ask; a name: that one failed, so try again. */
async function forgetInApps(d: PhoneDeps, sid: string, call: boolean): Promise<boolean | string> {
  const names = [...new Set((await liveNumbers(d.db, d.companyId)).map((n) => n.app).filter((a): a is string => !!a))];
  const body = new URLSearchParams({ [call ? "CallSid" : "MessageSid"]: sid }).toString();
  const said = await Promise.all(
    names.map((app) => d.apps.deliverPhone(app, "production", { method: "POST", path: "/phone/forget", query: "", contentType: "application/x-www-form-urlencoded", body }, d.companySlug))
  );
  const failed = names.find((_, i) => said[i].status >= 500 || said[i].moving);
  return failed ?? (names.length > 0 && said.every((r) => r.status >= 200 && r.status < 300));
}
