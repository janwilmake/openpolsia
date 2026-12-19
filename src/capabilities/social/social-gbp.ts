// Google Business Profile (network "gbp"; social-more.ts registers it): a
// local business's listing on Google Search and Maps. Its reviews come into
// the social inbox (inbox-gbp.ts), the founder's approved replies go back,
// and a post card can be an update on the profile (a local post).
//
// - Sign-in: Google's OAuth 2.0 for web server apps with a client of its
//   own (GBP_CLIENT_ID and GBP_CLIENT_SECRET: a separate OAuth client in
//   the Cloud project Google gave Business Profile API access;
//   docs/gbp-api-access.md). Offline access (a refresh token), PKCE S256,
//   the one scope business.manage. A sign-in that unticks it stores nothing.
// - Never revoked at Google: a revoke ends the Google user's whole grant to
//   our client, and that user may manage other locations connected here
//   (another account, another company, or the one replacing it). A
//   disconnect deletes the tokens here and says where the founder removes
//   the access (myaccount.google.com).
// - The location: the accounts the Google user manages
//   (mybusinessaccountmanagement v1), each one's locations
//   (mybusinessbusinessinformation v1). One location is taken at once;
//   with several the founder picks in their own chat (social-connect.ts
//   pickSocialAccount: a single-use choice bound to the founder, the
//   company and the link, the tokens sealed meanwhile; a colleague's
//   invite, with no AI of ours, picks on our page as Pinterest's boards). account_id is the location's id, owner_id its Business
//   Profile account's (both numeric), pds its Maps link (Google's own).
// - Nothing is created or verified here: a new listing is made and
//   verified by the founder at business.google.com or in Google's own app
//   (video verification can't be done by API). An unverified location is
//   listed with "(not verified yet)"; Google refuses its posts and replies.
// - Reviews (v4 accounts.locations.reviews, the inbox core's poll:
//   inbox-gbp.ts, at most every GBP_POLL_MINUTES): newest first, only those
//   changed since the cursor, page after page while all are new (up to
//   GBP_MAX_PAGES); the poll gives the cursor to keep, which stays where it
//   was when it couldn't read them all. An edited review comes again with the same external id
//   (the inbox updates it in place). A reply (updateReply, after the founder approved it)
//   replaces the location's one reply to that review; deleteReply takes it
//   back.
// - Google's quota is per Cloud project, shared by every company here:
//   polls take places of the platform cap gbp_poll, replies, updates and
//   deletes of gbp_write (so polls never use up what approved work needs),
//   and every request one of the company's GBP_REQUESTS_PER_COMPANY a day.
// - Updates (v4 localPosts): a post card's text (1,500 characters), an
//   optional photo (JPEG or PNG, 10 KB to 5 MB; Google fetches it from a
//   signed link of ours, social-meta.ts mediaLink) and the card's link as a
//   "Learn more" button. The post's ref is its full name
//   (accounts/<a>/locations/<l>/localPosts/<p>): deleting it needs that
//   location still connected.
// - Not here: Google's Pub/Sub review notifications (a topic, a push
//   endpoint and its auth for little gain over the hourly poll), and the
//   Performance API's numbers (a call per location and metric).
// - What Google answers is outside text: only ids matching their patterns,
//   names and texts cleaned (control, bidi and zero-width characters out;
//   wrapped for the agent by the inbox and social.ts), Google's own Maps and
//   Search links; a failure says our own words and the HTTP status.
import { b64url, sha256 } from "../../platform/encode";
import { reserveDailyLimit } from "../../platform/caps";
import type { Env } from "../../platform/types";
import { usedIn } from "./personal";
import type { AccountRow, Profile, Tokens } from "./social";
import { mediaLink, resolveMedia, type DocLookup } from "./social-meta";
import { call, cleanName, form, linkInText, markReconnect, mediaOf, reconnectLine, refused, tokensOf, type Answer, type Posted } from "./social-http";
import type { InboxMessage } from "./inbox";

export const GBP_API = {
  authorize: "https://accounts.google.com/o/oauth2/v2/auth",
  token: "https://oauth2.googleapis.com/token",
  accounts: "https://mybusinessaccountmanagement.googleapis.com/v1/accounts",
  info: "https://mybusinessbusinessinformation.googleapis.com/v1",
  v4: "https://mybusiness.googleapis.com/v4"
};
export const GBP_SCOPE = "https://www.googleapis.com/auth/business.manage";
export const GBP_LABEL = "Google Business Profile";
export const GBP_NOT_AVAILABLE = "Not available yet: Google Business Profile API access pending.";
/** Accounts and locations read at a sign-in */
const MAX_ACCOUNTS = 10;
export const GBP_MAX_LOCATIONS = 100;
/** A local post's text, and its photo */
export const GBP_POST_MAX = 1500;
const KB = 1024;
const MB = 1024 * KB;
export const GBP_PHOTO_MIN = 10 * KB;
export const GBP_PHOTO_MAX = 5 * MB;
/** A reply's longest text (Google: 4,096 bytes) */
export const GBP_REPLY_MAX_BYTES = 4096;
/** Reviews: a location polled at most this often */
export const GBP_POLL_MINUTES = 60;
/** Pages of reviews (50 each) one poll reads at most */
export const GBP_MAX_PAGES = 20;
/** Requests to Google per company and UTC day (polls, replies, updates, deletes) */
export const GBP_REQUESTS_PER_COMPANY = 600;
/** Requests to Google for all companies a day (reserveDailyLimit keys, kept
 *  here and not in caps.ts DAILY_CAPS: the Worker's first part has no room).
 *  Google's quota is per Cloud project (per minute, and 0 until Google
 *  grants access), shared by every company: kept far under it, 10,000 a day
 *  in all. Review polls (gbp_poll) take at most 75%, so replies, updates and
 *  deletes the founders approved (gbp_write) always have room. Raise both
 *  with Google's quota */
export const GBP_DAILY = { gbp_poll: 7500, gbp_write: 2500 } as const;

const ID = /^\d{1,30}$/;
const REVIEW_ID = /^[A-Za-z0-9_-]{1,300}$/;
const POST_ID = /^[A-Za-z0-9_-]{1,100}$/;
const MAPS = /^https:\/\/maps\.google\.com\/maps\?cid=\d{1,25}$/;
const STARS: Record<string, number> = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 };

const keys = (env: Partial<Env> | undefined) => (env?.GBP_CLIENT_ID && env?.GBP_CLIENT_SECRET ? { id: env.GBP_CLIENT_ID, secret: env.GBP_CLIENT_SECRET } : null);
/** On once Google gave our Cloud project Business Profile API access and its client is set */
export const gbpAvailable = (env: Partial<Env> | undefined) => !!keys(env);

// ---------- Sign-in ----------

export async function gbpAuthorizeUrl(env: Env, redirectUri: string, state: string, verifier: string): Promise<string> {
  const q = new URLSearchParams({
    client_id: keys(env)!.id,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: GBP_SCOPE,
    state,
    access_type: "offline",
    prompt: "consent select_account",
    code_challenge: b64url(await sha256(verifier)),
    code_challenge_method: "S256"
  });
  return `${GBP_API.authorize}?${q}`;
}

export interface GbpLocation {
  /** The location's id (locations/<id>) */
  id: string;
  /** As the picker shows it: its title, town, and whether it is verified */
  name: string;
  /** Its Business Profile account's id (accounts/<id>) */
  account: string;
  /** Its Maps link, Google's own (maps.google.com/maps?cid=...) */
  maps?: string;
}
export type GbpSignIn = { locations: GbpLocation[]; tokens: Tokens } | { error: string };

const bearer = (token: string) => ({ headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } });

/** The code for tokens (the permission checked), then the locations the
 *  Google user manages, over their Business Profile accounts. */
export async function gbpSignIn(env: Env, code: string, redirectUri: string, verifier: string | null): Promise<GbpSignIn> {
  const k = keys(env)!;
  const r = await call(GBP_API.token, {
    method: "POST",
    ...form({ code, client_id: k.id, client_secret: k.secret, redirect_uri: redirectUri, grant_type: "authorization_code", code_verifier: verifier || "" })
  });
  const tokens = r.status === 200 ? tokensOf(r.json) : null;
  if (!tokens) {
    console.log("gbp token exchange failed", r.status);
    return { error: `Google didn't give a token (${r.status || "no answer"}).` };
  }
  if (!String(tokens.scopes || "").split(/\s+/).includes(GBP_SCOPE)) return { error: "Google's permission to manage the Business Profile was turned off on its screen: leave it on." };
  const a = await call(`${GBP_API.accounts}?pageSize=20`, bearer(tokens.access));
  if (a.status === 403) return { error: "Google refused to list the Business Profiles (403): our Business Profile API access may not be active yet. Try again later." };
  if (a.status !== 200) return { error: `Google didn't list the Business Profiles (${a.status || "no answer"}).` };
  const accounts: string[] = [];
  for (const x of Array.isArray(a.json?.accounts) ? a.json.accounts : []) {
    const id = String(x?.name || "").match(/^accounts\/(\d{1,30})$/)?.[1];
    if (id && !accounts.includes(id)) accounts.push(id);
  }
  const locations: GbpLocation[] = [];
  const readMask = "name,title,storefrontAddress,metadata";
  for (const account of accounts.slice(0, MAX_ACCOUNTS)) {
    if (locations.length >= GBP_MAX_LOCATIONS) break;
    const l = await call(`${GBP_API.info}/accounts/${account}/locations?pageSize=100&readMask=${encodeURIComponent(readMask)}`, bearer(tokens.access));
    if (l.status !== 200) {
      console.log("gbp locations failed", l.status);
      continue;
    }
    for (const x of Array.isArray(l.json?.locations) ? l.json.locations : []) {
      const id = String(x?.name || "").match(/^locations\/(\d{1,30})$/)?.[1];
      if (!id || locations.some((o) => o.id === id)) continue;
      const title = cleanName(cleanText(x?.title, 100)) || `Location ${id}`;
      const town = cleanName(cleanText(x?.storefrontAddress?.locality, 100));
      const verified = x?.metadata?.hasVoiceOfMerchant !== false;
      const maps = typeof x?.metadata?.mapsUri === "string" && MAPS.test(x.metadata.mapsUri) ? x.metadata.mapsUri : undefined;
      const name = `${title}${town ? `, ${town}` : ""}${verified ? "" : " (not verified yet)"}`.slice(0, 140);
      locations.push({ id, name, account, ...(maps ? { maps } : {}) });
      if (locations.length >= GBP_MAX_LOCATIONS) break;
    }
  }
  if (!locations.length) {
    return {
      error:
        "This Google account manages no Business Profile location. The founder makes or claims one at business.google.com and verifies it there (Google's own app does the video verification), then connects again."
    };
  }
  return { locations, tokens };
}

/** A picked location as the account to store */
export const gbpProfile = (l: GbpLocation): Profile => ({ id: l.id, name: l.name, ownerId: l.account });

export async function gbpRefresh(env: Env, refresh: string): Promise<Tokens | { error: string; reconnect: boolean }> {
  const k = keys(env)!;
  const r = await call(GBP_API.token, { method: "POST", ...form({ client_id: k.id, client_secret: k.secret, grant_type: "refresh_token", refresh_token: refresh }) });
  const t = r.status === 200 ? tokensOf(r.json) : null;
  if (t) return { ...t, refresh: t.refresh || refresh };
  console.log("gbp token refresh failed", r.status);
  return { error: `Google didn't renew the connection (${r.status || "no answer"}).`, reconnect: r.status === 400 || r.status === 401 || r.json?.error === "invalid_grant" };
}

/** What listSocialAccounts shows of the location: its Maps link */
export function gbpProfileOf(row: Pick<AccountRow, "pds">): { handle: string | null; profileUrl: string | null } {
  return { handle: null, profileUrl: row.pds && MAPS.test(row.pds) ? row.pds : null };
}

// ---------- Requests with the account's token ----------

type TokenFn = (force?: boolean) => Promise<string | { error: string }>;
const placeOf = (row: AccountRow) => (ID.test(row.account_id) && ID.test(String(row.owner_id || "")) ? `${GBP_API.v4}/accounts/${row.owner_id}/locations/${row.account_id}` : null);

/** A place for one request to Google: the platform's (gbp_poll or
 *  gbp_write) and the company's; why not, or null. */
export async function gbpBudget(env: Env, companyId: string, kind: keyof typeof GBP_DAILY): Promise<string | null> {
  if (!(await reserveDailyLimit(env.DB, kind, GBP_DAILY[kind]))) return "Google Business Profile is paused for today on our side (Google's daily quota for our app). Try again tomorrow.";
  if (!(await reserveDailyLimit(env.DB, `gbp_requests:${companyId}`, GBP_REQUESTS_PER_COMPANY))) return `The company made ${GBP_REQUESTS_PER_COMPANY} requests to Google Business Profile today, the most a day (UTC). Try again tomorrow.`;
  return null;
}

/** A request with the token; a 401 renews it once, then marks the account
 *  to connect again. */
async function send(env: Env, row: AccountRow, token: TokenFn, req: (t: string) => Promise<Answer>): Promise<Answer | { error: string }> {
  let t = await token();
  if (typeof t !== "string") return t;
  let r = await req(t);
  if (r.status === 401) {
    t = await token(true);
    if (typeof t !== "string") return t;
    r = await req(t);
    if (r.status === 401) {
      await markReconnect(env.DB, row);
      return { error: reconnectLine(GBP_LABEL) };
    }
  }
  return r;
}
const json = (t: string, method: string, body?: unknown) => ({
  method,
  headers: { Authorization: `Bearer ${t}`, Accept: "application/json", ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
  ...(body !== undefined ? { body: JSON.stringify(body) } : {})
});
/** Our words for Google's refusal of a write */
function gbpRefused(status: number, what: string): string {
  if (status === 403) return `Google refused the ${what} (403): the location may not be verified yet (the founder verifies it in Google's own app or at business.google.com), or the connection lost its access.`;
  if (status === 404) return `Google doesn't know this location any more: the founder connects it again (connectSocial gbp).`;
  return refused(GBP_LABEL, status);
}

// ---------- Updates (local posts) ----------

/** Why the card can't be an update on the profile as it is, or null. */
export function gbpTooLong(text: string, payload: Record<string, unknown>): string | null {
  if (!text.trim()) return "A Google Business Profile update needs text.";
  if ([...text].length > GBP_POST_MAX) return `Too long for a Google Business Profile update: ${[...text].length} of ${GBP_POST_MAX} characters. Shorten the text (decideApproval text) and approve again.`;
  if (mediaOf(payload).length > 1) return "A Google Business Profile update here takes one photo: propose it again with one in payload.media.";
  if (payload.video) return "A Google Business Profile update here takes a photo, not a video.";
  return null;
}

/** The card's photo as Google takes it (a JPEG or PNG, 10 KB to 5 MB), or why not; null: none. */
export async function gbpPhoto(env: Env, companyId: string, payload: Record<string, unknown>, docs?: DocLookup): Promise<{ path: string; kind: "doc" | "file"; etag?: string } | { error: string } | null> {
  const paths = mediaOf(payload);
  if (!paths.length) return null;
  const items = await resolveMedia(env, companyId, paths.slice(0, 1), docs);
  if ("error" in items) return items;
  const m = items[0];
  const name = m.path.split("/").pop();
  if (m.contentType !== "image/jpeg" && m.contentType !== "image/png") return { error: `${name} (${m.contentType}): a Google Business Profile update takes a JPEG or PNG photo.` };
  if (m.size < GBP_PHOTO_MIN || m.size > GBP_PHOTO_MAX) return { error: `${name}: Google takes photos of 10 KB to 5 MB.` };
  return { path: m.path, kind: m.kind, etag: m.etag };
}

/** Before anything posts: what keeps the card off the profile, or null. */
export async function gbpPostProblem(env: Env, companyId: string, text: string, payload: Record<string, unknown>, docs?: DocLookup): Promise<string | null> {
  const long = gbpTooLong(text, payload);
  if (long) return long;
  const p = await gbpPhoto(env, companyId, payload, docs);
  return p && "error" in p ? p.error : null;
}

/** The update on the profile (approval only): the text, the photo, a
 *  "Learn more" button to the card's link. */
export async function publishGbp(env: Env, row: AccountRow, text: string, payload: Record<string, unknown>, token: TokenFn, docs?: DocLookup): Promise<Posted> {
  const long = gbpTooLong(text, payload);
  if (long) return { error: long };
  const place = placeOf(row);
  if (!place) return { error: reconnectLine(GBP_LABEL) };
  const photo = await gbpPhoto(env, usedIn(row), payload, docs);
  if (photo && "error" in photo) return photo;
  const link = linkInText(text, payload.link);
  const body = {
    summary: text,
    topicType: "STANDARD",
    ...(link ? { callToAction: { actionType: "LEARN_MORE", url: link } } : {}),
    ...(photo ? { media: [{ mediaFormat: "PHOTO", sourceUrl: await mediaLink(env, usedIn(row), photo) }] } : {})
  };
  const budget = await gbpBudget(env, row.company_id, "gbp_write");
  if (budget) return { error: budget };
  const r = await send(env, row, token, (t) => call(`${place}/localPosts`, json(t, "POST", body)));
  if ("error" in r) return r;
  const name = String(r.json?.name || "");
  const id = postName(name)?.post || "";
  const own = postName(name);
  if (r.status !== 200 || !id || own?.account !== row.owner_id || own?.location !== row.account_id) {
    console.log("gbp post failed", r.status);
    return { error: r.status === 200 ? "Google didn't say which update it made. Check the profile before approving again." : gbpRefused(r.status, "update") };
  }
  if (r.json?.state === "REJECTED") return { error: "Google rejected the update (its content policy for posts: no phone numbers in the text, no offensive or misleading content). Change the text and approve again." };
  const url = googleUrl(r.json?.searchUrl) || (row.pds && MAPS.test(row.pds) ? row.pds : "https://business.google.com/");
  return { url, id, ref: name, ...(r.json?.state === "PROCESSING" ? { note: "Google is still checking it: it shows on the profile once Google has" } : {}) };
}

/** A link Google gave, kept only when it is Google's own (https, a google.com host) */
function googleUrl(v: unknown): string | null {
  try {
    const u = new URL(String(v || ""));
    return u.protocol === "https:" && !u.port && (u.hostname === "google.com" || u.hostname.endsWith(".google.com")) && u.toString().length <= 2000 ? u.toString() : null;
  } catch {
    return null;
  }
}

/** A local post's full name, split; null: not one */
export function postName(v: string): { account: string; location: string; post: string } | null {
  const m = /^accounts\/(\d{1,30})\/locations\/(\d{1,30})\/localPosts\/([A-Za-z0-9_-]{1,100})$/.exec(v);
  return m ? { account: m[1], location: m[2], post: m[3] } : null;
}

/** Delete an update (its ref: the local post's full name), only at the
 *  location it was posted to, while that location is the one connected. */
export async function deleteGbpPost(env: Env, row: AccountRow, refs: string[], token: TokenFn): Promise<{ ok: true } | { error: string }> {
  const n = postName(refs[0] || "");
  const place = placeOf(row);
  if (!n || !place) return { error: "Google Business Profile: this update's id isn't known." };
  if (n.account !== row.owner_id || n.location !== row.account_id) {
    return { error: "The connected Google Business Profile location changed since this update was posted: delete it on Google (business.google.com)." };
  }
  const budget = await gbpBudget(env, row.company_id, "gbp_write");
  if (budget) return { error: budget };
  const r = await send(env, row, token, (t) => call(`${place}/localPosts/${n.post}`, json(t, "DELETE")));
  if ("error" in r) return r;
  if (r.status !== 200 && r.status !== 204 && r.status !== 404) return { error: `Google didn't delete it (${r.status || "no answer"}).` };
  return { ok: true };
}

// ---------- Reviews (the inbox) ----------

/** Outside text as stored: bidi and zero-width characters out, control characters (but line breaks) a space, bounded */
export const cleanText = (v: unknown, max = 4096) =>
  typeof v === "string"
    ? v
        .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]+/g, "")
        .replace(/[\u0000-\u0009\u000b-\u001f\u007f\u2028\u2029]+/g, " ")
        .trim()
        .slice(0, max)
    : "";

/** One review as the inbox takes it, or null (no id). An edited review
 *  keeps its external id (the inbox updates it in place); meta.edited
 *  when its update time is after its creation. */
export function reviewMessage(row: Pick<AccountRow, "account_key" | "pds">, x: any): InboxMessage | null {
  const id = typeof x?.reviewId === "string" ? x.reviewId : String(x?.name || "").match(/\/reviews\/([A-Za-z0-9_-]{1,300})$/)?.[1] || "";
  if (!REVIEW_ID.test(id)) return null;
  const at = (v: unknown) => (typeof v === "string" && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null);
  const created = at(x?.createTime);
  const updated = at(x?.updateTime) || created || new Date().toISOString();
  const edited = !!created && Date.parse(updated) > Date.parse(created);
  const rating = STARS[String(x?.starRating || "")] ?? null;
  const anonymous = x?.reviewer?.isAnonymous === true;
  const reply = typeof x?.reviewReply?.comment === "string" ? cleanText(x.reviewReply.comment) : null;
  return {
    network: "gbp",
    accountKey: row.account_key,
    kind: "review",
    externalId: id,
    threadRef: id,
    parentRef: null,
    postRef: null,
    // Google gives no reviewer id: the review is its author here
    authorId: `review:${id}`,
    authorName: anonymous ? null : cleanName(cleanText(x?.reviewer?.displayName, 100)) || null,
    authorHandle: null,
    body: cleanText(x?.comment),
    url: row.pds && MAPS.test(row.pds) ? row.pds : null,
    receivedAt: updated,
    meta: { rating, createdAt: created, edited, replied: reply !== null, ...(reply !== null ? { reply } : {}) }
  };
}

/** The review a stored message is (its external id; its thread too) */
export const reviewIdOf = (m: { thread_ref?: string | null; external_id?: string }) => {
  const id = String(m.external_id || m.thread_ref || "");
  return REVIEW_ID.test(id) ? id : null;
};

/** The location's reviews new or changed since the cursor (an ISO time;
 *  null: the first poll, one page), oldest first, and the cursor to keep:
 *  the newest review time read, or when there was none, the time the poll
 *  started (so a first poll of a location without reviews still ends the
 *  "first poll"). When a poll couldn't read every changed review (a page
 *  limit, the caps, an error), the cursor stays where it was, so the next
 *  poll reads them again instead of skipping past. */
export async function pollGbpReviews(env: Env, row: AccountRow, since: string | null, token: TokenFn): Promise<{ messages: InboxMessage[]; cursor: string | null }> {
  const place = placeOf(row);
  if (!place || row.last_error === "reconnect" || !gbpAvailable(env)) return { messages: [], cursor: since };
  const started = new Date().toISOString();
  const from = since && !Number.isNaN(Date.parse(since)) ? Date.parse(since) : 0;
  const out: InboxMessage[] = [];
  let page = "";
  let complete = false;
  for (let i = 0; i < GBP_MAX_PAGES; i++) {
    if (await gbpBudget(env, row.company_id, "gbp_poll")) break;
    const q = new URLSearchParams({ pageSize: "50", orderBy: "updateTime desc", ...(page ? { pageToken: page } : {}) });
    const r = await send(env, row, token, (t) => call(`${place}/reviews?${q}`, json(t, "GET")));
    if ("error" in r || r.status !== 200) {
      if (!("error" in r)) console.log("gbp reviews failed", r.status);
      break;
    }
    let older = false;
    for (const x of Array.isArray(r.json?.reviews) ? r.json.reviews : []) {
      const m = reviewMessage(row, x);
      if (!m) continue;
      if (Date.parse(m.receivedAt) <= from) {
        older = true;
        continue;
      }
      if (!out.some((o) => o.externalId === m.externalId)) out.push(m);
    }
    page = typeof r.json?.nextPageToken === "string" && r.json.nextPageToken.length <= 500 ? r.json.nextPageToken : "";
    // The first poll reads one page (never the whole history); later ones go on while every review was new
    if (older || !page || !since) {
      complete = true;
      break;
    }
  }
  out.sort((a, b) => Date.parse(a.receivedAt) - Date.parse(b.receivedAt));
  if (!complete) {
    if (out.length) console.log("gbp reviews: not all read this poll", out.length);
    return { messages: out, cursor: since };
  }
  return { messages: out, cursor: out.length ? out[out.length - 1].receivedAt : since || started };
}

/** The location's reply to a review (approval only): Google keeps one per
 *  review, so this replaces an earlier one. */
export async function replyGbpReview(env: Env, row: AccountRow, reviewId: string, text: string, token: TokenFn): Promise<{ url?: string } | { error: string; close?: boolean }> {
  const place = placeOf(row);
  if (!place) return { error: reconnectLine(GBP_LABEL) };
  if (!REVIEW_ID.test(reviewId)) return { error: "Google Business Profile: this review's id isn't known." };
  const comment = text.trim();
  if (!comment) return { error: "The reply is empty." };
  const bytes = new TextEncoder().encode(comment).byteLength;
  if (bytes > GBP_REPLY_MAX_BYTES) return { error: `Too long for a reply on Google: ${bytes} of ${GBP_REPLY_MAX_BYTES} bytes. Shorten it and approve again.` };
  const budget = await gbpBudget(env, row.company_id, "gbp_write");
  if (budget) return { error: budget };
  const r = await send(env, row, token, (t) => call(`${place}/reviews/${reviewId}/reply`, json(t, "PUT", { comment })));
  if ("error" in r) return r;
  if (r.status === 404) return { error: "Google doesn't have this review any more (its author or Google removed it).", close: true };
  if (r.status !== 200) {
    console.log("gbp reply failed", r.status);
    return { error: gbpRefused(r.status, "reply") };
  }
  return row.pds && MAPS.test(row.pds) ? { url: row.pds } : {};
}

/** Take the location's reply to a review back. */
export async function deleteGbpReply(env: Env, row: AccountRow, reviewId: string, token: TokenFn): Promise<{ ok: true } | { error: string }> {
  const place = placeOf(row);
  if (!place) return { error: reconnectLine(GBP_LABEL) };
  if (!REVIEW_ID.test(reviewId)) return { error: "Google Business Profile: this review's id isn't known." };
  const budget = await gbpBudget(env, row.company_id, "gbp_write");
  if (budget) return { error: budget };
  const r = await send(env, row, token, (t) => call(`${place}/reviews/${reviewId}/reply`, json(t, "DELETE")));
  if ("error" in r) return r;
  if (r.status !== 200 && r.status !== 204 && r.status !== 404) return { error: `Google didn't delete the reply (${r.status || "no answer"}).` };
  return { ok: true };
}
