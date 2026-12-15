// A post card's confirm page (stripe-approval-link.ts): what the founder
// approves, exactly as it goes out. Without a posting rule that covers it
// (post-rule.ts), the model's decideApproval approve on a post gives the
// founder this page's link; their click there, or their yes in the chat
// (confirm-in-chat.ts reads and presses the same page), posts it. The form
// carries the post's hash (cards.ts postContentHash): a card edited after
// the page was read isn't posted (postSeenHash: its media's
// fingerprints too, made in the company's object: mcpPostSeen). The media
// links expire, so they are marked data-volatile: confirm-in-chat.ts leaves
// them out of the words it compares (the hash in the form covers them).
import { TIKTOK_PRIVACY_LABEL, channelNetwork, networksOf, postContentHash, postSchedule, tiktokConsent, tiktokSettingsOf, type Card, type PostPublisher } from "../../platform/cards";
import { moreRows, postsFromAccount } from "./post-settings";
import { connectedChannels, NETWORK_LABEL, type SocialNetwork } from "./social";
import { mediaLink } from "./social-meta";
import { sha256Hex } from "../../platform/encode";
import { escapeHtml, type Env } from "../../platform/types";
import { consentPage } from "../../mcp/pages/mcp-consent";

export interface PostApprovalView {
  companyName: string;
  /** Where approving posts it, as each account reads ("LinkedIn (Anna)") */
  postsOn: string[];
  /** On the card, but not posted from here (no account, posted already) */
  notFromHere: string[];
  /** Nothing posts from here, nothing did: approving marks it as posted */
  markOnly: boolean;
  /** When (null: at once) */
  when: string | null;
  text: string;
  thread: string[];
  firstComment: string | null;
  link: string | null;
  title: string | null;
  media: { name: string; url: string | null }[];
  /** Per network: TikTok's, YouTube's and Reddit's settings */
  settings: [string, string][];
  /** TikTok's consent line, said before the click */
  consent: string | null;
  /** The post's hash as shown */
  seen: string;
}

const label = (ch: string, labels: Record<string, string>) => {
  if (labels[ch]) return labels[ch];
  const n = channelNetwork(ch) || ch;
  const base = NETWORK_LABEL[n as SocialNetwork] || ({ reddit: "Reddit", facebook: "Facebook" } as Record<string, string>)[n] || n;
  return n === ch ? base : `${base} (${ch})`;
};

/** A post card as its confirm page shows it, as a hash: what it says
 *  (cards.ts postContentHash) and its media's own fingerprints (an image
 *  replaced under the same path counts), never a link (those expire). */
export async function postSeenHash(payload: Record<string, unknown>, publisher?: Pick<PostPublisher, "mediaFingerprint">): Promise<string> {
  const media = publisher?.mediaFingerprint ? await publisher.mediaFingerprint(payload).catch((e) => ({ error: String((e as Error)?.message || e) })) : {};
  return (await sha256Hex(JSON.stringify([await postContentHash(payload), media]))).slice(0, 32);
}

/** A post as its confirm page shows it (company-do.ts mcpPostSeen): its
 *  words and its media's fingerprints (postSeenHash), or null. */
export async function postSeenOf(sql: any, publisher: Parameters<typeof postSeenHash>[1], id: string): Promise<string | null> {
  const row = [...sql.exec("SELECT kind, payload FROM card WHERE id = ?", id)][0] as { kind?: string; payload?: string } | undefined;
  if (row?.kind !== "post") return null;
  let payload: Record<string, unknown> = {};
  try {
    payload = JSON.parse(row.payload || "{}");
  } catch {}
  return postSeenHash(payload, publisher);
}

const MEDIA_TTL_MS = 15 * 60_000;

/** Where approving a post card posts it now (as mcp-apps.ts cardView), and
 *  whether it only marks it as posted. */
export async function postTargets(env: Env, companyId: string, card: Pick<Card, "payload">): Promise<{ postsTo: string[]; posted: string[]; labels: Record<string, string>; markOnly: boolean }> {
  const p = (card.payload || {}) as Record<string, any>;
  const channels: string[] = Array.isArray(p.channels) ? p.channels.map(String) : [];
  const posted = p._posted && typeof p._posted === "object" ? Object.keys(p._posted) : [];
  const unfinished = (ch: string) => !!(p._errors && typeof p._errors === "object" && p._errors[ch]);
  const conn = await connectedChannels(env, companyId);
  const postsTo = channels.filter((ch) => conn.channels.includes(ch) && (!posted.includes(ch) || unfinished(ch)) && postsFromAccount(channelNetwork(ch) || ch, p));
  return { postsTo, posted, labels: conn.labels, markOnly: !postsTo.length && !posted.length };
}

export async function postApprovalView(env: Env, company: { id: string; name: string }, card: Card, origin: string, seen: string): Promise<PostApprovalView> {
  const p = (card.payload || {}) as Record<string, any>;
  const channels: string[] = Array.isArray(p.channels) ? p.channels.map(String) : [];
  const { postsTo, posted, labels, markOnly } = await postTargets(env, company.id, card);
  const conn = { labels };
  const nets: string[] = networksOf(channels);
  const tiktok = networksOf(postsTo).includes("tiktok") ? tiktokSettingsOf(p.tiktok) : null;
  const when = postSchedule(p);
  const paths = [p.video, ...(Array.isArray(p.media) ? p.media : [])].filter((x) => typeof x === "string" && x).map((x: string) => x.replace(/^\/+/, ""));
  const media = await Promise.all(
    [...new Set(paths)].slice(0, 10).map(async (path) => ({
      name: path.split("/").pop() || path,
      url: env.BETTER_AUTH_SECRET && /\.(mp4|mov|jpe?g|png|gif)$/i.test(path) ? await mediaLink(env, company.id, { path, kind: /\.(mp4|mov)$/i.test(path) ? "file" : "any" }, { origin, ttlMs: MEDIA_TTL_MS }).catch(() => null) : null
    }))
  );
  return {
    companyName: company.name,
    postsOn: postsTo.map((ch) => label(ch, conn.labels)),
    markOnly,
    notFromHere: channels.filter((ch) => !postsTo.includes(ch)).map((ch) => `${label(ch, conn.labels)}${posted.includes(ch) ? " (posted already)" : " (no account connected: by hand)"}`),
    when: when ? `${when.label}${when.zoneKnown ? "" : " (UTC)"}` : null,
    text: String(p.text || ""),
    thread: Array.isArray(p.thread) ? p.thread.map(String) : [],
    firstComment: p.firstComment ? String(p.firstComment) : null,
    link: typeof p.link === "string" && p.link ? p.link : null,
    title: typeof p.title === "string" && p.title ? p.title : null,
    media,
    settings: [
      ...(tiktok
        ? ([
            [
              "TikTok",
              [
                `who can see it: ${tiktok.privacy_level ? TIKTOK_PRIVACY_LABEL[tiktok.privacy_level] : "not chosen"}`,
                `comments ${tiktok.allow_comment ? "on" : "off"}, duets ${tiktok.allow_duet ? "on" : "off"}, stitches ${tiktok.allow_stitch ? "on" : "off"}`,
                tiktok.brand_content ? "paid partnership (labeled Paid partnership)" : tiktok.brand_organic ? "promotes your own business (labeled Promotional content)" : "not promotional",
                ...(tiktok.is_aigc ? ["labeled AI-generated"] : [])
              ].join("; ")
            ]
          ] as [string, string][])
        : []),
      ...moreRows(p, nets)
    ],
    consent: tiktok ? tiktokConsent(tiktok) : null,
    seen
  };
}

/** A post card's confirm page (post-approval.ts): the post exactly as it
 *  goes out, Post (or Schedule) and Reject. seen goes back with the click. */
export function postApprovalPageHTML(v: PostApprovalView, action: string): string {
  const row = (k: string, val: string) => `<li><strong>${escapeHtml(k)}:</strong> ${escapeHtml(val)}</li>`;
  const verb = v.markOnly ? "Mark as posted" : v.when ? "Schedule" : "Post";
  const lines = [
    row("Posts on", v.postsOn.join(", ") || "nothing from here (no account connected): you post it yourself, then mark it"),
    ...(v.notFromHere.length ? [row("Not from here", v.notFromHere.join(", "))] : []),
    row("When", v.when || "at once"),
    ...(v.title ? [row("Title", v.title)] : []),
    ...(v.link ? [row("Link", v.link)] : []),
    ...v.settings.map(([k, val]) => row(k, val))
  ];
  const media = v.media.map((m) => (m.url ? `<li><a data-volatile href="${escapeHtml(m.url)}" target="_blank" rel="noopener">${escapeHtml(m.name)}</a></li>` : `<li>${escapeHtml(m.name)}</li>`)).join("");
  return consentPage(
    v.markOnly ? "Mark this post as posted?" : `${verb} this post?`,
    `<h1>${v.markOnly ? "Mark this post as posted" : `${verb} this post`} for ${escapeHtml(v.companyName)}?</h1>
<p class="muted">${v.markOnly ? "Your agent wrote it. Nothing is posted from here." : `Your agent wrote it. Nothing goes out until you click ${verb}.`}</p>
<ul class="gone">${lines.join("")}</ul>
<p class="can">The post:</p>
<div class="box" style="white-space:pre-wrap">${escapeHtml(v.text)}</div>
${v.thread.map((t, i) => `<p class="can">${i + 2}/</p>\n<div class="box" style="white-space:pre-wrap">${escapeHtml(t)}</div>`).join("\n")}
${v.firstComment ? `<p class="can">First comment:</p>\n<div class="box" style="white-space:pre-wrap">${escapeHtml(v.firstComment)}</div>` : ""}
${media ? `<p class="can">With:</p>\n<ul class="gone">${media}</ul>` : ""}
${v.consent ? `<p class="muted">${escapeHtml(v.consent)}</p>` : ""}
<form method="post" action="${escapeHtml(action)}">
<input type="hidden" name="seen" value="${escapeHtml(v.seen)}">
<div class="actions"><button type="submit" name="decision" value="approve" class="primary">${verb}</button><button type="submit" name="decision" value="reject">Reject</button></div>
</form>`
  );
}

/** The posting rule's confirm page (post-rule.ts): what allowing it lets
 *  the owner's AI do, Allow and Refuse. */
export function postRuleApprovalPageHTML(v: { companyName: string; allows: string }, action: string): string {
  return consentPage(
    "Let your AI approve its own posts",
    `<h1>Let your AI approve its own posts?</h1>
<p class="muted">Your agent asked for it, for ${escapeHtml(v.companyName)}.</p>
<div class="box">Allow means ${escapeHtml(v.allows)}. Without it, each post waits for your own approval.</div>
<form method="post" action="${escapeHtml(action)}">
<div class="actions"><button type="submit" name="decision" value="approve" class="primary">Allow</button><button type="submit" name="decision" value="reject">Refuse</button></div>
</form>`
  );
}
