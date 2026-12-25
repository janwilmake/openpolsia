// YouTube, Reddit, Pinterest, Telegram, Discord and Google Business Profile
// in first-party social posting: one place social.ts and social-connect.ts
// ask about them, each network in its own module (social-youtube.ts,
// social-reddit.ts, social-pinterest.ts, social-telegram.ts,
// social-discord.ts, social-gbp.ts; shared parts in social-http.ts, a
// card's settings in post-settings.ts).
//
// - Sign-in at the network (OAuth, the link goes straight there): YouTube
//   (PKCE S256), Reddit, Pinterest (then the board: one is taken at once,
//   several give a picker, social-connect.ts), Google Business Profile
//   (PKCE S256; then the location, picked the same way). A form on our page (like
//   Bluesky's): Telegram (a bot's token and the channel) and Discord (a
//   channel's webhook URL), checked with the network before the link is
//   spent.
// - Each is off until its keys are set (moreAvailable): YOUTUBE_CLIENT_ID and
//   YOUTUBE_CLIENT_SECRET, REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET,
//   PINTEREST_CLIENT_ID and PINTEREST_CLIENT_SECRET, GBP_CLIENT_ID and
//   GBP_CLIENT_SECRET (once Google gave Business Profile API access: until
//   then "Not available yet: Google Business Profile API access pending").
//   Telegram and Discord need
//   no app of ours (the founder's own bot or webhook): on at once.
// - Tokens are stored sealed by social.ts saveAccount; social.ts's access
//   token (renewed under the account_id/updated_at guard) is handed to each
//   network's posting; a refresh goes through moreRefresh.
// - Revoked on disconnect, replace and company deletion where the network
//   allows: Reddit each token; YouTube only once no company keeps the channel
//   (Google's revoke ends the whole grant). Google Business Profile never
//   (its Google user may manage other locations connected here). Pinterest has no revoke; Telegram
//   and Discord: deleted here, the founder revokes the bot or deletes the
//   webhook.
// - Posting only on the founder's approval of a post card; requests only to
//   the networks' fixed API hosts (YouTube's upload session: Google's upload
//   host, checked).
import { reserveDailyCap } from "../../platform/caps";
import type { Env } from "../../platform/types";
import { accessToken, type AccountRow, type Profile, type Tokens } from "./social";
import type { PostAdapter } from "./post-adapters";
import type { DocLookup } from "./social-meta";
import { moreMissing } from "./post-settings";
import { publishYouTube, revokeYouTube, youtubeAuthorizeUrl, youtubeAvailable, youtubeProfileOf, youtubeRefresh, youtubeSignIn, YOUTUBE_PAUSED, youtubeTooLong, youtubeVideo } from "./social-youtube";
import { publishReddit, redditAuthorizeUrl, redditAvailable, redditProfileOf, redditRefresh, redditSignIn, redditTooLong, revokeReddit, revokeTokens } from "./social-reddit";
import { pinterestAuthorizeUrl, pinterestAvailable, pinterestImage, pinterestProfileOf, pinterestRefresh, pinterestSignIn, pinterestTooLong, pinterestVideo, publishPinterest, type PinterestBoard } from "./social-pinterest";
import { publishTelegram, telegramLogin, telegramMediaProblem, telegramProfileOf, telegramTooLong, telegramVideo } from "./social-telegram";
import { discordLogin, discordMediaProblem, discordTooLong, discordVideo, publishDiscord } from "./social-discord";
import { GBP_LABEL, deleteGbpPost, gbpAuthorizeUrl, gbpAvailable, gbpPostProblem, gbpProfileOf, gbpRefresh, gbpSignIn, gbpTooLong, publishGbp, type GbpLocation } from "./social-gbp";
import { isVideoType, mediaOf, openMedia, type Posted } from "./social-http";
import { sentVideo, type VideoRoute } from "./video-types";
import { usedIn } from "./personal";

export const MORE_NETWORKS = ["youtube", "reddit", "pinterest", "telegram", "discord", "gbp"] as const;
export type MoreNetwork = (typeof MORE_NETWORKS)[number];
export const isMoreNetwork = (v: unknown): v is MoreNetwork => MORE_NETWORKS.includes(v as MoreNetwork);
export const MORE_LABEL: Record<MoreNetwork, string> = { youtube: "YouTube", reddit: "Reddit", pinterest: "Pinterest", telegram: "Telegram", discord: "Discord", gbp: GBP_LABEL };
/** Posts per company, network and UTC day (YouTube: also the platform cap
 *  youtube_upload; Google Business Profile: gbp_write) */
export const MORE_POSTS_PER_DAY: Record<MoreNetwork, number> = { youtube: 5, reddit: 5, pinterest: 10, telegram: 20, discord: 20, gbp: 5 };
/** The networks connected with a form on our page (no app of ours) */
export const MORE_FORMS = ["telegram", "discord"] as const;
export type MoreForm = (typeof MORE_FORMS)[number];
export const isMoreForm = (v: unknown): v is MoreForm => MORE_FORMS.includes(v as MoreForm);
export const moreUsesPkce = (n: MoreNetwork) => n === "youtube" || n === "gbp";

export function moreAvailable(env: Partial<Env> | undefined, n: MoreNetwork): boolean {
  if (n === "youtube") return youtubeAvailable(env);
  if (n === "reddit") return redditAvailable(env);
  if (n === "pinterest") return pinterestAvailable(env);
  if (n === "gbp") return gbpAvailable(env);
  return true;
}

// ---------- Sign-in ----------

export async function moreAuthorizeUrl(env: Env, n: MoreNetwork, redirectUri: string, state: string, verifier: string | null): Promise<string> {
  if (n === "youtube") return youtubeAuthorizeUrl(env, redirectUri, state, verifier!);
  if (n === "reddit") return redditAuthorizeUrl(env, redirectUri, state);
  if (n === "gbp") return gbpAuthorizeUrl(env, redirectUri, state, verifier!);
  return pinterestAuthorizeUrl(env, redirectUri, state);
}

export type MoreSignIn =
  | { profile: Profile; tokens: Tokens }
  | { boards: PinterestBoard[]; user: Profile; tokens: Tokens }
  | { locations: GbpLocation[]; tokens: Tokens }
  | { error: string };

/** The callback's code for the account (Pinterest: its boards to pick
 *  from; Google Business Profile: its locations). */
export async function moreSignIn(env: Env, n: MoreNetwork, code: string, redirectUri: string, verifier: string | null): Promise<MoreSignIn> {
  if (n === "youtube") return youtubeSignIn(env, code, redirectUri, verifier);
  if (n === "reddit") return redditSignIn(env, code, redirectUri);
  if (n === "pinterest") return pinterestSignIn(env, code, redirectUri);
  if (n === "gbp") return gbpSignIn(env, code, redirectUri, verifier);
  return { error: "This network connects with a form." };
}

/** The form's fields for the network, checked with it: the account to store. */
export async function moreFormCheck(n: MoreForm, f: URLSearchParams): Promise<{ profile: Profile; tokens: Tokens } | { error: string; keep?: string }> {
  if (n === "telegram") {
    const channel = String(f.get("channel") || "").trim().slice(0, 100);
    const v = await telegramLogin(String(f.get("token") || ""), channel);
    return "error" in v ? { ...v, keep: channel } : v;
  }
  return discordLogin(String(f.get("webhook") || ""));
}

export async function moreRefresh(env: Env, n: MoreNetwork, refresh: string): Promise<Tokens | { error: string; reconnect: boolean }> {
  if (n === "youtube") return youtubeRefresh(env, refresh);
  if (n === "reddit") return redditRefresh(env, refresh);
  if (n === "pinterest") return pinterestRefresh(env, refresh);
  if (n === "gbp") return gbpRefresh(env, refresh);
  return { error: "no refresh", reconnect: true };
}

/** A stored account's tokens revoked at the network, where it allows (best effort). */
export async function revokeMore(env: Env, companyId: string, n: MoreNetwork, sealed: { token_enc: string; refresh_enc: string | null; owner_id?: string | null }, keep?: Tokens): Promise<void> {
  if (!moreAvailable(env, n)) return;
  if (n === "reddit") return revokeReddit(env, companyId, sealed, keep);
  if (n === "youtube") return revokeYouTube(env, companyId, sealed);
}
/** Tokens given that won't be stored: Reddit's revoked (each on its own);
 *  not Google's, YouTube's or Business Profile's (it would end the grant of
 *  that Google account, maybe connected to another company here). */
export async function revokeMoreUnstored(env: Env, n: MoreNetwork, tokens: Tokens): Promise<void> {
  if (n === "reddit" && moreAvailable(env, n)) await revokeTokens(env, [tokens.refresh, tokens.access]);
}

// ---------- Posting ----------

export async function moreTooLong(n: MoreNetwork, text: string, payload: Record<string, unknown>): Promise<string | null> {
  const missing = moreMissing(n, payload);
  if (missing) return missing;
  if (n === "youtube") return youtubeTooLong(text, payload);
  if (n === "reddit") return redditTooLong(text, payload);
  if (n === "pinterest") return pinterestTooLong(text, payload);
  if (n === "telegram") return telegramTooLong(text, payload);
  if (n === "gbp") return gbpTooLong(text, payload);
  return discordTooLong(text, payload);
}

/** Before anything is posted (on any network of the card) and before a
 *  platform slot is taken: what keeps the card off this network (text,
 *  settings, the media's kind and size), or null. */
export async function morePostProblem(env: Env, companyId: string, n: MoreNetwork, text: string, payload: Record<string, unknown>, docs?: DocLookup): Promise<string | null> {
  const long = await moreTooLong(n, text, payload);
  if (long) return long;
  if (n === "pinterest") {
    // A video: social-video.ts planVideo looked at it
    const f = await openMedia(env, companyId, mediaOf(payload)[0], docs);
    if (!("error" in f) && isVideoType(f.type)) return null;
    const img = await pinterestImage(env, companyId, payload, docs);
    return "error" in img ? img.error : null;
  }
  if (n === "youtube") {
    const v = await openMedia(env, companyId, String(payload.video || ""), docs);
    return "error" in v ? `payload.video: ${v.error}` : isVideoType(v.type) ? null : "YouTube here takes MP4, MOV or WebM videos: payload.video is another kind of file.";
  }
  if (n === "gbp") return gbpPostProblem(env, companyId, text, payload, docs);
  if ((n === "telegram" || n === "discord") && mediaOf(payload).length) {
    const f = await openMedia(env, companyId, mediaOf(payload)[0], docs);
    if ("error" in f) return `payload.media: ${f.error}`;
    return n === "telegram" ? telegramMediaProblem(f) : discordMediaProblem(f);
  }
  return null;
}

/** Post on one of these networks (social.ts publishPost has checked the
 *  account and the company's daily limit). token(force): social.ts's access
 *  token, renewed when it ran out (force: renewed now, after a 401). */
export async function publishMore(
  env: Env,
  row: AccountRow,
  text: string,
  payload: Record<string, unknown>,
  token: (force?: boolean) => Promise<string | { error: string }>,
  docs?: DocLookup
): Promise<Posted> {
  const n = row.network as MoreNetwork;
  const long = await moreTooLong(n, text, payload);
  if (long) return { error: long };
  if (n === "youtube") {
    // The video checked first, so a bad file never takes one of the
    // platform's uploads (YouTube's Video Uploads quota, shared by every company)
    // The company the post is for (usedIn): a person's own account has "user:<id>" as company_id, no company's files
    const bad = await morePostProblem(env, usedIn(row), n, text, payload, docs);
    if (bad) return { error: bad };
    // (taken when a big one started ahead of the post: sendYouTubeVideo)
    if (!sentVideo(payload)?.session && !(await reserveDailyCap(env.DB, "youtube_upload"))) return { error: YOUTUBE_PAUSED };
    return publishYouTube(env, row, text, payload, token, docs);
  }
  if (n === "reddit") return publishReddit(env, row, text, payload, token);
  if (n === "pinterest") return publishPinterest(env, row, text, payload, token, docs);
  if (n === "telegram") return publishTelegram(env, row, text, payload, docs);
  if (n === "gbp") return publishGbp(env, row, text, payload, token, docs);
  return publishDiscord(env, row, text, payload, docs);
}

/** The videos each takes (Reddit's and Google Business Profile's posts: none) */
const MORE_VIDEO: Partial<Record<MoreNetwork, () => VideoRoute>> = {
  youtube: youtubeVideo,
  pinterest: pinterestVideo,
  telegram: () => ({ limits: telegramVideo }),
  discord: () => ({ limits: discordVideo })
};

/** Posting on each of them (post-adapters.ts): no thread, no first comment */
export const morePosts = (): PostAdapter[] =>
  MORE_NETWORKS.map((network) => ({
    network,
    video: MORE_VIDEO[network]?.(),
    problem: async (c) => {
      const id = await c.companyId();
      return id ? morePostProblem(c.env, id, network, c.text, c.payload, c.docs) : null;
    },
    publish: (env, row, text, payload, docs) => publishMore(env, row, text, payload, (force) => accessToken(env, row, force), docs)
  }));

/** Delete a post at one of these networks where it can be done from here
 *  (Google Business Profile's updates); null: not here. */
export async function deleteMore(env: Env, row: AccountRow, refs: string[], token: (force?: boolean) => Promise<string | { error: string }>): Promise<{ ok: true } | { error: string } | null> {
  if (row.network === "gbp") return deleteGbpPost(env, row, refs, token);
  return null;
}

// ---------- The tools' words ----------

/** What listSocialAccounts shows of an account. */
export function moreProfileOf(n: MoreNetwork, row: Pick<AccountRow, "handle" | "account_id" | "pds">): { handle: string | null; profileUrl: string | null } {
  if (n === "youtube") return youtubeProfileOf(row);
  if (n === "reddit") return redditProfileOf(row);
  if (n === "pinterest") return pinterestProfileOf(row);
  if (n === "telegram") return telegramProfileOf(row);
  if (n === "gbp") return gbpProfileOf(row);
  return { handle: null, profileUrl: null };
}

/** listSocialAccounts: what to ask the founder before a post card there. */
export const MORE_ASK: Partial<Record<MoreNetwork, string>> = {
  youtube:
    'Before a YouTube post card (payload.video, a company file): ask the founder who can see it, public, unlisted or private (youtube.privacyStatus; never choose it for them, there is no default), the title (youtube.title, 100 characters) and, if they say, whether it is made for kids (youtube.madeForKids). Show them the video (a link from listFiles with its path). A vertical video under a minute goes up as a Short.',
  reddit:
    "Before a Reddit post card: the founder names the subreddit (reddit.subreddit) and reads its rules (https://www.reddit.com/r/<name>/about/rules); many ban self-promotion or AI-written posts, so never pick one for them. Without a subreddit Reddit can't post it. A link post with the card's link, else a text post (reddit.kind).",
  pinterest: "A Pinterest post card needs one JPEG or PNG image, or one video (payload.media); the Pin links to the card's link and goes on the board the founder picked when connecting (connect again for another board).",
  telegram: "A Telegram post card posts its text (4,096 characters), or one image or video with a caption (1,024), in the channel, from the founder's bot.",
  discord: "A Discord post card posts its text (2,000 characters, mentions never ping), with one image or video when it has media, through the channel's webhook.",
  gbp: "A Google Business Profile post card is an update on the profile: its text (1,500 characters, no phone numbers: Google rejects them), one JPEG or PNG photo (payload.media, optional) and the card's link as a Learn more button. Reviews come into the inbox; a reply goes out only after the founder approves it (no offers, discounts or incentives in replies: Google's policy)."
};

/** connectSocial's words: how the founder connects */
export const MORE_CONNECT_HOW: Record<MoreNetwork, string> = {
  youtube: "sign in with the Google account of the company's YouTube channel and allow uploading videos",
  reddit: "sign in at Reddit and allow submitting posts",
  pinterest: "sign in at Pinterest, allow creating Pins and pick the board",
  telegram:
    "paste their bot's token and the channel: they make a bot with @BotFather (/newbot), add it to the channel as an admin with Post messages on, then paste the token and the channel's @name on the page",
  discord: "paste the channel's webhook URL: in Discord, the channel's settings → Integrations → Webhooks → New Webhook → Copy Webhook URL",
  gbp: "sign in with the Google account that manages the business on Google (Business Profile) and allow managing it. With several locations they come back to this chat: connectSocial pick lists them and connects the one the founder names. A listing that isn't on Google yet, or isn't verified, is made and verified at business.google.com or in Google's own app first"
};
/** connectSocial, a network not on yet: what the founder has meanwhile */
export const MORE_MEANWHILE: Record<MoreNetwork, string> = {
  youtube: "a link to YouTube's upload page",
  reddit: "a link that opens Reddit with the post filled in",
  pinterest: "a link that opens Pinterest's Pin builder",
  telegram: "a share link",
  discord: "the text to paste",
  gbp: "the text to paste in the profile's Add update (business.google.com)"
};
export const MORE_DISCONNECT_NOTE: Record<MoreNetwork, string> = {
  youtube:
    "Disconnected; Google was asked to revoke the access (unless another company here uses the same channel). A grant that wasn't revoked stays at Google until removed there: myaccount.google.com → Security → Third-party connections.",
  reddit: "Disconnected; Reddit was asked to revoke the access.",
  pinterest: "Disconnected. Pinterest has no way for us to revoke the access: the founder can remove the app in Pinterest: Settings → Security and logins → Apps.",
  telegram: "Disconnected: the bot's token is deleted here. The founder can revoke it in @BotFather (/revoke) or remove the bot from the channel.",
  discord: "Disconnected: the webhook is deleted here. The founder can delete it in Discord: the channel's settings → Integrations → Webhooks.",
  gbp: "Disconnected: the tokens are deleted here. Google keeps the access (the same Google account may manage other locations connected here) until the founder removes it: myaccount.google.com → Security → Third-party connections."
};
