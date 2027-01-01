// Pinterest for first-party social posting (social-more.ts registers it): a
// Pin with an image or a video from the company's files on the board the founder picked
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
//   no link of ours for Pinterest to fetch; or its video, sent to the
//   address Pinterest gives (sendPinterestVideo) before the Pin; title up to 100 characters,
//   description up to 500, the link up to 2,048.
// - Pinterest's Trial access makes Pins in its sandbox only (visible to the
//   creator). Its tokens and boards are its own, so PINTEREST_SANDBOX=1 does
//   everything after the consent at api-sandbox.pinterest.com, until the app
//   has Standard access; who connected before then connects again after.
// - Pinterest documents no way for an app to revoke a user's token: a
//   disconnect deletes it here and says where the founder removes the app.
// - Nothing read from Pinterest is kept beyond the request: no numbers, no
//   inbox; the board list waits only for the founder's pick
//   (social-retention.ts).
import type { Env } from "../../platform/types";
import { usedIn } from "./personal";
import type { AccountRow, Profile, Tokens } from "./social";
import type { DocLookup } from "./social-meta";
import { H264, HEVC, MOV, MP4, ONE_REQUEST_BYTES, passing, sentVideo, withToken, type SendContext, type SendStep, type VideoRoute } from "./video-types";
import { b64, basic, call, cleanName, form, linkInText, markReconnect, mediaOf, multipartStream, openMedia, postMultipart, readAll, reconnectLine, refused, tokensOf, type Posted } from "./social-http";

const AUTHORIZE = "https://www.pinterest.com/oauth/";
/** Trial access: all of it in the sandbox, whose tokens and boards are its own */
const sandbox = (env: Partial<Env>) => env.PINTEREST_SANDBOX === "1";
const api = (env: Partial<Env>, path: string) => `https://api${sandbox(env) ? "-sandbox" : ""}.pinterest.com/v5/${path}`;
export const PINTEREST_SCOPES = "boards:read,pins:write,user_accounts:read";
const USERNAME = /^[A-Za-z0-9_]{3,30}$/;
const ID = /^\d{1,30}$/;
const BOARD_PAGES = 5;
const MB = 1024 * 1024;
export const PINTEREST_IMAGE_BYTES = 10 * MB;
const LABEL = "Pinterest";

const keys = (env: Partial<Env> | undefined) => (env?.PINTEREST_CLIENT_ID && env?.PINTEREST_CLIENT_SECRET ? { id: env.PINTEREST_CLIENT_ID, secret: env.PINTEREST_CLIENT_SECRET } : null);
export const pinterestAvailable = (env: Partial<Env> | undefined) => !!keys(env);

export function pinterestAuthorizeUrl(env: Env, redirectUri: string, state: string): string {
  return `${AUTHORIZE}?${new URLSearchParams({ client_id: keys(env)!.id, redirect_uri: redirectUri, response_type: "code", scope: PINTEREST_SCOPES, state })}`;
}

export interface PinterestBoard {
  id: string;
  name: string;
}
export type PinterestSignIn = { boards: PinterestBoard[]; user: Profile; tokens: Tokens } | { error: string };

/** The code for tokens, who signed in, their boards. */
export async function pinterestSignIn(env: Env, code: string, redirectUri: string): Promise<PinterestSignIn> {
  const k = keys(env)!;
  const r = await call(api(env, "oauth/token"), { method: "POST", ...form({ grant_type: "authorization_code", code, redirect_uri: redirectUri }, { Authorization: basic(k.id, k.secret) }) });
  const tokens = r.status === 200 ? tokensOf(r.json) : null;
  if (!tokens) {
    console.log("pinterest token exchange failed", r.status);
    return { error: `Pinterest didn't give a token (${r.status || "no answer"}).` };
  }
  const granted = String(tokens.scopes || "").split(/[\s,]+/);
  if (tokens.scopes && !granted.includes("pins:write")) return { error: "Pinterest's permission to create Pins was turned off: allow it." };
  const auth = { headers: { Authorization: `Bearer ${tokens.access}`, Accept: "application/json" } };
  const me = await call(api(env, "user_account"), auth);
  const username = me.json?.username;
  if (me.status !== 200 || typeof username !== "string" || !USERNAME.test(username)) return { error: `Pinterest didn't say who signed in (${me.status || "no answer"}).` };
  const userId = typeof me.json?.id === "string" && ID.test(me.json.id) ? me.json.id : username;
  const boards: PinterestBoard[] = [];
  // (a page can be empty and still have a bookmark to the next)
  for (let page = 0, bookmark = ""; page < BOARD_PAGES && boards.length < 100; page++) {
    const b = await call(api(env, `boards?page_size=100${bookmark && `&bookmark=${encodeURIComponent(bookmark)}`}`), auth);
    const ok = b.status === 200 && Array.isArray(b.json?.items);
    if (!ok && boards.length) break;
    if (!ok) return { error: `Pinterest didn't list your boards (${b.status || "no answer"}).` };
    for (const x of b.json.items) {
      const id = typeof x?.id === "string" ? x.id : "";
      if (!ID.test(id)) continue;
      boards.push({ id, name: cleanName(x.name) || `Board ${id}` });
    }
    bookmark = typeof b.json.bookmark === "string" ? b.json.bookmark : "";
    if (!bookmark) break;
  }
  if (!boards.length) return { error: sandbox(env) ? "Pinterest hasn't given our app full access yet, and its sandbox has no board for this account: no Pins can be made for now." : "This Pinterest account has no board: make one on Pinterest, then connect again." };
  return { boards: boards.slice(0, 100), user: { id: userId, handle: username, ownerId: userId }, tokens };
}

export async function pinterestRefresh(env: Env, refresh: string): Promise<Tokens | { error: string; reconnect: boolean }> {
  const k = keys(env)!;
  const r = await call(api(env, "oauth/token"), { method: "POST", ...form({ grant_type: "refresh_token", refresh_token: refresh }, { Authorization: basic(k.id, k.secret) }) });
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
  if (!media.length) return "A Pin needs an image or a video: payload.media (listFiles, or an uploaded image).";
  if (media.length > 1) return "A Pin here takes one image or video: propose it again with one in payload.media.";
  if ([...pinTitle(text, payload)].length > 100) return "Pinterest's title takes 100 characters: shorten payload.title or the text's first line.";
  if ([...text].length > 500) return `Too long for Pinterest: ${[...text].length} of 500 characters. Shorten the text (decideApproval text) and approve again.`;
  return null;
}

/** The card's image as Pinterest takes it, or why not. */
export async function pinterestImage(env: Env, companyId: string, payload: Record<string, unknown>, docs?: DocLookup): Promise<{ type: string; bytes: Uint8Array<ArrayBuffer> } | { error: string }> {
  const f = await openMedia(env, companyId, mediaOf(payload)[0] || "", docs);
  if ("error" in f) return { error: `payload.media: ${f.error}` };
  if (f.type !== "image/jpeg" && f.type !== "image/png") return { error: `${f.name} (${f.type}): a Pin here takes a JPEG or PNG image, or a video.` };
  const bytes = await readAll(f, PINTEREST_IMAGE_BYTES, LABEL);
  return "error" in bytes ? bytes : { type: f.type, bytes };
}

/** Pinterest's upload address: Amazon S3's only */
function uploadHost(v: unknown): string | null {
  try {
    const u = new URL(String(v || ""));
    return u.protocol === "https:" && !u.port && /^[a-z0-9.-]+\.amazonaws\.com$/.test(u.hostname) ? u.toString() : null;
  } catch {
    return null;
  }
}

/** One step of a video's way to Pinterest: registered and sent (to the
 *  address and with the fields Pinterest gives), then its processing.
 *  data: media (Pinterest's id). */
async function sendPinterestVideo(c: SendContext): Promise<SendStep> {
  const { env, row, file } = c;
  const media = api(env, "media");
  const d = c.data as { media?: string };
  const no = async (status: number, what: string): Promise<SendStep> => {
    console.log("pinterest video failed", what, status);
    if (status === 401) {
      await markReconnect(env.DB, row);
      return { error: reconnectLine(LABEL) };
    }
    return { error: `Pinterest didn't take the video ${file.name} (${status || "no answer"}): nothing was posted there. Approve again to retry.`, retry: passing(status) };
  };
  if (d.media) {
    const r = await withToken(c, (t) => call(`${media}/${d.media}`, { headers: { Authorization: `Bearer ${t}`, Accept: "application/json" } }));
    if ("error" in r) return r;
    if (r.status !== 200) return no(r.status, "status");
    if (r.json?.status === "succeeded") return { data: d, done: true };
    if (r.json?.status === "failed") return { error: `Pinterest couldn't process the video ${file.name}: use an MP4 with H.264, then approve again.`, press: true };
    return { data: d, part: 0.95, wait: 10_000 };
  }
  const r = await withToken(c, (t) => call(media, { method: "POST", headers: { Authorization: `Bearer ${t}`, "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify({ media_type: "video" }) }));
  if ("error" in r) return r;
  const id = String(r.json?.media_id || "");
  const url = uploadHost(r.json?.upload_url);
  const fields = r.json?.upload_parameters;
  if (r.status !== 201 && r.status !== 200) return no(r.status, "register");
  if (!ID.test(id) || !url || !fields || typeof fields !== "object") return no(0, "register");
  const put = await postMultipart(url, multipartStream(Object.entries(fields).map(([k, v]) => [k, String(v)]), { field: "file", filename: file.name, parts: file }), 300_000);
  // S3's refusals are never a token of ours
  return put.status >= 200 && put.status < 300 ? { data: { media: id }, part: 0.9, wait: 5_000 } : no(put.status === 401 ? 403 : put.status, "upload");
}
/** Pinterest's own: 2 GB, 4 seconds to 15 minutes, in one request */
export const pinterestVideo = (): VideoRoute => ({ limits: () => ({ types: [MP4, MOV], codecs: [...H264, ...HEVC], maxBytes: ONE_REQUEST_BYTES, minSeconds: 4, maxSeconds: 15 * 60 }), send: sendPinterestVideo });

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
  const video = sentVideo(payload)?.media as string | undefined;
  const image = video ? null : await pinterestImage(env, usedIn(row), payload, docs);
  if (image && "error" in image) return image;
  const link = linkInText(text, payload.link);
  const title = pinTitle(text, payload);
  const body = JSON.stringify({
    board_id: row.account_id,
    ...(title ? { title: [...title].slice(0, 100).join("") } : {}),
    description: text,
    ...(link && link.length <= 2048 ? { link } : {}),
    // A video's cover: its picture after a second
    media_source: image ? { source_type: "image_base64", content_type: image.type, data: b64(image.bytes) } : { source_type: "video_id", media_id: video, cover_image_key_frame_time: 1 }
  });
  const pins = api(env, "pins");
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
    if (r.status === 403) return { error: "Pinterest refused the Pin (403): our app may still have Trial access (Pins only in its sandbox), or the board isn't the account's any more. Connect again, then approve again." };
    if (r.status === 404) return { error: "Pinterest doesn't know the board any more: the founder connects again (connectSocial) and picks a board." };
    return { error: refused(LABEL, r.status === 201 ? 0 : r.status) };
  }
  return { url: `https://www.pinterest.com/pin/${id}/`, id, ...(sandbox(env) ? { note: "in Pinterest's sandbox: only the account sees it until our app has Standard access" } : {}) };
}

export function pinterestProfileOf(row: Pick<AccountRow, "handle">): { handle: string | null; profileUrl: string | null } {
  const handle = row.handle && USERNAME.test(row.handle) ? row.handle : null;
  return { handle, profileUrl: handle ? `https://www.pinterest.com/${handle}/` : null };
}
