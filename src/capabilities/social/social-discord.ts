// Discord for first-party social posting (social-more.ts registers it): a
// channel's webhook. The founder makes one (the channel's settings →
// Integrations → Webhooks → New Webhook → Copy Webhook URL) and pastes it on
// our connect page (like Bluesky's form). Discord's webhooks
// (discord.com/developers/docs/resources/webhook):
//
// - The URL is checked for its shape only from what was pasted: https,
//   discord.com, discordapp.com (or ptb./canary.discord.com),
//   /api/webhooks/<id>/<token>, nothing else
//   (no port, no user, no query). Requests go to https://discord.com with
//   the id and token, never to the host pasted. Then Discord is asked for
//   the webhook (an incoming one: its channel and server), before the link
//   is spent. The token (and the channel's ids) are sealed.
// - Posting (only on the founder's approval): ?wait=true for the message's
//   id; 2,000 characters; no mentions ever ping (allowed_mentions empty);
//   with the card's one image or video as a file (10 MB, Discord's limit
//   without boosts). The post's link: discord.com/channels/<server>/<channel>/<id>.
// - Disconnect deletes the webhook here; the founder deletes it in Discord.
//   A webhook deleted in Discord: the next post asks to connect again.
import { open } from "../../platform/secrets";
import type { Env } from "../../platform/types";
import { usedIn } from "./personal";
import type { AccountRow, Profile, Tokens } from "./social";
import type { DocLookup } from "./social-meta";
import { MOV, MP4, WEBM, type VideoLimits } from "./video-types";
import { call, cleanName, markReconnect, mediaOf, multipartStream, openMedia, postMultipart, reconnectLine, refused, type FileParts, type Posted } from "./social-http";

const API = "https://discord.com/api/webhooks/";
/** The hosts a webhook URL is copied from (requests always go to discord.com) */
const HOSTS = ["discord.com", "discordapp.com", "ptb.discord.com", "canary.discord.com"];
const SNOWFLAKE = /^\d{17,20}$/;
const TOKEN = /^[A-Za-z0-9_-]{60,100}$/;
const MB = 1024 * 1024;
const LABEL = "Discord";

/** A pasted webhook URL: its id and token, or null when it isn't one. */
export function discordWebhook(v: unknown): { id: string; token: string } | null {
  let u: URL;
  try {
    u = new URL(String(v ?? "").trim());
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.port || u.username || u.password || u.search || u.hash || !HOSTS.includes(u.hostname.toLowerCase())) return null;
  const m = u.pathname.match(/^\/api(?:\/v\d{1,2})?\/webhooks\/(\d{17,20})\/([A-Za-z0-9_-]{60,100})\/?$/);
  return m ? { id: m[1], token: m[2] } : null;
}

/** What is sealed: the token and where the webhook posts */
interface Sealed {
  token: string;
  guild?: string;
  channel?: string;
}

/** Check a webhook with Discord: the account to store. */
export async function discordLogin(urlIn: string): Promise<{ profile: Profile; tokens: Tokens } | { error: string }> {
  const w = discordWebhook(urlIn);
  if (!w) return { error: "Paste the channel's webhook URL as Discord copies it: https://discord.com/api/webhooks/…" };
  const r = await call(`${API}${w.id}/${w.token}`, { headers: { Accept: "application/json" } });
  if (r.status === 401 || r.status === 404) return { error: "Discord doesn't know this webhook (deleted?): copy its URL again." };
  if (r.status !== 200 || r.json?.id !== w.id || r.json?.type !== 1) return { error: `Discord didn't answer for this webhook (${r.status || "no answer"}).` };
  const channel = SNOWFLAKE.test(String(r.json.channel_id || "")) ? String(r.json.channel_id) : undefined;
  const guild = SNOWFLAKE.test(String(r.json.guild_id || "")) ? String(r.json.guild_id) : undefined;
  const sealed: Sealed = { token: w.token, ...(guild ? { guild } : {}), ...(channel ? { channel } : {}) };
  return { profile: { id: w.id, name: cleanName(r.json.name) }, tokens: { access: JSON.stringify(sealed) } };
}

/** Why Discord can't take this file from here (its type, its size), or null. */
export function discordMediaProblem(f: Pick<FileParts, "name" | "type" | "size">): string | null {
  // A video: social-video.ts planVideo looked at it (discordVideo)
  if (f.type.startsWith("video/")) return null;
  if (!/^image\/(jpeg|png|gif|webp)$/.test(f.type)) return `${f.name} (${f.type}): Discord here takes an image or a video.`;
  return f.size > DISCORD_MAX_BYTES ? `${f.name}: Discord takes files up to 20 MB (without server boosts).` : null;
}
/** Discord's default for a server without boosts (20 MiB: its API reference) */
const DISCORD_MAX_BYTES = 20_000_000;
export const discordVideo = (): VideoLimits => ({ types: [MP4, MOV, WEBM], maxBytes: DISCORD_MAX_BYTES, note: " (without server boosts)" });

export function discordTooLong(text: string, payload: Record<string, unknown>): string | null {
  if (mediaOf(payload).length > 1) return "A Discord post here takes one image or video: propose it again with one in payload.media.";
  return text.length > 2000 ? `Too long for Discord: ${text.length} of 2000 characters. Shorten the text (decideApproval text) and approve again.` : null;
}

export async function publishDiscord(env: Env, row: AccountRow, text: string, payload: Record<string, unknown>, docs?: DocLookup): Promise<Posted> {
  const long = discordTooLong(text, payload);
  if (long) return { error: long };
  let s: Sealed | null = null;
  try {
    s = JSON.parse((await open(env.BETTER_AUTH_SECRET, row.company_id, "social:discord:token", row.token_enc)) || "null");
  } catch {}
  if (!s || !TOKEN.test(String(s.token || "")) || !SNOWFLAKE.test(row.account_id)) return { error: reconnectLine(LABEL) };
  const url = `${API}${row.account_id}/${s.token}?wait=true`;
  const message = { content: text, allowed_mentions: { parse: [] } };
  const media = mediaOf(payload);
  let r;
  if (media.length) {
    const f = await openMedia(env, usedIn(row), media[0], docs);
    if ("error" in f) return { error: `payload.media: ${f.error}` };
    const bad = discordMediaProblem(f);
    if (bad) return { error: bad };
    const filename = f.name.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 100) || "file";
    const mp = multipartStream([["payload_json", JSON.stringify({ ...message, attachments: [{ id: 0, filename }] })]], { field: "files[0]", filename, parts: f });
    r = await postMultipart(url, mp, 60_000);
  } else {
    r = await call(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(message) });
  }
  if (r.status === 401 || r.status === 404) {
    await markReconnect(env.DB, row);
    return { error: "The Discord webhook is gone (deleted in Discord?): the founder makes a new one, connects again (connectSocial), then approves again." };
  }
  const id = String(r.json?.id || "");
  if (r.status !== 200 || !SNOWFLAKE.test(id)) {
    console.log("discord post failed", r.status);
    if (r.status === 413) return { error: "Discord refused the file: too large (20 MB)." };
    return { error: refused(LABEL, r.status === 200 ? 0 : r.status) };
  }
  const channel = SNOWFLAKE.test(String(r.json?.channel_id || "")) ? String(r.json.channel_id) : s.channel;
  return { url: s.guild && channel ? `https://discord.com/channels/${s.guild}/${channel}/${id}` : "https://discord.com/app", id, ref: id };
}

/** Delete the webhook's messages (refs: message ids): DELETE
 *  /webhooks/<id>/<token>/messages/<message id>. Gone already counts. */
export async function deleteDiscord(env: Env, row: AccountRow, refs: string[]): Promise<{ ok: true } | { error: string }> {
  let s: Sealed | null = null;
  try {
    s = JSON.parse((await open(env.BETTER_AUTH_SECRET, row.company_id, "social:discord:token", row.token_enc)) || "null");
  } catch {}
  if (!s || !TOKEN.test(String(s.token || "")) || !SNOWFLAKE.test(row.account_id)) return { error: reconnectLine(LABEL) };
  for (const id of [...refs].reverse()) {
    if (!SNOWFLAKE.test(id)) return { error: "Discord: this post's id isn't known." };
    const r = await call(`${API}${row.account_id}/${s.token}/messages/${id}`, { method: "DELETE" });
    if (r.status !== 204 && r.status !== 200 && r.status !== 404) return { error: `Discord didn't delete it (${r.status || "no answer"}).` };
  }
  return { ok: true };
}
