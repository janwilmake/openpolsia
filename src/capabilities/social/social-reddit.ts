// Reddit for first-party social posting (social-more.ts registers it): a
// link or text post from the founder's own Reddit account, in the subreddit
// the founder named (post-settings.ts reddit.subreddit). Reddit's OAuth2
// (github.com/reddit-archive/reddit/wiki/OAuth2) and its API rules
// (support.reddithelp.com: Data API Terms, the Responsible Builder Policy):
//
// - Sign-in: the web app's REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET (Basic
//   auth at the token endpoint), duration=permanent (a refresh token),
//   scopes submit and identity. Reddit has no PKCE: the state is single use
//   and bound to the founder and the link (social-connect.ts).
// - Every request says who we are in the User-Agent Reddit asks for
//   (<platform>:<app id>:<version> (by /u/<developer>); REDDIT_APP_OWNER is
//   the developer's Reddit username). Reddit's own limit is 100 requests a
//   minute per client; ours is a few posts a day per company (social.ts).
// - Posting (only on the founder's approval): /api/submit with api_type
//   json; Reddit's errors (rate limit, a subreddit that bans links or text
//   posts, a required flair) said in our words, never Reddit's text.
// - Many subreddits ban self-promotion or AI-written posts: the founder
//   picks the subreddit and follows its rules (the tool text and the card's
//   line with the rules' link say so).
// - Disconnect and replace revoke the tokens (each on its own: another
//   company with the same account keeps its own).
import { open } from "../../platform/secrets";
import type { Env } from "../../platform/types";
import type { AccountRow, Profile, Tokens } from "./social";
import { redditSettingsOf } from "./post-settings";
import { basic, call, form, linkInText, markReconnect, reconnectLine, refused, tokensOf, type Posted } from "./social-http";

export const REDDIT_API = {
  authorize: "https://www.reddit.com/api/v1/authorize",
  token: "https://www.reddit.com/api/v1/access_token",
  revoke: "https://www.reddit.com/api/v1/revoke_token",
  me: "https://oauth.reddit.com/api/v1/me",
  submit: "https://oauth.reddit.com/api/submit"
};
export const REDDIT_SCOPES = "submit identity";
const USERNAME = /^[A-Za-z0-9_-]{3,20}$/;
const LABEL = "Reddit";

const keys = (env: Partial<Env> | undefined) => (env?.REDDIT_CLIENT_ID && env?.REDDIT_CLIENT_SECRET ? { id: env.REDDIT_CLIENT_ID, secret: env.REDDIT_CLIENT_SECRET } : null);
export const redditAvailable = (env: Partial<Env> | undefined) => !!keys(env);

/** The User-Agent Reddit asks for: <platform>:<app id>:<version> (by /u/<developer>) */
export function redditUserAgent(env: Partial<Env>): string {
  const owner = USERNAME.test(env.REDDIT_APP_OWNER || "") ? ` (by /u/${env.REDDIT_APP_OWNER})` : "";
  return `web:${/^[A-Za-z0-9_-]{1,40}$/.test(env.REDDIT_CLIENT_ID || "") ? env.REDDIT_CLIENT_ID : "social"}:v1.0${owner}`;
}

export function redditAuthorizeUrl(env: Env, redirectUri: string, state: string): string {
  return `${REDDIT_API.authorize}?${new URLSearchParams({ client_id: keys(env)!.id, response_type: "code", state, redirect_uri: redirectUri, duration: "permanent", scope: REDDIT_SCOPES })}`;
}

const tokenCall = (env: Env, body: Record<string, string>) => {
  const k = keys(env)!;
  return call(REDDIT_API.token, { method: "POST", ...form(body, { Authorization: basic(k.id, k.secret), "User-Agent": redditUserAgent(env) }) });
};

export async function redditSignIn(env: Env, code: string, redirectUri: string): Promise<{ profile: Profile; tokens: Tokens } | { error: string }> {
  const r = await tokenCall(env, { grant_type: "authorization_code", code, redirect_uri: redirectUri });
  // Reddit answers 200 with {error} for a bad code
  const tokens = r.status === 200 && !r.json?.error ? tokensOf(r.json) : null;
  if (!tokens) {
    console.log("reddit token exchange failed", r.status);
    return { error: `Reddit didn't give a token (${r.status || "no answer"}).` };
  }
  if (!String(tokens.scopes || "").split(/[\s,]+/).includes("submit")) {
    await revokeTokens(env, [tokens.refresh, tokens.access]);
    return { error: "Reddit's permission to submit posts was turned off: allow it." };
  }
  const me = await call(REDDIT_API.me, { headers: { Authorization: `Bearer ${tokens.access}`, Accept: "application/json", "User-Agent": redditUserAgent(env) } });
  const id = me.json?.id;
  const name = me.json?.name;
  if (me.status !== 200 || typeof id !== "string" || !/^[a-z0-9]{1,13}$/.test(id) || typeof name !== "string" || !USERNAME.test(name)) {
    await revokeTokens(env, [tokens.refresh, tokens.access]);
    return { error: `Reddit didn't say who signed in (${me.status || "no answer"}).` };
  }
  return { profile: { id, handle: name }, tokens };
}

export async function redditRefresh(env: Env, refresh: string): Promise<Tokens | { error: string; reconnect: boolean }> {
  const r = await tokenCall(env, { grant_type: "refresh_token", refresh_token: refresh });
  const t = r.status === 200 && !r.json?.error ? tokensOf(r.json) : null;
  if (t) return { ...t, refresh: t.refresh || refresh };
  console.log("reddit token refresh failed", r.status);
  return { error: `Reddit didn't renew the connection (${r.status || "no answer"}).`, reconnect: r.status === 400 || r.status === 401 || r.json?.error === "invalid_grant" };
}

/** Revoke tokens at Reddit (best effort); the refresh token first (it takes its access tokens along). */
export async function revokeTokens(env: Env, tokens: (string | undefined | null)[]): Promise<void> {
  const k = keys(env);
  if (!k) return;
  for (const [i, token] of tokens.entries()) {
    if (!token) continue;
    await call(REDDIT_API.revoke, {
      method: "POST",
      ...form({ token, token_type_hint: i === 0 ? "refresh_token" : "access_token" }, { Authorization: basic(k.id, k.secret), "User-Agent": redditUserAgent(env) })
    }).catch(() => {});
  }
}

export async function revokeReddit(env: Env, companyId: string, sealed: { token_enc: string; refresh_enc: string | null }, keep?: Tokens): Promise<void> {
  const secret = env.BETTER_AUTH_SECRET;
  const refresh = sealed.refresh_enc ? await open(secret, companyId, "social:reddit:refresh", sealed.refresh_enc) : null;
  const access = await open(secret, companyId, "social:reddit:token", sealed.token_enc);
  const mine = (t: string | null) => (t && t !== keep?.access && t !== keep?.refresh ? t : null);
  await revokeTokens(env, [mine(refresh), mine(access)]);
}

// ---------- Posting ----------

/** A post's title and body on Reddit: payload.title, else the text's first line (the rest the body). */
export function redditParts(text: string, payload: Record<string, unknown>): { title: string; body: string } {
  const own = typeof payload.title === "string" ? payload.title.trim() : "";
  if (own) return { title: own, body: text };
  const lines = text.split("\n");
  return { title: lines[0].trim(), body: lines.slice(1).join("\n").trim() };
}

export function redditTooLong(text: string, payload: Record<string, unknown>): string | null {
  const { title, body } = redditParts(text, payload);
  if (!title) return "Reddit needs a title: payload.title or the text's first line.";
  if ([...title].length > 300) return `Reddit's title takes 300 characters, this one has ${[...title].length}: shorten payload.title or the first line, and approve again.`;
  if (body.length > 40_000) return `Too long for Reddit: ${body.length} of 40000 characters. Shorten the text (decideApproval text) and approve again.`;
  const r = redditSettingsOf(payload.reddit);
  if ((r.kind || (payload.link ? "link" : "self")) === "link" && !payload.link) return 'A Reddit link post needs the card\'s link (payload.link), or reddit.kind "self".';
  return null;
}

/** Reddit's error code (its own), in our words. */
function redditRefused(code: string, sr: string): string {
  switch (code) {
    case "RATELIMIT":
      return "Reddit says this account is posting too often right now. Approve again later.";
    case "SUBREDDIT_NOEXIST":
      return `There is no r/${sr}: check reddit.subreddit (decideApproval) and approve again.`;
    case "SUBREDDIT_NOTALLOWED":
    case "SUBREDDIT_NOTALLOWED_BANNED":
      return `r/${sr} doesn't let this account post (private, restricted or banned). Pick another subreddit (decideApproval reddit.subreddit).`;
    case "NO_LINKS":
      return `r/${sr} takes text posts only: decideApproval reddit.kind "self", then approve again.`;
    case "NO_SELFS":
      return `r/${sr} takes link posts only: decideApproval reddit.kind "link" (with the card's link), then approve again.`;
    case "SUBMIT_VALIDATION_FLAIR_REQUIRED":
      return `r/${sr} requires a flair on every post, which we can't set. Pick another subreddit (decideApproval reddit.subreddit).`;
    case "ALREADY_SUB":
      return `This link was posted in r/${sr} already.`;
    case "TOO_LONG":
    case "NO_TEXT":
    case "BAD_URL":
      return "Reddit refused the title, text or link: check them and approve again.";
    case "USER_REQUIRED":
    case "INVALID_OPTION":
      return reconnectLine(LABEL);
  }
  return code ? `Reddit refused the post in r/${sr}: check the subreddit's rules and approve again.` : refused(LABEL, 400);
}

export async function publishReddit(env: Env, row: AccountRow, text: string, payload: Record<string, unknown>, token: (force?: boolean) => Promise<string | { error: string }>): Promise<Posted> {
  const r = redditSettingsOf(payload.reddit);
  if (!r.subreddit) return { error: "Reddit needs the subreddit the founder picked: decideApproval reddit.subreddit, then approve." };
  const long = redditTooLong(text, payload);
  if (long) return { error: long };
  const { title, body } = redditParts(text, payload);
  const kind = r.kind || (payload.link ? "link" : "self");
  const url = kind === "link" ? linkInText(text, payload.link) : null;
  if (kind === "link" && !url) return { error: "A Reddit link post needs the card's link (payload.link)." };
  const submit = async (t: string) =>
    call(REDDIT_API.submit, {
      method: "POST",
      ...form(
        {
          api_type: "json",
          sr: r.subreddit!,
          kind,
          title,
          ...(kind === "link" ? { url: url! } : { text: body }),
          resubmit: "false",
          sendreplies: "true"
        },
        { Authorization: `Bearer ${t}`, "User-Agent": redditUserAgent(env) }
      )
    });
  let access = await token();
  if (typeof access !== "string") return access;
  let res = await submit(access);
  if (res.status === 401) {
    access = await token(true);
    if (typeof access !== "string") return access;
    res = await submit(access);
    if (res.status === 401) {
      await markReconnect(env.DB, row);
      return { error: reconnectLine(LABEL) };
    }
  }
  if (res.status !== 200) {
    console.log("reddit post failed", res.status);
    return { error: refused(LABEL, res.status) };
  }
  const errors = Array.isArray(res.json?.json?.errors) ? res.json.json.errors : [];
  if (errors.length) {
    const code = String(errors[0]?.[0] || "");
    console.log("reddit post refused", /^[A-Z_]{1,60}$/.test(code) ? code : "?");
    return { error: redditRefused(/^[A-Z_]{1,60}$/.test(code) ? code : "", r.subreddit) };
  }
  const posted = String(res.json?.json?.data?.url || "");
  const id = String(res.json?.json?.data?.id || "");
  const ok = /^https:\/\/(www|old|new)\.reddit\.com\/r\/[A-Za-z0-9_]{2,21}\/comments\/[a-z0-9]{1,12}\/[^\s<>"]{0,300}$/;
  if (ok.test(posted)) return { url: posted.replace(/^https:\/\/(old|new)\./, "https://www."), ...(/^[a-z0-9]{1,12}$/.test(id) ? { id } : {}) };
  // A link post may answer with the link itself: the post by its id
  if (/^[a-z0-9]{1,12}$/.test(id)) return { url: `https://www.reddit.com/r/${r.subreddit}/comments/${id}/`, id };
  return { url: `https://www.reddit.com/user/${row.handle || ""}/submitted/`, note: "Reddit didn't give the post's address: it is on the account's profile" };
}

export function redditProfileOf(row: Pick<AccountRow, "handle">): { handle: string | null; profileUrl: string | null } {
  const handle = row.handle && USERNAME.test(row.handle) ? row.handle : null;
  return { handle, profileUrl: handle ? `https://www.reddit.com/user/${handle}/` : null };
}
