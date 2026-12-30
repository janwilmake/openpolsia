// Reading posts on X with an account's own token: what the numbers
// (social-posts.ts), who liked (x-engagement.ts), the inbox (inbox-x.ts) and
// a post's parent (x-parent.ts) share. Apart from the tools, so social.ts can
// load it (their schemas need social.ts first).
import type { Env } from "../../platform/types";
import { X_API, X_HANDLE, accessToken, call, hasScope, markReconnect, reconnectLine, type AccountRow, type Answer } from "./social";
import { bookNameReads } from "./x-costs";
import type { XName } from "./x-known";

const ID = /^\d{1,25}$/;
/** X's posts read for numbers, per company and UTC day (X bills each) */
export const X_READS_PER_DAY = 500;
/** An X connection made before likes were asked (no like.read): what to do */
export const X_LIKES_RECONNECT =
  "Seeing who liked a post needs X's permission to read likes, which this X connection was made without. The founder connects X again once (connectSocial x: the same account, a new sign-in at X); after that, likes show here too. Who reposted it is shown already.";

/** A request with the account's token; on a 401 the token is renewed once
 *  (when it can be) and the request sent again, before the account is
 *  marked to connect again. */
export async function withToken(env: Env, row: AccountRow, send: (token: string) => Promise<Answer>): Promise<Answer | { error: string }> {
  let token = await accessToken(env, row);
  if (typeof token !== "string") return token;
  let r = await send(token);
  if (r.status === 401 && row.refresh_enc) {
    token = await accessToken(env, row, true);
    if (typeof token !== "string") return token;
    r = await send(token);
  }
  if (r.status === 401) {
    await markReconnect(env.DB, row);
    return { error: reconnectLine(row.network) };
  }
  return r;
}

/** Who these people on X are (their ids, at most 100): asked by id, not with
 *  the posts ("expansions"), so X bills only the names we don't have and the
 *  company can pay. The caller leaves out who is known (x-known.ts) and
 *  checks the money; what X returned is booked (micros). X's trouble, or
 *  someone X doesn't show: no name, nothing booked. Never throws. */
export async function readXNames(env: Env, row: AccountRow, companyId: string, ids: readonly string[]): Promise<{ names: XName[]; micros: number }> {
  const ask = [...new Set(ids)].filter((id) => ID.test(id)).slice(0, 100);
  if (!ask.length) return { names: [], micros: 0 };
  try {
    const r = await withToken(env, row, (token) => call(`${X_API.users}?${new URLSearchParams({ ids: ask.join(","), "user.fields": "username,name" })}`, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } }));
    if ("error" in r || r.status !== 200) {
      console.log("x names failed", "error" in r ? "connection" : r.status);
      return { names: [], micros: 0 };
    }
    const at = new Date().toISOString();
    const names = (Array.isArray(r.json?.data) ? r.json.data : [])
      .filter((u: any) => ask.includes(String(u?.id)) && typeof u.username === "string" && X_HANDLE.test(u.username))
      .map((u: any): XName => ({ id: String(u.id), handle: u.username, name: typeof u.name === "string" ? u.name.slice(0, 200) : null, at }));
    return { names, micros: await bookNameReads(env, companyId, row.account_id, names.map((n: XName) => n.id)) };
  } catch (e) {
    console.log("x names failed", String((e as Error)?.name || "error").slice(0, 60));
    return { names: [], micros: 0 };
  }
}

/** Whether the text names the account on purpose: an @mention after the
 *  @names a reply starts with (those X puts there by itself). */
export function mentionsOnPurpose(text: string, handle: string | null, isReply: boolean): boolean {
  if (!handle || !X_HANDLE.test(handle)) return false;
  const rest = isReply ? text.replace(/^(\s*@[A-Za-z0-9_]{1,15})+\s*/, "") : text;
  return new RegExp(`(^|[^A-Za-z0-9_])@${handle}(?![A-Za-z0-9_])`, "i").test(rest);
}

export interface XPeopleProblem {
  error: string;
  /** Seconds until X takes these reads again (a rate limit) */
  retryAfter?: number;
  /** Likes only: the connection lacks like.read */
  reconnect?: true;
  /** Neither list can be read now: don't ask for the other */
  stop?: boolean;
}

/** What went wrong with one read (the post, or one list), as one line of
 *  ours; null: it came. X's problem types:
 *  https://docs.x.com/x-api/fundamentals/response-codes-and-errors */
export function xPeopleProblem(r: Answer, list: "post" | "likes" | "reposts", row: Pick<AccountRow, "scopes">, now = Date.now()): XPeopleProblem | null {
  const errors: any[] = Array.isArray(r.json?.errors) ? r.json.errors : [];
  // Only matched against, never shown
  const kinds = [r.json?.type, r.json?.title, r.json?.detail, ...errors.flatMap((e) => [e?.type, e?.title, e?.detail, e?.message])].map((v) => String(v || "").toLowerCase());
  const is = (...words: string[]) => kinds.some((k) => words.some((w) => k.includes(w)));
  if (r.status === 0) return { error: "X didn't answer: try again in a minute.", stop: true };
  if (r.status === 402 || is("credits", "creditsdepleted")) return { error: "Reading who liked and reposted is paused on our side for now (our X credits ran out). Try again later; nothing is wrong with the founder's account.", stop: true };
  if (r.status === 429 && is("usage-capped", "usagecapexceeded")) return { error: "Reading from X is paused on our side for now (our monthly X limit is reached). Try again later; nothing is wrong with the founder's account.", stop: true };
  if (r.status === 429) {
    const reset = Number(r.headers?.get("x-rate-limit-reset"));
    const after = Number(r.headers?.get("retry-after"));
    const secs = Number.isFinite(after) && after > 0 ? Math.ceil(after) : Number.isFinite(reset) && reset > 0 ? Math.max(1, Math.ceil(reset - now / 1000)) : 900;
    return { error: `X is limiting these reads right now: try again in about ${Math.max(1, Math.round(secs / 60))} minute${secs >= 90 ? "s" : ""}.`, retryAfter: secs, stop: true };
  }
  const data = r.json?.data;
  if (r.status === 404 || ((r.status === 200 || r.status === 400) && !data && is("resource-not-found", "not found"))) return { error: "X has no post with this id: it was deleted, or the link is wrong.", stop: true };
  if (r.status === 400) return { error: "X didn't take this post id: check the link.", stop: true };
  if (r.status === 403) {
    // Our app's own access first, then a protected account: only a refusal left
    // over on likes, from a connection without like.read, is the missing permission.
    // Whose post it is was settled by the post's author_id before likes are asked
    // (no "author" test here: it would match X's "Authorization Error" title).
    if (is("client-forbidden", "client-not-enrolled")) return { error: "X refused our app this read for now (on our side, not the founder's): try again later.", stop: true };
    if (list === "likes") {
      if (!is("protected", "not authorized to see") && (is("scope") || !hasScope(row, "like.read"))) return { error: X_LIKES_RECONNECT, reconnect: true };
      return { error: "X shows who liked a post only to the account that posted it, and not for a protected account's posts: X refused it for this post (403)." };
    }
    return { error: list === "post" ? "X refused to show this post (403): it may be from a protected account." : "X refused to show who reposted this post (403): it may be from a protected account.", stop: list === "post" };
  }
  // The post: X answers 200 with only errors[] for a post this account may not
  // see (a protected account's): without its author, nothing more is asked
  if (r.status === 200 && list === "post" && !ID.test(String(data?.author_id ?? "")))
    return {
      error: is("not-authorized", "authorization", "protected")
        ? "X didn't show this post to this account (it may be from a protected account): nothing was read."
        : "X didn't say whose post this is: nothing was read. Try again in a minute.",
      stop: true,
    };
  if (r.status === 200) return null;
  return { error: `X didn't give them (${r.status}): try again later.`, stop: list === "post" || r.status >= 500 };
}
