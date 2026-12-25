// A post card's settings for YouTube, Reddit and Pinterest (social-more.ts
// posts them): what proposeCard and decideCard take (cards.ts keeps them in
// the payload), what a card for them needs, the approvals view's lines and
// the links for posting by hand. Imported by cards.ts and mcp-apps.ts, so
// nothing here imports social.ts.
//
// - YouTube: the card's video (payload.video, a company file) with
//   youtube.privacyStatus, the founder's own choice (public, unlisted or
//   private: no default, as with TikTok), a title (youtube.title, else
//   payload.title, else the text's first line) and madeForKids when the
//   founder said it.
// - Reddit: posts from the account only to the subreddit the founder named
//   (reddit.subreddit); without one Reddit stays a link the founder posts by
//   hand. A link post when the card has a link, else a text post
//   (reddit.kind overrides). The founder reads the subreddit's rules: many
//   ban self-promotion or AI-written posts.
// - Pinterest: an image (the card's first media) on the board picked when
//   connecting, the card's link on the Pin.
// - Telegram and Discord need nothing more than the text (and one image or
//   video when the card has media); Google Business Profile the text and at
//   most one photo (social-gbp.ts).

export const YOUTUBE_PRIVACY = ["public", "unlisted", "private"] as const;
export type YouTubePrivacy = (typeof YOUTUBE_PRIVACY)[number];
export const YOUTUBE_PRIVACY_LABEL: Record<YouTubePrivacy, string> = { public: "Public", unlisted: "Unlisted (only people with the link)", private: "Private (only the channel)" };
export interface YouTubeSettings {
  privacyStatus?: YouTubePrivacy;
  title?: string;
  madeForKids?: boolean;
}
export interface RedditSettings {
  subreddit?: string;
  kind?: "link" | "self";
}
/** The networks only posted to when the card names them */
export const NAMED_ONLY = ["youtube", "pinterest", "telegram", "discord", "gbp"];
/** The payload keys of these settings (decideCard takes them too) */
export const MORE_SETTING_KEYS = ["youtube", "reddit"] as const;

const obj = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

export function youtubeSettingsOf(v: unknown): YouTubeSettings {
  const o = obj(v);
  const level = String(o.privacyStatus ?? "");
  const title = typeof o.title === "string" ? o.title.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 200) : "";
  return {
    ...((YOUTUBE_PRIVACY as readonly string[]).includes(level) ? { privacyStatus: level as YouTubePrivacy } : {}),
    ...(title ? { title } : {}),
    ...(typeof o.madeForKids === "boolean" ? { madeForKids: o.madeForKids } : {})
  };
}

/** A subreddit as typed (r/SaaS, /r/SaaS, SaaS): its name, or null. */
export function subredditOf(v: unknown): string | null {
  const s = String(v ?? "")
    .trim()
    .replace(/^(https?:\/\/(www\.|old\.)?reddit\.com)?\/?r\//i, "")
    .replace(/\/+$/, "");
  return /^[A-Za-z0-9][A-Za-z0-9_]{1,20}$/.test(s) ? s : null;
}
export function redditSettingsOf(v: unknown): RedditSettings {
  const o = obj(v);
  const sr = subredditOf(o.subreddit);
  const kind = o.kind === "link" || o.kind === "self" ? o.kind : undefined;
  return { ...(sr ? { subreddit: sr } : {}), ...(kind ? { kind } : {}) };
}

/** A post card's settings for these networks, cleaned (normalizePayload),
 *  or why the card can't be made. */
export function morePostSettings(p: Record<string, unknown>, channels: readonly string[], has: { video: string; media: string[] }): { settings: Record<string, unknown> } | { error: string } {
  const settings: Record<string, unknown> = {};
  if (channels.includes("youtube")) {
    if (!has.video) return { error: "A post on youtube needs payload.video: the path of a company file (listFiles), an MP4, MOV or WebM." };
    settings.youtube = youtubeSettingsOf(p.youtube);
  }
  if (channels.includes("pinterest") && !has.media.length && !has.video) return { error: "A post on pinterest needs an image or a video: payload.media (listFiles, or an uploaded image)." };
  if (channels.includes("reddit")) {
    const r = redditSettingsOf(p.reddit);
    const typed = obj(p.reddit).subreddit;
    if (typed !== undefined && typed !== null && typed !== "" && !r.subreddit) return { error: 'reddit.subreddit is a subreddit\'s name, e.g. "SaaS" (the founder picks it).' };
    if (Object.keys(r).length) settings.reddit = r;
  }
  return { settings };
}

/** Whether approving posts this channel from the account (Reddit: only
 *  with the founder's subreddit; else it stays a link). */
export function postsFromAccount(channel: string, payload: Record<string, unknown>): boolean {
  if (channel === "reddit") return !!redditSettingsOf(payload.reddit).subreddit;
  return true;
}

/** What a card still needs before it can go on this network, or null. */
export function moreMissing(channel: string, payload: Record<string, unknown>): string | null {
  if (channel === "youtube") {
    if (!payload.video) return "A YouTube post needs a video: payload.video, the path of a company file (listFiles).";
    if (!youtubeSettingsOf(payload.youtube).privacyStatus) {
      return 'YouTube needs the founder\'s choice of who can see it (there is no default): ask them, then decideApproval with youtube.privacyStatus "public", "unlisted" or "private".';
    }
  }
  return null;
}

/** The approvals view: one line per network's settings (details), and the short form. */
export function moreRows(p: Record<string, unknown>, channels: readonly string[]): [string, string][] {
  const rows: [string, string][] = [];
  if (channels.includes("youtube")) {
    const y = youtubeSettingsOf(p.youtube);
    rows.push([
      "YouTube",
      [
        `who can see it: ${y.privacyStatus ? YOUTUBE_PRIVACY_LABEL[y.privacyStatus] : "not chosen yet (the founder chooses; there is no default)"}`,
        ...(y.title ? [`title: ${y.title}`] : []),
        ...(y.madeForKids !== undefined ? [y.madeForKids ? "made for kids" : "not made for kids"] : [])
      ].join("; ")
    ]);
  }
  if (channels.includes("reddit")) {
    const r = redditSettingsOf(p.reddit);
    rows.push([
      "Reddit",
      r.subreddit
        ? `r/${r.subreddit}, ${(r.kind || (p.link ? "link" : "self")) === "link" ? "link post" : "text post"}; its rules: https://www.reddit.com/r/${r.subreddit}/about/rules`
        : "no subreddit named: posted by hand with the link"
    ]);
  }
  return rows;
}
export function moreShort(p: Record<string, unknown>, channels: readonly string[]): string | null {
  const parts: string[] = [];
  if (channels.includes("youtube")) {
    const y = youtubeSettingsOf(p.youtube);
    parts.push(`YouTube: ${y.privacyStatus ? y.privacyStatus : "audience not chosen"}`);
  }
  if (channels.includes("reddit")) {
    const r = redditSettingsOf(p.reddit);
    if (r.subreddit) parts.push(`r/${r.subreddit}`);
  }
  return parts.length ? parts.join(" · ") : null;
}
/** Why approving can't post yet, short (the view's hold line), or null. */
export function moreHold(p: Record<string, unknown>, postsTo: readonly string[]): string | null {
  if (postsTo.includes("youtube")) {
    if (!p.video) return "YouTube needs a video.";
    if (!youtubeSettingsOf(p.youtube).privacyStatus) return "Who can see it on YouTube? Say it in the chat first.";
  }
  return null;
}
/** The view's line by the Post button for these networks, or "". */
export function moreNote(p: Record<string, unknown>, postsTo: readonly string[]): string {
  const r = redditSettingsOf(p.reddit);
  return postsTo.includes("reddit") && r.subreddit ? ` Reddit: r/${r.subreddit}; the founder follows its rules (many ban self-promotion or AI-written posts).` : "";
}

/** A link for posting by hand (no account connected), or null. */
export function moreShareLink(channel: string, full: string, link: string): { label: string; url: string } | null {
  const enc = encodeURIComponent;
  if (channel === "youtube") return { label: "YouTube (upload the video)", url: "https://www.youtube.com/upload" };
  if (channel === "pinterest") return { label: "Pinterest", url: `https://www.pinterest.com/pin-builder/?${link ? `url=${enc(link)}&` : ""}description=${enc(full.slice(0, 500))}` };
  if (channel === "telegram") return { label: "Telegram", url: link ? `https://t.me/share/url?url=${enc(link)}&text=${enc(full)}` : `https://t.me/share/url?url=${enc(full)}` };
  return null;
}
