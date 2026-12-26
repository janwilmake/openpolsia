// The X post a post card answers (payload.replyTo) or quotes
// (payload.quote): an X post, by its link or id, or another post card of the
// company, also one that isn't posted yet.
//
// - What the caller gives is on the card as it is; what code found out about
//   it (whose it is, its text, its X id, which account may answer it) in
//   payload._parents, never taken from a caller. x-parent.ts asks X.
// - A card that waits for another card is a scheduled one (cards.ts): the
//   company's alarm posts it once parentsState says its parent is out.
//   Nothing is ever posted without its parent (cards.ts postClaimed).
// - The parent's words and media as the founder saw them are frozen with the
//   approval (seen, media): changed since, it waits for a new yes.
// - No loops: a card names only one that exists, and can't change it later.
import { createHash } from "node:crypto";
import { channelNetwork, postPaths, postSchedule, wrapUntrusted } from "../../platform/cards";

export const PARENT_KEYS = ["replyTo", "quote"] as const;
export type ParentKey = (typeof PARENT_KEYS)[number];

export interface PostParent {
  /** The X post's id and link, once it is known */
  id?: string;
  url?: string;
  /** The post card it is, and which of its X channels */
  card?: string;
  channel?: string;
  /** Whose post: "@handle" ("" unknown) */
  by: string;
  /** The start of its text (another account's: outside text) */
  text: string;
  /** Someone else's words (not a card of this company, not the account's own) */
  outside?: boolean;
  /** The account (X's id) this was looked up for */
  account?: string;
  /** A card's: its content as shown (contentKey), and its media's fingerprints */
  seen?: string;
  media?: Record<string, string>;
  /** A card's, as it is now: its files, and where it stands (display only) */
  files?: string[];
  state?: string;
  gone?: true;
}
export type PostParents = Partial<Record<ParentKey, PostParent>>;
type Payload = Record<string, any>;

const ID = /^\d{1,25}$/;
const HANDLE = /^[A-Za-z0-9_]{1,15}$/;
const X_HOSTS = new Set(["x.com", "twitter.com", "www.x.com", "www.twitter.com", "mobile.x.com", "mobile.twitter.com"]);

/** An X post's id (and its author's handle, when the link names one) from
 *  an id or a link (x.com/<handle>/status/<id>, twitter.com, /i/web/status/<id>). */
export function xPostRef(input: string): { id: string; handle: string | null } | null {
  const s = String(input || "").trim();
  if (ID.test(s)) return { id: s, handle: null };
  let u: URL;
  try {
    u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    return null;
  }
  if (!X_HOSTS.has(u.hostname.toLowerCase())) return null;
  const m = u.pathname.match(/^\/([A-Za-z0-9_]{1,15}|i(?:\/web)?)\/status(?:es)?\/(\d{1,25})(?:\/|$)/);
  if (!m) return null;
  return { id: m[2], handle: HANDLE.test(m[1]) && m[1] !== "i" ? m[1] : null };
}
export const xPostUrl = (id: string, handle?: string | null) => `https://x.com/${handle && HANDLE.test(handle) ? handle : "i"}/status/${id}`;

/** Does the post answer or quote one? */
export const hasParent = (p: Payload | null | undefined) => PARENT_KEYS.some((k) => !!p?.[k]);
export const parentsOf = (p: Payload | null | undefined): PostParents => (p?._parents && typeof p._parents === "object" ? (p._parents as PostParents) : {});
/** What it is to the other post, in a sentence */
export const PARENT_VERB: Record<ParentKey, string> = { replyTo: "replies to", quote: "quotes" };

/** A caller's replyTo or quote: an X post's link as we write it, or a post
 *  card's id. known: is there such a card? */
export function parentRef(key: ParentKey, v: unknown, known: (id: string) => boolean): { ref: string } | { error: string } {
  const s = typeof v === "string" || typeof v === "number" ? String(v).trim() : "";
  const x = s.length <= 500 ? xPostRef(s) : null;
  if (x) return { ref: xPostUrl(x.id, x.handle) };
  if (s && s.length <= 64 && known(s)) return { ref: s };
  return { error: `post payload.${key}: the link or id of a post on X, or the id of a post card of this company (listApprovals, socialMedia posts).` };
}

export const excerpt = (t: unknown, max = 140) => {
  const s = String(t || "").replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
};

const parse = (s: unknown): Payload => {
  try {
    const v = JSON.parse(String(s || "{}"));
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
};
export interface ParentCard {
  id: string;
  status: string;
  proposed_by: string | null;
  payload: Payload;
}
export function parentCard(sql: any, id: string): ParentCard | null {
  const r = [...sql.exec("SELECT id, status, payload, proposed_by FROM card WHERE id = ? AND kind = 'post'", String(id))][0] as any;
  return r ? { id: String(r.id), status: String(r.status), proposed_by: r.proposed_by || null, payload: parse(r.payload) } : null;
}
/** Which X channel of a parent card counts: the one the answer goes out
 *  from too, else its first; null: it doesn't go to X */
export function parentChannel(p: Payload, own?: string): string | null {
  const list = [...new Set([...(Array.isArray(p.channels) ? p.channels : []), ...Object.keys(p._posted || {})].map(String))].filter((c) => channelNetwork(c) === "x");
  return own && list.includes(own) ? own : (list[0] ?? null);
}

/** What a card says (not when, where or how it stands), as one key */
export function contentKey(p: Payload): string {
  const what = ["text", "link", "media", "video", "alt", "thread", "firstComment", ...PARENT_KEYS].map((k) => p[k] ?? null);
  return createHash("sha256").update(JSON.stringify(what)).digest("hex").slice(0, 32);
}

export type ParentState = { at: "posted"; id: string; url: string } | { at: "waits"; why: string } | { at: "gone"; why: string };

/** Where one parent stands now (cardOf: how its card is read) */
export function parentState(cardOf: (id: string) => ParentCard | null, parent: PostParent): ParentState {
  const out = (id: string, url?: string): ParentState => ({ at: "posted", id, url: url || xPostUrl(id) });
  const gone = (why: string): ParentState => ({ at: "gone", why });
  if (!parent.card) return parent.id ? out(parent.id, parent.url) : gone("isn't known anymore");
  const c = cardOf(parent.card);
  if (!c) return parent.id ? out(parent.id, parent.url) : gone("isn't there anymore");
  const p = c.payload;
  const ch = parent.channel || parentChannel(p) || "x";
  if (p._deleted?.[ch]) return gone("was deleted from X");
  // Posted before this was approved: its words on X can't change anymore
  if (parent.id) return out(parent.id, parent.url);
  if (parent.seen && parent.seen !== contentKey(p)) return gone("was changed after this one was approved");
  // Its files as approved (its own approval froze them) against those seen here
  const files = c.status === "pending" && !p._posted?.[ch] ? null : (p._mediaHash as Record<string, string> | undefined);
  if (parent.media && files && Object.entries(parent.media).some(([k, v]) => files[k] !== undefined && files[k] !== v)) return gone("has another image or video than when this one was approved");
  const url = p._posted?.[ch] ? String(p._posted[ch]) : "";
  if (url) {
    const id = p._refs?.[ch]?.[0] || xPostRef(url)?.id;
    if (!id || !ID.test(String(id))) return gone("has no post on X we can find");
    const handle = xPostRef(url)?.handle;
    if (parent.by && handle && parent.by.toLowerCase() !== `@${handle}`.toLowerCase()) return gone(`went out from @${handle}, not from ${parent.by}`);
    return out(String(id), url);
  }
  if (c.status === "rejected") return gone("was rejected or cancelled");
  if (c.status === "done" || c.status === "approved") return gone("wasn't posted on X from here (marked as posted)");
  if (!(Array.isArray(p.channels) ? p.channels.map(String) : []).includes(ch)) return gone("no longer goes out on X from that account");
  if (c.status === "scheduled") return { at: "waits", why: `planned: ${postSchedule(p)?.label || "soon"}` };
  if (c.status === "sending") return { at: "waits", why: "being posted now" };
  return { at: "waits", why: p._errors?.[ch] ? "it didn't go out yet: it waits for approval again" : "not approved yet" };
}

/** All of a card's parents: gone when one is, waiting while one isn't out */
export type ParentsState = { at: "posted"; parents: PostParents } | { at: "waits"; why: string } | { at: "gone"; why: string };
export function parentsState(sql: any, payload: Payload): ParentsState {
  const parents: PostParents = {};
  let waits = "";
  for (const key of PARENT_KEYS) {
    if (!payload?.[key]) continue;
    const parent = parentsOf(payload)[key];
    const s: ParentState = parent ? parentState((id) => parentCard(sql, id), parent) : { at: "gone", why: "isn't known anymore" };
    if (s.at === "gone") return { at: "gone", why: `The post it ${PARENT_VERB[key]} ${s.why}.` };
    if (s.at === "waits") waits ||= `It waits for the post it ${PARENT_VERB[key]} (${s.why}).`;
    else parents[key] = { ...parent!, id: s.id, url: s.url };
  }
  return waits ? { at: "waits", why: waits } : { at: "posted", parents };
}

/** The card's own time against its parents': never planned before one of them */
export function parentTimeProblem(sql: any, payload: Payload): string | null {
  const own = typeof payload.scheduledAt === "string" && !payload._after ? Date.parse(payload.scheduledAt) : NaN;
  if (!Number.isFinite(own)) return null;
  for (const key of PARENT_KEYS) {
    const c = payload[key] && !xPostRef(String(payload[key])) ? parentCard(sql, String(payload[key])) : null;
    if (!c || c.payload._posted?.[parentsOf(payload)[key]?.channel || parentChannel(c.payload) || ""]) continue;
    const when = postSchedule(c.payload);
    if (when && Date.parse(when.at) > own) return `It would go out before the post it ${PARENT_VERB[key]} (planned: ${when.label}). Give it the same time or a later one, or no time: then it goes out right after.`;
  }
  return null;
}

/** The payload with its parent cards as they are now (text, files, where
 *  they stand, seen): for what the founder reads, and for the approval that
 *  freezes it. Nothing asked elsewhere. */
export function withParents<T extends Payload>(sql: any, payload: T): T {
  if (!hasParent(payload)) return payload;
  const known = parentsOf(payload);
  const parents: PostParents = {};
  for (const key of PARENT_KEYS) {
    if (!payload[key]) continue;
    const ref = String(payload[key]);
    const x = xPostRef(ref);
    const c = x ? null : parentCard(sql, ref);
    if (!c) {
      if (known[key]) parents[key] = known[key];
      else if (x) parents[key] = { id: x.id, url: xPostUrl(x.id, x.handle), by: x.handle ? `@${x.handle}` : "", text: "", outside: true };
      continue;
    }
    const own = (Array.isArray(payload.channels) ? payload.channels : []).map(String).find((ch: string) => channelNetwork(ch) === "x");
    const { seen: _s, media: _m, gone: _g, ...was } = known[key] ?? { by: "", text: "" };
    const parent: PostParent = { ...was, card: c.id, channel: was.channel || parentChannel(c.payload, own) || "x", text: excerpt(c.payload.text) };
    const s = parentState(() => c, parent);
    parents[key] = { ...parent, ...(s.at === "posted" ? { id: s.id, url: s.url, state: "posted" } : s.at === "gone" ? { state: `it ${s.why}`, gone: true as const } : { state: s.why }), seen: contentKey(c.payload), files: postPaths(c.payload).map((f) => f.split("/").pop() || f) };
  }
  return { ...payload, _parents: parents };
}

/** For the founder's eyes, a row per parent: which post, whose, posted or
 *  planned for when, and the start of its text. text: apart, for who wraps it */
export function parentRows(payload: Payload): { key: ParentKey; label: string; where: string; text: string; outside: boolean }[] {
  return PARENT_KEYS.filter((k) => !!payload?.[k]).map((key) => {
    const p = parentsOf(payload)[key];
    const where = [p?.by, p?.url || (p?.card ? "" : String(payload[key])), p?.card ? (p.state && p.state !== "posted" ? p.state : "") : "", p?.files?.length ? `with ${p.files.join(", ")}` : ""].filter(Boolean).join(" · ");
    return { key, label: key === "replyTo" ? "Replies to" : "Quotes", where: where || "a post card of this company", text: p?.text || "", outside: !!p?.outside };
  });
}

/** As shown (withParents): when it goes out, for one without a time of its
 *  own whose other post isn't out yet; and why it can't, when that one went */
export function parentTurn(payload: Payload): { after: string | null; gone: string | null } {
  const list = PARENT_KEYS.filter((k) => payload?.[k]).map((k) => ({ k, p: parentsOf(payload)[k] }));
  const gone = list.find((x) => x.p?.gone);
  const waits = list.find((x) => x.p?.card && !x.p.id);
  return { after: waits ? `right after the post it ${PARENT_VERB[waits.k]} is out` : null, gone: gone ? `The post it ${PARENT_VERB[gone.k]} ${String(gone.p!.state).replace(/^it /, "")}.` : null };
}
/** A parent's text for a model: someone else's words between the markers */
export const parentText = (r: { text: string; outside: boolean }): string => (r.outside && r.text ? wrapUntrusted("the text of someone else's post on X", r.text) : r.text);
/** A card as a tool gives it to a model: what code keeps of the other post
 *  as rows, in place of payload._parents */
export function cardForModel<T extends { payload: any }>(c: T): T {
  if (!c.payload?._parents) return c;
  const { _parents: _p, ...payload } = c.payload;
  return { ...c, payload, otherPosts: parentRows(c.payload).map((r) => ({ is: r.label, post: r.where, text: parentText(r) })) };
}

/** What the card is held back by, read on it as shown (withParents) */
export const parentHold = (sql: any, payload: Payload): string | null => {
  if (!hasParent(payload)) return null;
  const s = parentsState(sql, payload);
  return s.at === "gone" ? s.why : parentTimeProblem(sql, payload);
};

/** The end of a post that quotes one: its link. Not known yet (that post
 *  isn't out): one of the same length to X, for the checks; publishing
 *  never gets that far (cards.ts postClaimed). */
export const quoteLine = (payload: Record<string, unknown>): string => (payload.quote ? `\n\n${parentsOf(payload).quote?.url || xPostUrl("0")}` : "");
/** The X post this one answers, once it is known */
export const replyToId = (payload: Record<string, unknown>): string | undefined => (payload.replyTo ? parentsOf(payload).replyTo?.id : undefined);
