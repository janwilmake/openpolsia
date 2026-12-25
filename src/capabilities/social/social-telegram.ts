// Telegram for first-party social posting (social-more.ts registers it): a
// channel the founder runs, posted to by their own bot. The founder makes a
// bot with @BotFather, adds it to the channel as an admin that may post,
// and pastes the bot's token and the channel (@name, or a private
// channel's -100… id) on our connect page (like Bluesky's form). The Bot
// API (core.telegram.org/bots/api):
//
// - Checked before the link is spent: getMe (the token is a bot's),
//   getChat (a channel or group), getChatMember (the bot is an admin that
//   may post). The token is sealed like every network's (social.ts
//   saveAccount); it is in the Bot API's URL path, so a request is logged by
//   its host only, and only to api.telegram.org (the token's shape checked).
// - Posting (only on the founder's approval): sendMessage (4,096
//   characters), or with the card's one image or video sendPhoto/sendVideo
//   (caption 1,024; photos up to 10 MB, videos up to 50 MB: the Bot API's
//   upload limits), streamed from R2 as multipart (never held whole). No parse mode: the text goes as
//   it is, links stay clickable. The post's link: t.me/<channel>/<id>.
// - Disconnect deletes the token here; the founder revokes it in @BotFather
//   (/revoke) or removes the bot from the channel.
import { open } from "../../platform/secrets";
import type { Env } from "../../platform/types";
import { usedIn } from "./personal";
import type { AccountRow, Profile, Tokens } from "./social";
import type { DocLookup } from "./social-meta";
import { H264, MP4, type VideoLimits } from "./video-types";
import { call, cleanName, markReconnect, mediaOf, multipartStream, openMedia, postMultipart, reconnectLine, type FileParts, type Posted } from "./social-http";

const API = "https://api.telegram.org/bot";
/** A bot's token as @BotFather gives it */
export const TELEGRAM_TOKEN = /^\d{5,15}:[A-Za-z0-9_-]{30,60}$/;
const CHANNEL = /^@[A-Za-z][A-Za-z0-9_]{3,31}$/;
const PRIVATE_ID = /^-100\d{5,15}$/;
const MB = 1024 * 1024;
const LABEL = "Telegram";

/** A channel as typed (@name, t.me/name, https://t.me/name, -100…): the Bot API's chat_id, or null. */
export function telegramChannel(v: unknown): string | null {
  const s = String(v ?? "").trim();
  if (PRIVATE_ID.test(s)) return s;
  const name = s.replace(/^(https?:\/\/)?(www\.)?(t\.me|telegram\.me)\//i, "@").replace(/^([A-Za-z])/, "@$1").replace(/\/+$/, "");
  return CHANNEL.test(name) ? name : null;
}

const bot = (token: string, method: string) => `${API}${token}/${method}`;
const json = (token: string, method: string, body: Record<string, unknown>) =>
  call(bot(token, method), { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(body) });

/** Check a bot token and channel with Telegram: the account to store. */
export async function telegramLogin(tokenIn: string, channelIn: string): Promise<{ profile: Profile; tokens: Tokens } | { error: string }> {
  const token = tokenIn.trim();
  if (!TELEGRAM_TOKEN.test(token)) return { error: "Paste the bot's token as @BotFather gives it (123456789:ABC…)." };
  const chat = telegramChannel(channelIn);
  if (!chat) return { error: "Type the channel as @name (its public link t.me/name), or a private channel's id (-100…)." };
  const me = await json(token, "getMe", {});
  if (me.status === 401 || me.status === 404) return { error: "Telegram doesn't know this bot token: copy it again from @BotFather." };
  const botId = me.json?.result?.id;
  if (me.status !== 200 || me.json?.ok !== true || me.json.result?.is_bot !== true || !Number.isSafeInteger(botId)) return { error: `Telegram didn't answer (${me.status || "no answer"}).` };
  const c = await json(token, "getChat", { chat_id: chat });
  const r = c.json?.result;
  if (c.status !== 200 || c.json?.ok !== true || !Number.isSafeInteger(r?.id)) return { error: `The bot can't see ${chat}: add the bot to the channel as an admin first.` };
  if (r.type !== "channel" && r.type !== "supergroup") return { error: `${chat} isn't a channel or group.` };
  const m = await json(token, "getChatMember", { chat_id: r.id, user_id: botId });
  const st = m.json?.result;
  const canPost = st?.status === "administrator" && (r.type !== "channel" || st.can_post_messages === true);
  if (m.status !== 200 || !canPost) return { error: `The bot isn't an admin of ${chat} that may post: in the channel, Administrators → Add admin → your bot, with "Post messages" on.` };
  const username = typeof r.username === "string" && /^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(r.username) ? r.username : undefined;
  return { profile: { id: String(r.id), handle: username, name: cleanName(r.title), ownerId: String(botId) }, tokens: { access: token } };
}

// ---------- Posting ----------

const PHOTO_TYPES = ["image/jpeg", "image/png", "image/webp"];
/** Why Telegram can't take this file from here (its type, its size), or null. */
export function telegramMediaProblem(f: Pick<FileParts, "name" | "type" | "size">): string | null {
  // A video: social-video.ts planVideo looked at it (telegramVideo)
  if (f.type.startsWith("video/")) return null;
  if (!PHOTO_TYPES.includes(f.type)) return `${f.name} (${f.type}): Telegram here takes a JPEG, PNG or WebP image, or a video.`;
  return f.size > 10 * MB ? `${f.name}: Telegram takes photos from a bot up to 10 MB.` : null;
}
/** What a bot may send: an MP4 up to 50 MB */
export const telegramVideo = (): VideoLimits => ({ types: [MP4], codecs: H264, maxBytes: 50_000_000, note: " from a bot" });

export function telegramTooLong(text: string, payload: Record<string, unknown>): string | null {
  const media = mediaOf(payload);
  if (media.length > 1) return "A Telegram post here takes one image or video: propose it again with one in payload.media.";
  const max = media.length ? 1024 : 4096;
  return text.length > max ? `Too long for Telegram: ${text.length} of ${max} characters${media.length ? " (a caption)" : ""}. Shorten the text (decideApproval text) and approve again.` : null;
}

/** Why Telegram refused (its error_code), in our words. */
function telegramRefused(status: number, json: any): string {
  const code = Number(json?.error_code) || status;
  if (code === 429) return "Telegram is limiting the bot right now (429). Approve again in a minute.";
  if (code === 413) return "Telegram refused the file: too large for a bot (photos 10 MB, videos 50 MB).";
  if (code === 400) return "Telegram refused the post (400): check the text and media, and approve again.";
  return status === 0 ? "Telegram didn't answer: it may have posted anyway. Check the channel before approving again." : `Telegram refused the post (${code}). Approve again to retry.`;
}

export async function publishTelegram(env: Env, row: AccountRow, text: string, payload: Record<string, unknown>, docs?: DocLookup): Promise<Posted> {
  const long = telegramTooLong(text, payload);
  if (long) return { error: long };
  const token = await open(env.BETTER_AUTH_SECRET, row.company_id, "social:telegram:token", row.token_enc);
  const chat = row.account_id;
  if (!token || !TELEGRAM_TOKEN.test(token) || !/^-?\d{1,20}$/.test(chat)) return { error: reconnectLine(LABEL) };
  const media = mediaOf(payload);
  let r;
  if (media.length) {
    const f = await openMedia(env, usedIn(row), media[0], docs);
    if ("error" in f) return { error: `payload.media: ${f.error}` };
    const bad = telegramMediaProblem(f);
    if (bad) return { error: bad };
    const photo = PHOTO_TYPES.includes(f.type);
    const mp = multipartStream([["chat_id", chat], ...(text ? ([["caption", text]] as [string, string][]) : [])], { field: photo ? "photo" : "video", filename: f.name, parts: f });
    r = await postMultipart(bot(token, photo ? "sendPhoto" : "sendVideo"), mp, 120_000);
  } else {
    r = await json(token, "sendMessage", { chat_id: chat, text });
  }
  const code = Number(r.json?.error_code) || r.status;
  // The token revoked, the bot removed from the channel or no admin any more
  if (code === 401 || code === 403 || (code === 400 && /chat not found/i.test(String(r.json?.description || "")))) {
    await markReconnect(env.DB, row);
    return { error: "The Telegram bot can't post in the channel any more (its token revoked, or it is no admin there): the founder fixes that, connects again (connectSocial), then approves again." };
  }
  const id = r.json?.result?.message_id;
  if (r.status !== 200 || r.json?.ok !== true || !Number.isSafeInteger(id)) {
    console.log("telegram post failed", r.status);
    return { error: telegramRefused(r.status === 200 ? 0 : r.status, r.json) };
  }
  return { url: telegramPostUrl(row, id), id: String(id), ref: String(id) };
}

/** Delete the bot's posts in the channel (deleteMessage; refs: message
 *  ids). Telegram lets a bot delete only what is under 48 hours old. */
export async function deleteTelegram(env: Env, row: AccountRow, refs: string[]): Promise<{ ok: true } | { error: string }> {
  const token = await open(env.BETTER_AUTH_SECRET, row.company_id, "social:telegram:token", row.token_enc);
  const chat = row.account_id;
  if (!token || !TELEGRAM_TOKEN.test(token) || !/^-?\d{1,20}$/.test(chat)) return { error: reconnectLine(LABEL) };
  for (const id of [...refs].reverse()) {
    if (!/^\d{1,15}$/.test(id)) return { error: "Telegram: this post's id isn't known." };
    const r = await json(token, "deleteMessage", { chat_id: chat, message_id: Number(id) });
    if (r.status === 200 && r.json?.ok === true) continue;
    if (/message to delete not found/i.test(String(r.json?.description || ""))) continue;
    return { error: `Telegram didn't delete it (${Number(r.json?.error_code) || r.status || "no answer"}): a bot deletes only posts under 48 hours old; else delete it in Telegram.` };
  }
  return { ok: true };
}

/** The bot stops sending its updates to us (the social inbox's webhook,
 *  inbox-telegram.ts): on disconnect, before the token goes. Only when the
 *  bot's webhook is still ours (hookId's): one set elsewhere stays. */
export async function telegramDropWebhook(env: Env, row: AccountRow, hookId: string | null | undefined): Promise<void> {
  if (!hookId || !/^[A-Za-z0-9_-]{32}$/.test(hookId)) return;
  const token = await open(env.BETTER_AUTH_SECRET, row.company_id, "social:telegram:token", row.token_enc);
  if (!token || !TELEGRAM_TOKEN.test(token)) return;
  const info = await json(token, "getWebhookInfo", {});
  const url = String(info.json?.result?.url || "");
  if (info.status === 200 && url.endsWith(`/webhooks/telegram/${hookId}`)) await json(token, "deleteWebhook", {});
}

/** A post's link: the public channel's, else the private one's (members only). */
function telegramPostUrl(row: Pick<AccountRow, "handle" | "account_id">, id: number): string {
  if (row.handle && /^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(row.handle)) return `https://t.me/${row.handle}/${id}`;
  return PRIVATE_ID.test(row.account_id) ? `https://t.me/c/${row.account_id.slice(4)}/${id}` : "https://t.me/";
}

export function telegramProfileOf(row: Pick<AccountRow, "handle">): { handle: string | null; profileUrl: string | null } {
  const handle = row.handle && /^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(row.handle) ? row.handle : null;
  return { handle, profileUrl: handle ? `https://t.me/${handle}` : null };
}
