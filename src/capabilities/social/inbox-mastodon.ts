// Mastodon in the social inbox (inbox.ts), on the account's own server
// (social-mastodon.ts: its token, our app there).
//
// - What came in: GET /api/v1/notifications?types[]=mention after the
//   cursor (the notification id: since_id). A mention is a reply (its
//   in_reply_to_id), a DM (visibility direct) or a mention. Needs
//   read:notifications (asked since December 2026: MASTODON_SCOPES);
//   an account connected before gets a note to connect again.
// - An answer: POST /api/v1/statuses in_reply_to_id the message, starting
//   with @their-acct (or Mastodon doesn't tell them), as private as the
//   message was (a DM stays direct). A DM: visibility direct.
// - The status's HTML is made plain text; outside text is stored bounded
//   (inbox.ts) and never logged.
import type { Env } from "../../platform/types";
import { sha256Hex } from "../../platform/encode";
import { InboxError, type InboxProvider } from "./inbox-providers";
import { metaOf, setInboxNote, type InboxMessage, type SocialMessage } from "./inbox";
import { bearer, call, hostAndToken, instanceInfo, markReconnect, mastodonTooLong } from "./social-mastodon";
import { hasScope, type AccountRow } from "./social";

export const MASTODON_INBOX_NOTE =
  "Mastodon comments and DMs aren't read: this connection was made before reading them was asked. connectSocial mastodon again (same server) to allow it.";
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const ACCT = /^[A-Za-z0-9_.-]{1,64}(@[a-z0-9.-]{3,253})?$/;
const VISIBILITY = ["public", "unlisted", "private", "direct"];
/** A status's own address as Mastodon makes them (anything else from a server isn't kept) */
const STATUS_URL = /^https:\/\/[a-z0-9.-]{3,253}\/(@[A-Za-z0-9_.-]{1,64}(@[a-z0-9.-]{3,253})?|users\/[A-Za-z0-9_.-]{1,64}\/statuses)\/[A-Za-z0-9_-]{1,64}$/;
const statusUrl = (v: unknown) => (typeof v === "string" && STATUS_URL.test(v) ? v : null);
/** The larger of two ids (numbers as text; a longer one is larger) */
const later = (a: string, b: string) => (a.length !== b.length ? (a.length > b.length ? a : b) : a > b ? a : b);

/** A status's HTML as plain text: paragraphs and line breaks kept, tags gone, entities read. */
export function mastodonText(html: unknown): string {
  return String(html ?? "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>\s*<p[^>]*>/gi, "\n\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|amp|lt|gt|quot|apos|#39|nbsp);/gi, (m, e: string) => {
      const l = e.toLowerCase();
      if (l === "amp") return "&";
      if (l === "lt") return "<";
      if (l === "gt") return ">";
      if (l === "quot") return '"';
      if (l === "apos" || l === "#39") return "'";
      if (l === "nbsp") return " ";
      const n = l.startsWith("#x") ? parseInt(l.slice(2), 16) : parseInt(l.slice(1), 10);
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    })
    .trim();
}

const mayRead = (row: AccountRow) => !row.scopes || hasScope(row, "read:notifications") || hasScope(row, "read");

async function server(env: Env, row: AccountRow): Promise<{ host: string; token: string }> {
  const a = await hostAndToken(env, row);
  if (!a) throw new InboxError("The Mastodon connection stopped working: the founder connects it again (connectSocial).");
  return a;
}

/** Post an answer: @their-acct first, in reply to the message, as private as asked. */
async function postStatus(env: Env, row: AccountRow, msg: SocialMessage, text: string, visibility: string): Promise<{ url?: string }> {
  const a = await server(env, row);
  const meta = metaOf(msg);
  const acct = typeof meta.acct === "string" && ACCT.test(meta.acct) ? meta.acct : null;
  const full = acct && !new RegExp(`(^|\\s)@${acct.replace(/[.]/g, "\\.")}(\\s|$)`, "i").test(text) ? `@${acct} ${text}` : text;
  const long = mastodonTooLong(full, (await instanceInfo(a.host)) || undefined);
  if (long) throw new InboxError(long.replace(/ Shorten the text.*$/, " Shorten it."));
  const key = await sha256Hex(`mastodon-inbox:${row.company_id}:${row.account_id}:${msg.external_id}:${visibility}:${full}`);
  const r = await call(`https://${a.host}/api/v1/statuses`, {
    method: "POST",
    headers: { ...bearer(a.token), "Content-Type": "application/json", "Idempotency-Key": key },
    body: JSON.stringify({ status: full, visibility, ...(ID.test(msg.external_id) ? { in_reply_to_id: msg.external_id } : {}) })
  });
  if (r.status === 401) {
    await markReconnect(env.DB, row);
    throw new InboxError("The Mastodon connection stopped working: the founder connects it again (connectSocial), then approves again.");
  }
  if (r.status !== 200 || !ID.test(String(r.json?.id || ""))) {
    console.log("mastodon answer failed", r.status);
    throw new InboxError(r.status === 422 ? "Mastodon refused the answer (422): check the text." : `Mastodon didn't take the answer (${r.status || "no answer"}): approve again to retry.`);
  }
  const url = statusUrl(r.json.url) || undefined;
  return { url };
}

export const mastodonInbox: InboxProvider = {
  network: "mastodon",
  async poll(env, row, since) {
    if (!mayRead(row)) {
      await setInboxNote(env, row, MASTODON_INBOX_NOTE);
      return [];
    }
    const a = await server(env, row);
    const q = new URLSearchParams({ limit: since ? "40" : "20" });
    q.append("types[]", "mention");
    // min_id: the 40 right after the cursor (a burst goes on at the next poll); first poll: the newest 20
    if (since && ID.test(since)) q.set("min_id", since);
    const r = await call(`https://${a.host}/api/v1/notifications?${q}`, { headers: bearer(a.token) });
    if (r.status === 401) {
      await markReconnect(env.DB, row);
      return [];
    }
    if (r.status === 403) {
      await setInboxNote(env, row, MASTODON_INBOX_NOTE);
      return [];
    }
    if (r.status !== 200 || !Array.isArray(r.json)) {
      console.log("mastodon notifications failed", r.status);
      return [];
    }
    await setInboxNote(env, row, null);
    const out: InboxMessage[] = [];
    // The place read up to: the newest notification read, also one left out
    let cursor = since && ID.test(since) ? since : "";
    for (const n of r.json) if (ID.test(String(n?.id || ""))) cursor = cursor ? later(cursor, String(n.id)) : String(n.id);
    // Newest first: read oldest first
    for (const n of [...r.json].reverse()) {
      const st = n?.status;
      const nid = String(n?.id || "");
      if (n?.type !== "mention" || !ID.test(nid) || !st || !ID.test(String(st.id || ""))) continue;
      const author = n.account || st.account || {};
      const authorId = String(author.id || "");
      if (!ID.test(authorId) || authorId === row.account_id) continue;
      const rawAcct = String(author.acct || "");
      const acct = ACCT.test(rawAcct) ? (rawAcct.includes("@") ? rawAcct : `${rawAcct}@${a.host}`) : null;
      const visibility = VISIBILITY.includes(st.visibility) ? st.visibility : "public";
      const parent = ID.test(String(st.in_reply_to_id || "")) ? String(st.in_reply_to_id) : null;
      out.push({
        network: "mastodon",
        accountKey: row.account_key,
        kind: visibility === "direct" ? "dm" : parent ? "comment" : "mention",
        externalId: String(st.id),
        threadRef: parent || String(st.id),
        parentRef: parent,
        postRef: parent && String(st.in_reply_to_account_id || "") === row.account_id ? parent : null,
        authorId,
        authorName: typeof author.display_name === "string" ? author.display_name : null,
        authorHandle: acct,
        body: mastodonText(st.content) + (st.spoiler_text ? `\n(content warning: ${mastodonText(st.spoiler_text)})` : ""),
        url: statusUrl(st.url),
        receivedAt: String(st.created_at || n.created_at || ""),
        meta: { acct, visibility }
      });
    }
    return { messages: out, cursor: cursor || null };
  },
  async reply(env, row, msg, text) {
    const v = metaOf(msg).visibility;
    // As private as the message (a DM stays direct)
    return postStatus(env, row, msg, text, msg.kind === "dm" ? "direct" : VISIBILITY.includes(v) ? v : "unlisted");
  },
  async dm(env, row, msg, text) {
    return postStatus(env, row, msg, text, "direct");
  }
};
