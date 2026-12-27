// A post card's confirm page (stripe-approval-link.ts): what the founder
// approves, exactly as it goes out. Without a posting rule that covers it
// (post-rule.ts), the model's decideApproval approve on a post gives the
// founder this page's link; their click there, or their yes in the chat
// (confirm-in-chat.ts reads and presses the same page), posts it. The form
// carries the post's hash: a card edited after the page was read isn't
// posted (postSeen: its media's
// fingerprints too, made in the company's object: mcpPostSeen). The media
// links expire, so they are marked data-volatile: confirm-in-chat.ts leaves
// them out of the words it compares (the hash in the form covers them).
import { TIKTOK_PRIVACY_LABEL, channelNetwork, networksOf, postContentHash, postPaths, postSchedule, threadFiles, threadOf, tiktokConsent, tiktokSettingsOf, type Card, type PostPublisher } from "../../platform/cards";
import { afterParent, withParents } from "./post-parent";
import { parentHold, parentRows } from "./post-parent-view";
import { moreRows, postsFromAccount } from "./post-settings";
import { accountLabel, accountPerson, channelAccount, cleanLabel, connectedChannels, NETWORK_LABEL, type SocialNetwork } from "./social";
import { unipileByChannel } from "./unipile";
import { mediaLink } from "./social-meta";
import { xShortNote } from "./x-costs";
import { isX, xCardCost, xCostLine } from "./x-price";
import { b64url, sha256Hex } from "../../platform/encode";
import { CLAIM_MS } from "../../platform/confirmations";
import { escapeHtml, type Env } from "../../platform/types";
import { consentPage } from "../../mcp/pages/mcp-consent";
import { NETWORK_LOGOS, tile } from "../../platform/pages/site-kit";

export interface PostApprovalView {
  /** Why nobody can approve it as it is (its planned time passed): no Post button */
  hold: string | null;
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
  thread: { text: string; media: { name: string; url: string | null }[] }[];
  /** The posts it answers and quotes (post-parent.ts parentRows) */
  parents: { label: string; where: string; text: string }[];
  firstComment: string | null;
  link: string | null;
  title: string | null;
  media: { name: string; url: string | null }[];
  /** What it costs (X: x-price.ts xCostLine), or null */
  costs: string | null;
  /** Per network: TikTok's, YouTube's and Reddit's settings */
  settings: [string, string][];
  /** TikTok's consent line, said before the click */
  consent: string | null;
  /** The post's hash as shown */
  seen: string;
  /** Where it goes as shown (postTargets to) */
  to: string;
  /** What the card says of an earlier try (it failed, was interrupted) */
  note: string | null;
  /** The networks of postsOn (all of the card's when nothing posts from here), for their logos */
  nets?: string[];
}

const label = (ch: string, labels: Record<string, string>) => {
  if (labels[ch]) return labels[ch];
  const n = channelNetwork(ch) || ch;
  const base = NETWORK_LABEL[n as SocialNetwork] || ({ reddit: "Reddit", facebook: "Facebook" } as Record<string, string>)[n] || n;
  return n === ch ? base : `${base} (${ch})`;
};

export interface PostSeen {
  /** Its words (cards.ts postContentHash) and its media's fingerprints, as one hash */
  seen: string;
  media: Record<string, string>;
}
/** A post card as its confirm page shows it: the hash its form carries and
 *  its media's fingerprints (an image replaced under the same path counts;
 *  never a link, those expire). Media that can't be read: the error, never
 *  a hash, so it matches nothing. */
export async function postSeen(payload: Record<string, unknown>, publisher?: Pick<PostPublisher, "mediaFingerprint">): Promise<PostSeen | { error: string }> {
  const media = publisher?.mediaFingerprint ? await publisher.mediaFingerprint(payload).catch(() => ({ error: "Its media can't be read now. Try again in a minute." })) : {};
  if ("error" in media) return { error: String(media.error) };
  return { seen: (await sha256Hex(JSON.stringify([await postContentHash(payload), Object.entries(media).sort()]))).slice(0, 32), media };
}

/** The waiting post and what its page shows of it, from one read of the
 *  card (company-do.ts mcpPostSeen); null: it isn't waiting. */
export async function postSeenOf(sql: any, publisher: Parameters<typeof postSeen>[1], id: string): Promise<{ card: Pick<Card, "payload" | "proposed_by"> & { result?: string | null; hold?: string }; shown: PostSeen | { error: string } } | null> {
  const row = [...sql.exec("SELECT payload, proposed_by, result FROM card WHERE id = ? AND kind = 'post' AND status = 'pending'", id)][0] as { payload?: string; proposed_by?: string | null; result?: string | null } | undefined;
  if (!row) return null;
  // What it answers or quotes, as that post is now
  const payload = withParents(sql, JSON.parse(row.payload || "{}") as Record<string, unknown>);
  const hold = parentHold(sql, payload);
  return { card: { payload, proposed_by: row.proposed_by || null, result: row.result || null, ...(hold ? { hold } : {}) }, shown: await postSeen(payload, publisher) };
}

/** The company's waiting posts, as /approvals lists them (confirmations.ts
 *  kind "post"): a new one is added, one that went out, was rejected or
 *  scheduled leaves, one that failed comes back. One claimed just now is on
 *  its way to its card, which still says pending: left alone (CLAIM_MS).
 *  Claimed longer ago without a result, its request was cut off: listed again
 *  when its card waits, else what the card says came of it. Run by the
 *  company's object after its cards change (company-do.ts). No end:
 *  expires_at is far away. */
export async function postsWaiting(db: D1Database, companyId: string, sql: any): Promise<void> {
  const cut = Date.now() - CLAIM_MS;
  const { results } = await db
    .prepare(`SELECT card_id, status FROM confirmation WHERE company_id = ?1 AND card_id IS NOT NULL AND kind = 'post' AND (status = 'pending' OR (status IN ('approved', 'declined') AND result IS NULL AND decided_at < ?2))`)
    .bind(companyId, cut)
    .all<{ card_id: string; status: string }>();
  const listed = new Set((results ?? []).filter((r) => r.status === "pending").map((r) => r.card_id));
  // Read after the list, so an answer meanwhile counts
  const cards = [...sql.exec("SELECT id, created_at FROM card WHERE kind = 'post' AND status = 'pending'")] as { id: string; created_at: string }[];
  const waiting = new Set(cards.map((c) => c.id));
  const add = db.prepare(
    `INSERT INTO confirmation (id, user_id, company_id, kind, card_id, status, created_at, expires_at)
       SELECT ?1, '', c.id, 'post', ?3, 'pending', ?4, ${Number.MAX_SAFE_INTEGER} FROM "company" c WHERE c.id = ?2
     ON CONFLICT (company_id, card_id) WHERE card_id IS NOT NULL DO UPDATE SET status = 'pending', decided_at = NULL, result = NULL
       WHERE confirmation.status = 'done' OR (confirmation.status != 'pending' AND (confirmation.result IS NOT NULL OR confirmation.decided_at < ?5))`
  );
  const close = db.prepare(`UPDATE confirmation SET status = 'done', decided_at = ? WHERE company_id = ? AND card_id = ? AND kind = 'post' AND status = 'pending'`);
  const settle = db.prepare(`UPDATE confirmation SET status = ?, result = ? WHERE company_id = ? AND card_id = ? AND kind = 'post' AND status IN ('approved', 'declined') AND result IS NULL`);
  const cameOf = (id: string) => {
    const c = [...sql.exec("SELECT status, result FROM card WHERE id = ?", id)][0] as { status: string; result: string | null } | undefined;
    if (c?.status === "pending" || c?.status === "sending") return [];
    if (!c) return [settle.bind("done", null, companyId, id)];
    return [c.status === "rejected" ? settle.bind("declined", "declined", companyId, id) : settle.bind("approved", (c.result || (c.status === "scheduled" ? "Scheduled." : "Done.")).slice(0, 500), companyId, id)];
  };
  const run = [
    ...cards.filter((c) => !listed.has(c.id)).map((c) => add.bind("cf_" + b64url(crypto.getRandomValues(new Uint8Array(12))), companyId, c.id, Date.parse(c.created_at) || Date.now(), cut)),
    ...[...listed].filter((id) => !waiting.has(id)).map((id) => close.bind(Date.now(), companyId, id)),
    ...(results ?? []).filter((r) => r.status !== "pending").flatMap((r) => cameOf(r.card_id))
  ];
  if (run.length) await db.batch(run);
}

const MEDIA_TTL_MS = 15 * 60_000;
/** The page's link opens the very version its hash is of */
const linkedVersion = (path: string, print = "") => (print.startsWith("doc:") ? { path, kind: "doc" as const, etag: print } : { path, kind: "file" as const, ...(print.startsWith("etag:") ? { etag: print.slice(5) } : {}) });

/** Where approving a post card posts it now (as mcp-apps.ts cardView), and
 *  whether it only marks it as posted. to: the very accounts (the network's
 *  own id: another account can take over a key, social.ts saveAccount) and
 *  what an earlier try gave, as one hash: one connected, gone, replaced or
 *  become the default since the page was made posts nothing, and neither
 *  does a page from before a try that may have posted (approvalPage). */
export async function postTargets(env: Env, companyId: string, card: Pick<Card, "payload"> & { proposed_by?: string | null; result?: string | null }): Promise<{ postsTo: string[]; posted: string[]; labels: Record<string, string>; markOnly: boolean; to: string }> {
  const p = (card.payload || {}) as Record<string, any>;
  const channels: string[] = Array.isArray(p.channels) ? p.channels.map(String) : [];
  const posted = p._posted && typeof p._posted === "object" ? Object.keys(p._posted) : [];
  const unfinished = (ch: string) => !!(p._errors && typeof p._errors === "object" && p._errors[ch]);
  const conn = await connectedChannels(env, companyId, card.proposed_by);
  const postsTo = channels.filter((ch) => conn.channels.includes(ch) && (!posted.includes(ch) || unfinished(ch)) && postsFromAccount(channelNetwork(ch) || ch, p));
  const markOnly = !postsTo.length && !posted.length;
  const labels = { ...conn.labels };
  const accounts = await Promise.all(
    postsTo.map(async (ch) => {
      const row = await channelAccount(env.DB, companyId, ch, card.proposed_by);
      if (!row) {
        const u = await unipileByChannel(env.DB, companyId, ch);
        return [ch, u?.account_key ?? "", u?.unipile_id ?? "", u?.provider_user_id ?? ""];
      }
      // Named, also the default one: by its handle, else the name on the account
      const name = cleanLabel(row.name);
      if (row.handle) labels[ch] = accountLabel(row, false, true);
      else if (name && !accountPerson(row)) labels[ch] = `${NETWORK_LABEL[row.network] || row.network} (${name})`;
      return [ch, row.account_key, row.account_id, row.pds ?? ""];
    })
  );
  const to = (await sha256Hex(JSON.stringify([accounts, markOnly, card.result || ""]))).slice(0, 32);
  return { postsTo, posted, labels, markOnly, to };
}

/** For the agent that made a card: what approving it costs (X), said to the
 *  founder with it, and that the wallet can't pay it as it is now */
export async function postCostNote(env: Env | undefined, companyId: string, card: Pick<Card, "payload"> & { kind: string; proposed_by?: string | null }): Promise<{ costs?: string; costsNote?: string }> {
  const channels: unknown = card.payload?.channels;
  if (!env || card.kind !== "post" || !Array.isArray(channels) || !channels.some((c) => isX(String(c)))) return {};
  const { postsTo } = await postTargets(env, companyId, card);
  const costs = xCostLine(card.payload, postsTo);
  if (!costs) return {};
  const costsNote = await xShortNote(env, companyId, xCardCost(card.payload, postsTo.filter(isX)).micros);
  return { costs, ...(costsNote ? { costsNote } : {}) };
}

/** Its planned time passed while it waited (a link works a day, /approvals
 *  longer): approving is refused (cards.ts approvePost), so the page says so
 *  before the click. null: it can go out, or it is only marked as posted. */
export function timePassed(payload: unknown, postsTo: string[], now = Date.now()): string | null {
  const when = postsTo.length ? postSchedule(payload) : null;
  return when && Date.parse(when.at) <= now + 30_000 ? `Its time (${when.label}${when.zoneKnown ? "" : " UTC"}) has passed. Tell your agent a new time, or to post it now.` : null;
}

export async function postApprovalView(env: Env, company: { id: string; name: string }, card: Pick<Card, "payload"> & { proposed_by?: string | null; result?: string | null; hold?: string }, origin: string, { seen, media: prints }: PostSeen): Promise<PostApprovalView> {
  const p = (card.payload || {}) as Record<string, any>;
  const channels: string[] = Array.isArray(p.channels) ? p.channels.map(String) : [];
  const { postsTo, posted, labels, markOnly, to } = await postTargets(env, company.id, card);
  const conn = { labels };
  const nets: string[] = networksOf(channels);
  const tiktok = networksOf(postsTo).includes("tiktok") ? tiktokSettingsOf(p.tiktok) : null;
  const when = postSchedule(p);
  const shown = (paths: string[]) => Promise.all(
    paths.slice(0, 10).map(async (path) => ({
      name: path.split("/").pop() || path,
      url: env.BETTER_AUTH_SECRET && /\.(mp4|mov|jpe?g|png|gif)$/i.test(path) ? await mediaLink(env, company.id, linkedVersion(path, prints[path]), { origin, ttlMs: MEDIA_TTL_MS }).catch(() => null) : null
    }))
  );
  const media = await shown(postPaths({ ...p, thread: [] }));
  const files = threadFiles(p);
  return {
    companyName: company.name,
    hold: timePassed(p, postsTo) ?? card.hold ?? null,
    postsOn: postsTo.map((ch) => label(ch, conn.labels)),
    markOnly,
    notFromHere: channels.filter((ch) => !postsTo.includes(ch)).map((ch) => `${label(ch, conn.labels)}${posted.includes(ch) ? " (posted already)" : " (no account connected yet)"}`),
    when: when ? `${when.label}${when.zoneKnown ? "" : " (UTC)"}` : postsTo.length ? afterParent(p) : null,
    text: String(p.text || ""),
    thread: await Promise.all(threadOf(p).map(async (t, i) => ({ text: t.text, media: await shown(files[i]) }))),
    parents: parentRows(p),
    firstComment: p.firstComment ? String(p.firstComment) : null,
    link: typeof p.link === "string" && p.link ? p.link : null,
    title: typeof p.title === "string" && p.title ? p.title : null,
    media,
    costs: xCostLine(p, postsTo),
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
    seen,
    to,
    note: card.result || null,
    nets: networksOf(postsTo.length ? postsTo : channels)
  };
}

const verbOf = (v: PostApprovalView) => (v.markOnly ? "Mark as posted" : v.when ? "Schedule" : "Post");

/** "Post on X and Bluesky": the card's title in the list on /approvals */
export function postTitle(v: PostApprovalView): string {
  const on = [...new Set((v.nets ?? []).map((n) => label(n, {})))].join(", ").replace(/, ([^,]*)$/, " and $1");
  const where = on ? ` on ${on}` : "";
  return v.markOnly ? `Post${where}: no connected account can post it` : `${on ? verbOf(v) : "Post"}${where}`;
}

/** An image or a video as it goes out, with its name under it: the link's
 *  words (confirm-in-chat.ts reads those), and what is left to see when the
 *  file doesn't load. In the list the cards not shown load nothing. */
function mediaHTML(m: { name: string; url: string | null }, list: boolean): string {
  const name = escapeHtml(m.name);
  if (!m.url) return `<li>${name}</li>`;
  const url = escapeHtml(m.url);
  const link = (inner: string) => `<li><a data-volatile href="${url}" target="_blank" rel="noopener">${inner}<span class="cap">${name}</span></a></li>`;
  if (/\.(mp4|mov)$/i.test(m.name)) return `<li><video controls muted playsinline preload="${list ? "none" : "metadata"}" src="${url}#t=0.1" aria-label="${name}"></video><a data-volatile href="${url}" target="_blank" rel="noopener"><span class="cap">${name}</span></a></li>`;
  return link(`<img src="${url}" alt="" loading="lazy">`);
}

const NO = `<button type="submit" name="decision" value="reject" class="no" title="Reject">Reject</button>`;

/** The post exactly as it goes out, Post (or Schedule) and Reject: on its
 *  confirm page and in the list on /approvals. seen goes back with the
 *  click. notTheirs: why this person can't approve it (no Post then).
 *  extra: what the list adds to the form (approvals.ts). */
export function postPartHTML(v: PostApprovalView, action: string, notTheirs: string | null = null, extra: { fields?: string; later?: string } = {}): string {
  const hold = notTheirs ?? v.hold;
  const row = (k: string, val: string) => `<li><strong>${escapeHtml(k)}:</strong> ${escapeHtml(val)}</li>`;
  const verb = verbOf(v);
  const lines = [
    row("Posts on", v.postsOn.join(", ") || "nothing yet: no account connected (ask your AI to connect one). Posted already? Mark it"),
    ...(v.notFromHere.length ? [row("Not from here", v.notFromHere.join(", "))] : []),
    row("When", v.when || "at once"),
    ...(v.costs ? [row("Costs", v.costs)] : []),
    ...v.parents.map((r) => row(r.label, `${r.where}${r.text ? `: "${r.text}"` : ""}`)),
    ...(v.note ? [row("Last time", v.note)] : []),
    ...(v.title ? [row("Title", v.title)] : []),
    ...(v.link ? [row("Link", v.link)] : []),
    ...v.settings.map(([k, val]) => row(k, val))
  ];
  const files = (list: PostApprovalView["media"]) => list.map((m) => mediaHTML(m, extra.fields !== undefined)).join("");
  const media = files(v.media);
  const logos = (v.nets ?? []).map((n) => tile(NETWORK_LOGOS[n]?.logo ?? { mono: [label(n, {}).slice(0, 1), "#6b6a62"] })).join("");
  return `<div class="msg">${logos ? `<div class="nets" aria-hidden="true">${logos}</div>` : ""}<ul class="gone">${lines.join("")}</ul>
<p class="lbl">The post:</p>
<div class="said">${escapeHtml(v.text)}</div>
${v.thread.map((t, i) => `<p class="lbl">${i + 2}/</p>\n<div class="said">${escapeHtml(t.text)}</div>${t.media.length ? `\n<p class="lbl">With ${i + 2}/:</p>\n<ul class="gone with">${files(t.media)}</ul>` : ""}`).join("\n")}
${v.firstComment ? `<p class="fine" style="margin:12px 0 0">First comment:</p>\n<div class="said" style="border:0;margin:0;padding:2px 0 0">${escapeHtml(v.firstComment)}</div>` : ""}
${media ? `<p class="lbl">With:</p>\n<ul class="gone with">${media}</ul>` : ""}</div>
${v.consent ? `<p class="fine">${escapeHtml(v.consent)}</p>` : ""}
${hold ? `<p class="can">${escapeHtml(hold)}</p>` : ""}
<form method="post" action="${escapeHtml(action)}">
<input type="hidden" name="seen" value="${escapeHtml(v.seen)}">
<input type="hidden" name="to" value="${escapeHtml(v.to)}">${extra.fields ?? ""}
<div class="actions">${hold ? "" : `<button type="submit" name="decision" value="approve" class="primary">${verb}</button>`}${NO}${extra.later ?? ""}</div>
</form>`;
}

/** A post this person can't approve now, and why: Reject only */
export const postRejectHTML = (why: string, action: string, extra: { fields?: string; later?: string } = {}): string =>
  `<p class="can">${escapeHtml(why)}</p>
<form method="post" action="${escapeHtml(action)}">${extra.fields ?? ""}<div class="actions">${NO}${extra.later ?? ""}</div></form>`;

/** ... as its own page */
export const postRejectPageHTML = (title: string, why: string, action: string): string => consentPage(title, `<h1>${escapeHtml(title)}</h1>${postRejectHTML(why, action)}`);

/** A post card's confirm page */
export function postApprovalPageHTML(v: PostApprovalView, action: string): string {
  const verb = verbOf(v);
  return consentPage(
    v.markOnly ? "Mark this post as posted?" : `${verb} this post?`,
    `<h1>${v.markOnly ? "Mark this post as posted" : `${verb} this post`} for ${escapeHtml(v.companyName)}?</h1>
<p class="muted">${v.markOnly ? "Your agent wrote it. Nothing is posted from here." : `Your agent wrote it. Nothing goes out until you click ${verb}.`}</p>
${postPartHTML(v, action)}`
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
