// Pinterest for first-party social posting (social-more.ts registers it): a
// Pin with an image from the company's files on the board the founder picked
// when connecting, linking to the card's link (?ref=pinterest). Pinterest's
// API v5 (developers.pinterest.com/docs/getting-started/authentication-and-
// scopes, /docs/api/v5/pins-create):
//
// - Sign-in: the app's PINTEREST_CLIENT_ID and PINTEREST_CLIENT_SECRET
//   (Basic auth at the token endpoint), scopes boards:read, pins:write and
//   user_accounts:read. Pinterest documents no PKCE: the state is single
//   use and bound to the founder and the link (social-connect.ts).
// - The board: after the sign-in the founder's boards are listed; one board
//   is taken at once, several give a picker (like Facebook's Pages: a
//   single-use choice bound to the founder and the link, the tokens sealed
//   meanwhile). account_id is the board, owner_id the Pinterest user.
// - Tokens: 30 days, renewed with the refresh token (a year).
// - Posting (only on the founder's approval): the card's first image (a JPEG
//   or PNG up to 10 MB, a company file or an uploaded image) sent as base64,
//   no link of ours for Pinterest to fetch; title up to 100 characters,
//   description up to 500, the link up to 2,048.
// - Pinterest's Trial access makes Pins in its sandbox only (visible to the
//   creator): PINTEREST_SANDBOX=1 posts to api-sandbox.pinterest.com until
//   the app has Standard access.
// - Pinterest documents no way for an app to revoke a user's token: a
//   disconnect deletes it here and says where the founder removes the app.
// - Nothing read from Pinterest is kept beyond the request: no numbers, no
//   inbox; the board list waits only for the founder's pick
//   (social-retention.ts).
import type { Env } from "../../platform/types";
import { usedIn } from "./personal";
import type { AccountRow, Profile, Tokens } from "./social";
import type { DocLookup } from "./social-meta";
import { b64, basic, call, cleanName, form, linkInText, markReconnect, mediaOf, openMedia, readAll, reconnectLine, refused, tokensOf, type Posted } from "./social-http";

export const PINTEREST_API = {
  authorize: "https://www.pinterest.com/oauth/",
  token: "https://api.pinterest.com/v5/oauth/token",
  user: "https://api.pinterest.com/v5/user_account",
  boards: "https://api.pinterest.com/v5/boards?page_size=100",
  pins: "https://api.pinterest.com/v5/pins",
  sandboxPins: "https://api-sandbox.pinterest.com/v5/pins"
};
export const PINTEREST_SCOPES = "boards:read,pins:write,user_accounts:read";
const USERNAME = /^[A-Za-z0-9_]{3,30}$/;
const ID = /^\d{1,30}$/;
const MB = 1024 * 1024;
export const PINTEREST_IMAGE_BYTES = 10 * MB;
const LABEL = "Pinterest";

const keys = (env: Partial<Env> | undefined) => (env?.PINTEREST_CLIENT_ID && env?.PINTEREST_CLIENT_SECRET ? { id: env.PINTEREST_CLIENT_ID, secret: env.PINTEREST_CLIENT_SECRET } : null);
export const pinterestAvailable = (env: Partial<Env> | undefined) => !!keys(env);

export function pinterestAuthorizeUrl(env: Env, redirectUri: string, state: string): string {
  return `${PINTEREST_API.authorize}?${new URLSearchParams({ client_id: keys(env)!.id, redirect_uri: redirectUri, response_type: "code", scope: PINTEREST_SCOPES, state })}`;
}

export interface PinterestBoard {
  id: string;
  name: string;
}
export type PinterestSignIn = { boards: PinterestBoard[]; user: Profile; tokens: Tokens } | { error: string };

/** The code for tokens, who signed in, their boards. */
export async function pinterestSignIn(env: Env, code: string, redirectUri: string): Promise<PinterestSignIn> {
  const k = keys(env)!;
  const r = await call(PINTEREST_API.token, { method: "POST", ...form({ grant_type: "authorization_code", code, redirect_uri: redirectUri }, { Authorization: basic(k.id, k.secret) }) });
  const tokens = r.status === 200 ? tokensOf(r.json) : null;
  if (!tokens) {
    console.log("pinterest token exchange failed", r.status);
    return { error: `Pinterest didn't give a token (${r.status || "no answer"}).` };
  }
  const granted = String(tokens.scopes || "").split(/[\s,]+/);
  if (tokens.scopes && !granted.includes("pins:write")) return { error: "Pinterest's permission to create Pins was turned off: allow it." };
  const auth = { headers: { Authorization: `Bearer ${tokens.access}`, Accept: "application/json" } };
  const me = await call(PINTEREST_API.user, auth);
  const username = me.json?.username;
  if (me.status !== 200 || typeof username !== "string" || !USERNAME.test(username)) return { error: `Pinterest didn't say who signed in (${me.status || "no answer"}).` };
  const userId = typeof me.json?.id === "string" && ID.test(me.json.id) ? me.json.id : username;
  const b = await call(PINTEREST_API.boards, auth);
  if (b.status !== 200 || !Array.isArray(b.json?.items)) return { error: `Pinterest didn't list your boards (${b.status || "no answer"}).` };
  const boards: PinterestBoard[] = [];
  for (const x of b.json.items) {
    const id = typeof x?.id === "string" ? x.id : "";
    if (!ID.test(id)) continue;
    boards.push({ id, name: cleanName(x.name) || `Board ${id}` });
  }
  if (!boards.length) return { error: "This Pinterest account has no board: make one on Pinterest, then connect again." };
  return { boards: boards.slice(0, 100), user: { id: userId, handle: username, ownerId: userId }, tokens };
}

export async function pinterestRefresh(env: Env, refresh: string): Promise<Tokens | { error: string; reconnect: boolean }> {
  const k = keys(env)!;
  const r = await call(PINTEREST_API.token, { method: "POST", ...form({ grant_type: "refresh_token", refresh_token: refresh }, { Authorization: basic(k.id, k.secret) }) });
  const t = r.status === 200 ? tokensOf(r.json) : null;
  if (t) return { ...t, refresh: t.refresh || refresh };
  console.log("pinterest token refresh failed", r.status);
  return { error: `Pinterest didn't renew the connection (${r.status || "no answer"}).`, reconnect: r.status === 400 || r.status === 401 };
}

// ---------- Posting ----------

/** A Pin's title: payload.title, else the text's first line (100 characters). */
export function pinTitle(text: string, payload: Record<string, unknown>): string {
  return ((typeof payload.title === "string" && payload.title.trim()) || text.split("\n")[0] || "").trim();
}

/** Why the card can't be a Pin as it is (text, media), or null. */
export function pinterestTooLong(text: string, payload: Record<string, unknown>): string | null {
  const media = mediaOf(payload);
  if (!media.length) return "A Pin needs an image: payload.media, a JPEG or PNG (listFiles, or an uploaded image).";
  if (media.length > 1) return "A Pin here takes one image: propose it again with one in payload.media.";
  if ([...pinTitle(text, payload)].length > 100) return "Pinterest's title takes 100 characters: shorten payload.title or the text's first line.";
  if ([...text].length > 500) return `Too long for Pinterest: ${[...text].length} of 500 characters. Shorten the text (decideApproval text) and approve again.`;
  return null;
}

/** The card's image as Pinterest takes it, or why not. */
export async function pinterestImage(env: Env, companyId: string, payload: Record<string, unknown>, docs?: DocLookup): Promise<{ type: string; bytes: Uint8Array<ArrayBuffer> } | { error: string }> {
  const f = await openMedia(env, companyId, mediaOf(payload)[0] || "", docs);
  if ("error" in f) return { error: `payload.media: ${f.error}` };
  if (f.type !== "image/jpeg" && f.type !== "image/png") return { error: `${f.name} (${f.type}): a Pin here takes a JPEG or PNG image.` };
  const bytes = await readAll(f, PINTEREST_IMAGE_BYTES, LABEL);
  return "error" in bytes ? bytes : { type: f.type, bytes };
}

export async function publishPinterest(
  env: Env,
  row: AccountRow,
  text: string,
  payload: Record<string, unknown>,
  token: (force?: boolean) => Promise<string | { error: string }>,
  docs?: DocLookup
): Promise<Posted> {
  const long = pinterestTooLong(text, payload);
  if (long) return { error: long };
  if (!ID.test(row.account_id)) return { error: reconnectLine(LABEL) };
  const image = await pinterestImage(env, usedIn(row), payload, docs);
  if ("error" in image) return image;
  const link = linkInText(text, payload.link);
  const title = pinTitle(text, payload);
  const body = JSON.stringify({
    board_id: row.account_id,
    ...(title ? { title: [...title].slice(0, 100).join("") } : {}),
    description: text,
    ...(link && link.length <= 2048 ? { link } : {}),
    media_source: { source_type: "image_base64", content_type: image.type, data: b64(image.bytes) }
  });
  const pins = env.PINTEREST_SANDBOX === "1" ? PINTEREST_API.sandboxPins : PINTEREST_API.pins;
  const create = (t: string) => call(pins, { method: "POST", headers: { Authorization: `Bearer ${t}`, "Content-Type": "application/json", Accept: "application/json" }, body });
  let access = await token();
  if (typeof access !== "string") return access;
  let r = await create(access);
  if (r.status === 401) {
    access = await token(true);
    if (typeof access !== "string") return access;
    r = await create(access);
    if (r.status === 401) {
      await markReconnect(env.DB, row);
      return { error: reconnectLine(LABEL) };
    }
  }
  const id = typeof r.json?.id === "string" ? r.json.id : "";
  if (r.status !== 201 || !ID.test(id)) {
    console.log("pinterest pin failed", r.status);
    if (r.status === 403) return { error: "Pinterest refused the Pin (403): our app may still have Trial access (Pins only in its sandbox), or the board isn't the account's any more. Connect again, or post it by hand." };
    if (r.status === 404) return { error: "Pinterest doesn't know the board any more: the founder connects again (connectSocial) and picks a board." };
    return { error: refused(LABEL, r.status === 201 ? 0 : r.status) };
  }
  return { url: `https://www.pinterest.com/pin/${id}/`, id, ...(env.PINTEREST_SANDBOX === "1" ? { note: "in Pinterest's sandbox: only the account sees it until our app has Standard access" } : {}) };
}

export function pinterestProfileOf(row: Pick<AccountRow, "handle">): { handle: string | null; profileUrl: string | null } {
  const handle = row.handle && USERNAME.test(row.handle) ? row.handle : null;
  return { handle, profileUrl: handle ? `https://www.pinterest.com/${handle}/` : null };
}
