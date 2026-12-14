// Telegram in the social inbox (inbox.ts): the founder's bot (the one that
// posts to their channel, social-telegram.ts) tells us what it gets.
//
// - The poll only sets the bot's webhook up, once (setWebhook: our
//   /webhooks/telegram/<id> on the company's brand site, a secret_token
//   Telegram sends back in X-Telegram-Bot-Api-Secret-Token; only its
//   SHA-256 is kept, in social_inbox). A bot has one webhook: one that read
//   its updates elsewhere (getUpdates, another webhook) now sends them here.
// - What is taken (allowed_updates: message): a private chat with the bot
//   (a DM: the person started the bot, so the bot may write to them), and
//   in a group (the channel's discussion group, where comments are) a reply
//   to the channel's post or to the bot, or a message naming @the-bot.
//   Other group talk isn't stored. In a group the bot sees comments only
//   when it is an admin there (or its privacy mode is off in @BotFather).
// - An answer: sendMessage in that chat, replying to the message; a DM:
//   sendMessage to the person (only one who wrote to the bot first).
// - The webhook's request: its id and secret checked (timing-safe), its
//   body read up to 256 KB; always 200 once checked (Telegram retries
//   otherwise), the messages stored in the background.
import { open } from "../../platform/secrets";
import { ALL_BRANDS, companyBrand, siteHostsOf } from "../../platform/brand";
import { b64url, sha256Hex, timingSafeEqual } from "../../platform/encode";
import { readCapped } from "../../platform/net-guard";
import type { Env } from "../../platform/types";
import { InboxError, type InboxProvider } from "./inbox-providers";
import { companyInboxOn, inboxReads, ingestSocialMessages, metaOf, setInboxNote, updateInboxState, type InboxMessage, type SocialMessage } from "./inbox";
import { accountByKey, call, markReconnect, type AccountRow } from "./social";
import { TELEGRAM_TOKEN } from "./social-telegram";

export const TELEGRAM_HOOK_PATH = "/webhooks/telegram/";
const API = "https://api.telegram.org/bot";
const HOOK_ID = /^[A-Za-z0-9_-]{32}$/;
const SECRET = /^[A-Za-z0-9_-]{1,256}$/;
const BOT_NAME = /^[A-Za-z][A-Za-z0-9_]{3,31}$/;
const CHAT_ID = /^-?\d{1,20}$/;
/** The setup's version: a new one sets every bot's webhook again */
const HOOK_VERSION = 1;
const BODY_MAX = 256 * 1024;

const bot = (token: string, method: string) => `${API}${token}/${method}`;
const tg = (token: string, method: string, body: Record<string, unknown>) =>
  call(bot(token, method), { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(body) });

async function botToken(env: Env, row: AccountRow): Promise<string> {
  const token = await open(env.BETTER_AUTH_SECRET, row.company_id, "social:telegram:token", row.token_enc);
  if (!token || !TELEGRAM_TOKEN.test(token)) throw new InboxError("The Telegram connection stopped working: the founder connects it again (connectSocial).");
  return token;
}

export const TELEGRAM_ELSEWHERE_NOTE =
  "This Telegram bot already sends its messages elsewhere (a webhook that isn't ours): we don't take it over. To read them here, remove that webhook (or use a new bot), then connectSocial telegram inbox true again.";
export const TELEGRAM_REMOVED_NOTE =
  "This Telegram bot's webhook to us was removed (the bot may read its updates with getUpdates or elsewhere now): we don't set it again by ourselves. To read its messages here, connectSocial telegram inbox true again.";
export const TELEGRAM_TWICE_NOTE = "This Telegram bot's messages are read for another account already: one bot is read for one account. Use a bot of its own here.";
/** Our own webhook address's id, when url is one (on one of our sites), else null */
function ourHookId(url: string): string | null {
  try {
    const u = new URL(url);
    const m = /^\/webhooks\/telegram\/([A-Za-z0-9_-]{32})$/.exec(u.pathname);
    return u.protocol === "https:" && m && ALL_BRANDS.some((b) => siteHostsOf(b).includes(u.hostname)) ? m[1] : null;
  } catch {
    return null;
  }
}

/** The bot's webhook to us, once (and again for a new HOOK_VERSION). Never
 *  in place of a webhook that isn't ours, nor of one that reads the bot for
 *  another account here: the account's note says so instead. */
async function ensureWebhook(env: Env, row: AccountRow): Promise<void> {
  const state = await env.DB.prepare(`SELECT hook_id, hook_meta FROM social_inbox WHERE company_id = ? AND account_key = ?`)
    .bind(row.company_id, row.account_key)
    .first<{ hook_id: string | null; hook_meta: string | null }>();
  let meta: any = {};
  try {
    meta = JSON.parse(state?.hook_meta || "{}");
  } catch {}
  const token = await botToken(env, row);
  const info = await tg(token, "getWebhookInfo", {});
  if (info.status === 401 || info.status === 404) {
    await markReconnect(env.DB, row);
    return;
  }
  if (info.status !== 200 || info.json?.ok !== true) return;
  const now = String(info.json.result?.url || "");
  const theirs = now ? ourHookId(now) : null;
  if (state?.hook_id && theirs === state.hook_id && meta?.v === HOOK_VERSION) return;
  if (now && !theirs) {
    await setInboxNote(env, row, TELEGRAM_ELSEWHERE_NOTE);
    return;
  }
  // Ours once, now none: someone removed it (deleteWebhook, or getUpdates elsewhere); not set again until turned on again
  if (!now && state?.hook_id) {
    await setInboxNote(env, row, TELEGRAM_REMOVED_NOTE);
    return;
  }
  const me = await tg(token, "getMe", {});
  const username = me.json?.result?.username;
  const botId = Number(me.json?.result?.id) || null;
  if (me.status !== 200 || me.json?.ok !== true || !botId) return;
  // Ours, but another account's (this bot connected twice), or the bot read for another account
  const other = await env.DB.prepare(
    `SELECT 1 FROM social_inbox WHERE network = 'telegram' AND hook_id IS NOT NULL AND NOT (company_id = ? AND account_key = ?) AND (hook_id = ? OR json_extract(hook_meta, '$.botId') = ?) LIMIT 1`
  )
    .bind(row.company_id, row.account_key, theirs || "", botId)
    .first();
  if (other) {
    await setInboxNote(env, row, TELEGRAM_TWICE_NOTE);
    return;
  }
  const hookId = b64url(crypto.getRandomValues(new Uint8Array(24)));
  const secret = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const brand = await companyBrand(env.DB, row.company_id);
  const r = await tg(token, "setWebhook", { url: `https://${brand.siteDomain}${TELEGRAM_HOOK_PATH}${hookId}`, secret_token: secret, allowed_updates: ["message"] });
  if (r.status !== 200 || r.json?.ok !== true) {
    console.log("telegram webhook not set", r.status);
    await setInboxNote(env, row, "Telegram didn't let us read the bot's messages (its webhook): connect it again (connectSocial).");
    return;
  }
  await updateInboxState(env.DB, row.company_id, row.account_key, "telegram", {
    hook_id: hookId,
    hook_secret_hash: await sha256Hex("telegram-hook:" + secret),
    hook_meta: JSON.stringify({ v: HOOK_VERSION, bot: typeof username === "string" && BOT_NAME.test(username) ? username : null, botId }),
    note: null
  });
}

const nameOf = (u: any) => [u?.first_name, u?.last_name].filter((x) => typeof x === "string").join(" ") || (typeof u?.title === "string" ? u.title : null);
const msgUrl = (chat: any, id: number) =>
  typeof chat?.username === "string" && BOT_NAME.test(chat.username) ? `https://t.me/${chat.username}/${id}` : /^-100\d{5,15}$/.test(String(chat?.id)) ? `https://t.me/c/${String(chat.id).slice(4)}/${id}` : null;

/** One update as an inbox message for this account (its channel, its bot), or null: not for the inbox. */
export function telegramUpdate(row: Pick<AccountRow, "account_key" | "account_id">, bot: { id: number | null; name: string | null }, u: any): InboxMessage | null {
  const m = u?.message;
  if (!m || !Number.isSafeInteger(m.message_id) || !CHAT_ID.test(String(m?.chat?.id ?? ""))) return null;
  if (m.from?.is_bot && !m.sender_chat) return null;
  const chat = m.chat;
  const text = typeof m.text === "string" ? m.text : typeof m.caption === "string" ? m.caption : m.photo || m.video || m.document || m.voice ? "(a photo, video or file without text)" : null;
  if (text === null) return null;
  const at = Number.isSafeInteger(m.date) ? new Date(m.date * 1000).toISOString() : new Date().toISOString();
  const base = { network: "telegram", accountKey: row.account_key, externalId: `${chat.id}:${m.message_id}`, body: text, receivedAt: at };
  if (chat.type === "private") {
    if (!Number.isSafeInteger(m.from?.id)) return null;
    return {
      ...base,
      kind: "dm",
      threadRef: String(chat.id),
      authorId: String(m.from.id),
      authorName: nameOf(m.from),
      authorHandle: typeof m.from.username === "string" ? m.from.username : null,
      meta: { chat_id: String(chat.id), message_id: m.message_id }
    };
  }
  if (chat.type !== "group" && chat.type !== "supergroup") return null;
  const to = m.reply_to_message;
  // A comment: a reply to the channel's own post (its sender is the channel)
  const toChannel = to && String(to.sender_chat?.id ?? "") === row.account_id;
  const toBot = to && bot.id && to.from?.id === bot.id;
  const named = bot.name && new RegExp(`(^|[^A-Za-z0-9_])@${bot.name}\\b`, "i").test(text);
  if (!toChannel && !toBot && !named) return null;
  const sender = m.sender_chat && Number.isSafeInteger(m.sender_chat.id) ? m.sender_chat : m.from;
  if (!Number.isSafeInteger(sender?.id) || String(sender.id) === row.account_id) return null;
  const parent = to && Number.isSafeInteger(to.message_id) ? to.message_id : null;
  return {
    ...base,
    kind: toChannel || toBot ? "comment" : "mention",
    threadRef: `${chat.id}:${Number.isSafeInteger(m.message_thread_id) ? m.message_thread_id : parent ?? m.message_id}`,
    parentRef: parent ? `${chat.id}:${parent}` : null,
    authorId: String(sender.id),
    authorName: nameOf(sender),
    authorHandle: typeof sender.username === "string" ? sender.username : null,
    url: msgUrl(chat, m.message_id),
    meta: { chat_id: String(chat.id), message_id: m.message_id }
  };
}

async function send(env: Env, row: AccountRow, body: Record<string, unknown>, chat: any): Promise<{ url?: string }> {
  const token = await botToken(env, row);
  const r = await tg(token, "sendMessage", body);
  const code = Number(r.json?.error_code) || r.status;
  if (r.status === 200 && r.json?.ok === true && Number.isSafeInteger(r.json?.result?.message_id)) {
    const url = msgUrl(r.json.result.chat || chat, r.json.result.message_id);
    return url ? { url } : {};
  }
  console.log("telegram answer failed", code);
  if (code === 401) {
    await markReconnect(env.DB, row);
    throw new InboxError("The Telegram bot's token stopped working: the founder connects it again (connectSocial).");
  }
  if (code === 403) throw new InboxError("Telegram refused (403): they blocked the bot, or it can't write in that chat any more.");
  if (code === 429) throw new InboxError("Telegram is limiting the bot right now (429). Approve again in a minute.");
  if (code === 0) throw new InboxError("Telegram didn't answer: it may have gone out. Check the chat first, then approve again.");
  throw new InboxError(`Telegram didn't take the answer (${code || "no answer"}): approve again to retry.`);
}

export const telegramInbox: InboxProvider = {
  network: "telegram",
  pollEveryMs: 60 * 60_000,
  async poll(env, row) {
    await ensureWebhook(env, row);
    return [];
  },
  async reply(env, row, msg, text) {
    const meta = metaOf(msg);
    const chat = String(meta.chat_id || "");
    if (!CHAT_ID.test(chat)) throw new InboxError("Telegram: the chat this came from isn't known.");
    return send(env, row, { chat_id: chat, text, ...(Number.isSafeInteger(meta.message_id) ? { reply_parameters: { message_id: meta.message_id, allow_sending_without_reply: true } } : {}) }, { id: chat });
  },
  async dm(env, row, msg, text) {
    if (!/^\d{1,20}$/.test(msg.author_id)) throw new InboxError("A channel or group can't get a DM: answer in the chat (mode reply).");
    return send(env, row, { chat_id: msg.author_id, text }, null);
  },
  canDm(msg: SocialMessage) {
    return /^\d{1,20}$/.test(msg.author_id) ? null : "A channel or group can't get a DM: answer in the chat (mode reply).";
  }
};


/** POST /webhooks/telegram/<id>: a bot's update (its secret checked). */
export async function handleTelegramWebhook(request: Request, env: Env, waitUntil: (p: Promise<unknown>) => void): Promise<Response> {
  const drop = () => request.body?.cancel().catch(() => {});
  const ok = () => new Response("ok", { status: 200 });
  const id = new URL(request.url).pathname.slice(TELEGRAM_HOOK_PATH.length);
  const secret = request.headers.get("x-telegram-bot-api-secret-token") || "";
  if (request.method !== "POST" || !HOOK_ID.test(id) || !SECRET.test(secret)) {
    drop();
    return new Response("Not found", { status: 404 });
  }
  let hook: { company_id: string; account_key: string; enabled: number | null; hook_secret_hash: string | null; hook_meta: string | null } | null = null;
  try {
    hook = await env.DB.prepare(`SELECT company_id, account_key, enabled, hook_secret_hash, hook_meta FROM social_inbox WHERE hook_id = ?`).bind(id).first();
  } catch (e) {
    console.error("telegram webhook: social_inbox not usable", String((e as Error)?.message || e).slice(0, 120));
  }
  if (!hook?.hook_secret_hash || !timingSafeEqual(await sha256Hex("telegram-hook:" + secret), hook.hook_secret_hash)) {
    drop();
    return new Response("Not found", { status: 404 });
  }
  let update: any = null;
  try {
    const bytes = await readCapped(request, BODY_MAX);
    update = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return ok();
  }
  const h = hook;
  waitUntil(
    (async () => {
      const row = await accountByKey(env.DB, h.company_id, h.account_key);
      // Read only while its inbox is on (turned on for Telegram, never a colleague's)
      if (!row || row.network !== "telegram" || !inboxReads(row, h.enabled, await companyInboxOn(env.DB, h.company_id))) return;
      let meta: any = {};
      try {
        meta = JSON.parse(h.hook_meta || "{}");
      } catch {}
      const msg = telegramUpdate(row, { id: Number.isSafeInteger(meta.botId) ? meta.botId : null, name: typeof meta.bot === "string" && BOT_NAME.test(meta.bot) ? meta.bot : null }, update);
      if (msg) await ingestSocialMessages(env, h.company_id, [msg]);
    })().catch((e) => console.log("telegram webhook failed", String((e as Error)?.name || "error").slice(0, 60)))
  );
  return ok();
}
