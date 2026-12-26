// Who approves a post (decision of 15 December 2026, review finding M4).
// A post card (requestApproval kind post) goes out when the founder approves
// it. Their AI may approve its own post card only with the founder's
// consent, in one of two ways:
// - The posting rule: one per company, set by the owner, for the owner's
//   own AI only (an admin's AI still gives a link). It covers the networks
//   the rule names (none named: every network), optionally at most
//   maxPerDay a day, and only accounts the owner connected themselves, or
//   a member connected as their own (personal.ts: the company may use those
//   in full) (ruleChannels). One switch, no more.
// - Their yes for that one post: decideApproval approve on a post without a
//   rule that covers it gives the founder a confirm link for the post
//   (stripe-approval-link.ts: the page shows the post, Post or Reject), and
//   with "Confirm in the chat" on (confirm-in-chat.ts) their yes in the chat
//   presses it. Also a post with no connected account (Mark as posted).
// Never covered by the rule: TikTok (TikTok asks for the creator's consent
// on each post, tiktokConsent), YouTube (Google's review, 21 Dec 2026: the
// channel owner approves every upload; still in RULE_NETWORKS because that
// list is the frozen MCP schema's enum, ruleGap refuses it), and any other account the owner didn't
// connect: the company's that someone else connected, a colleague's
// (connectSocial invite) and every one through Unipile (a person's own login).
//
// Setting the rule: decideApproval postingRule (postRule allow) makes a card
// (POST_RULE_ACTION) that only the owner's confirm link approves
// (LINK_ONLY_ACTIONS): a tool call can't tell the founder from the model,
// which could otherwise set the rule and use it. It always
// takes the owner's passkey, made for this rule alone: "Confirm in the chat"
// can't turn it on (stripe-approval-link.ts approvalPage).
// Stopping it is direct (decideApproval stopPostingRule). The rule is the
// owner's: it is deleted when the company changes hands (mcp-members.ts
// afterTransfer), and counts only while user_id is still the owner.
import { capDay, reserveDailyLimit } from "../../platform/caps";
import { createCard, networksOf, POST_CHANNELS, type Card, type CardActions, type SiteRef } from "../../platform/cards";
import { NETWORK_LABEL, accountChannel, usableAccounts, type SocialNetwork } from "./social";
import type { Env } from "../../platform/types";
import { xPriceLine } from "./x-price";

export const POST_RULE_ACTION = "post_rule";
/** The networks a rule can name: all but TikTok */
export const RULE_NETWORKS: readonly string[] = POST_CHANNELS.filter((n) => n !== "tiktok");
export const MAX_PER_DAY_LIMIT = 50;

export interface PostRule {
  /** [] : every network the rule can cover */
  networks: string[];
  maxPerDay: number | null;
  userId: string;
  createdAt: string;
}

const label = (n: string) => NETWORK_LABEL[n as SocialNetwork] || ({ reddit: "Reddit", facebook: "Facebook" } as Record<string, string>)[n] || n;
const names = (list: string[]) => list.map(label).join(", ").replace(/, ([^,]*)$/, " and $1");
const usedKey = (companyId: string) => `post_rule:${companyId}`;

/** The company's rule, if its owner set it (and still owns the company). No
 *  table yet (migration 0160): none. */
export async function postRuleOf(db: D1Database, companyId: string): Promise<PostRule | null> {
  try {
    const r = await db
      .prepare(`SELECT r.networks, r.max_per_day, r.user_id, r.created_at FROM post_rule r JOIN "company" c ON c.id = r.company_id AND c.user_id = r.user_id WHERE r.company_id = ?`)
      .bind(companyId)
      .first<{ networks: string; max_per_day: number | null; user_id: string; created_at: string }>();
    if (!r) return null;
    let networks: string[] = [];
    try {
      const v = JSON.parse(r.networks || "[]");
      networks = Array.isArray(v) ? v.map(String).filter((n) => RULE_NETWORKS.includes(n)) : [];
    } catch {}
    return { networks, maxPerDay: r.max_per_day && r.max_per_day > 0 ? r.max_per_day : null, userId: r.user_id, createdAt: r.created_at };
  } catch {
    return null;
  }
}

/** A rule's networks and day's most from a call, checked. */
export function cleanRuleInput(a: { networks?: unknown; maxPerDay?: unknown }): { networks: string[]; maxPerDay: number | null } | { error: string } {
  const list = a.networks === undefined || a.networks === null ? [] : Array.isArray(a.networks) ? a.networks.map((n) => String(n).trim().toLowerCase()).filter(Boolean) : null;
  if (!list) return { error: "networks: a list, e.g. [\"linkedin\", \"x\"] (leave it out for every network)." };
  if (list.includes("tiktok")) return { error: "TikTok can't be in a posting rule: TikTok asks for the founder's own consent on each post." };
  if (list.includes("youtube")) return { error: "YouTube can't be in a posting rule: the founder approves every YouTube upload themselves." };
  const bad = list.filter((n) => !RULE_NETWORKS.includes(n));
  if (bad.length) return { error: `networks: unknown ${bad.slice(0, 3).join(", ")}. One of ${RULE_NETWORKS.join(", ")}.` };
  let maxPerDay: number | null = null;
  if (a.maxPerDay !== undefined && a.maxPerDay !== null) {
    const n = Number(a.maxPerDay);
    if (!Number.isInteger(n) || n < 1 || n > MAX_PER_DAY_LIMIT) return { error: `maxPerDay: a whole number from 1 to ${MAX_PER_DAY_LIMIT} (leave it out for no limit of its own).` };
    maxPerDay = n;
  }
  return { networks: [...new Set(list)], maxPerDay };
}

/** What a rule lets the AI do, and what its posts cost: on its card, its
 *  confirm page and wherever the rule that is on is shown. */
export function ruleText(r: { networks: string[]; maxPerDay: number | null }): string {
  // A rule saved before 21 Dec may still name YouTube: ruleGap refuses it, so it isn't shown
  const shown = r.networks.filter((n) => n !== "youtube");
  return `the owner's own AI may approve its own post cards on ${r.networks.length ? (shown.length ? names(shown) : "no network") : "every network but TikTok and YouTube"}${r.maxPerDay ? `, at most ${r.maxPerDay} a day` : ""}, from the accounts the owner connected and the members' own, until the owner stops it (TikTok, YouTube and any other account still need their own approval)${!r.networks.length || r.networks.includes("x") ? `. ${xPriceLine()}, without asking again` : ""}`;
}

/** The owner's click on the rule's confirm link (company-do.ts founderCardDeps). */
export async function setPostRule(db: D1Database, companyId: string, userId: string, r: { networks: string[]; maxPerDay: number | null }): Promise<void> {
  await db
    .prepare(
      `INSERT INTO post_rule (company_id, networks, max_per_day, user_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT(company_id) DO UPDATE SET networks = ?2, max_per_day = ?3, user_id = ?4, created_at = ?5`
    )
    .bind(companyId, JSON.stringify(r.networks), r.maxPerDay, userId, new Date().toISOString())
    .run();
}

/** Stopped (postRule revoke): true when there was one. */
export async function revokePostRule(db: D1Database, companyId: string): Promise<boolean> {
  try {
    return !!(await db.prepare(`DELETE FROM post_rule WHERE company_id = ? RETURNING company_id`).bind(companyId).first());
  } catch {
    return false;
  }
}

/** A company deleted (social.ts forgetSocialAccounts). */
export async function forgetPostRule(db: D1Database, companyId: string): Promise<void> {
  await db.prepare(`DELETE FROM post_rule WHERE company_id = ?`).bind(companyId).run().catch(() => {});
}

/** The channels the rule can cover: accounts the rule's owner connected
 *  themselves (connected_by, and the MCP connection that made the link),
 *  and a network's bare channel when its default account is one of them;
 *  and the personal accounts of the people in the company (personal.ts).
 *  Never a company account someone else in the team connected, a colleague's (connectSocial invite), one a freelancer
 *  connected by a social link (stored with the owner's grant) or any through Unipile
 *  (its login is a person's own: unipile_account isn't read here). */
export async function ruleChannels(db: D1Database, companyId: string, ownerId: string): Promise<string[]> {
  try {
    const { results } = await db
      .prepare(
        // connected_by only with the connection that made its link
        `SELECT a.network, a.account_key, a.owner_kind, CASE WHEN a.connected_by = g.user_id THEN g.user_id END AS by_user FROM social_account a LEFT JOIN mcp_grant g ON g.id = a.grant_id
          WHERE a.company_id = ? ORDER BY a.owner_kind = 'colleague', a.network, a.rowid`
      )
      .bind(companyId)
      .all<{ network: string; account_key: string; owner_kind: string; by_user: string | null }>();
    const out: string[] = [];
    // The bare network is the founder kind's first account there (social.ts connectedChannels)
    const defaults = new Set<string>();
    for (const r of results || []) {
      const first = r.owner_kind === "founder" && !defaults.has(r.network);
      if (first) defaults.add(r.network);
      if (r.owner_kind !== "founder" || !r.by_user || r.by_user !== ownerId) continue;
      if (first) out.push(r.network);
      out.push(`${r.network}:${r.account_key}`);
    }
    // A bare network on their card too, when the company has no account of its own there
    for (const r of await usableAccounts(db, companyId)) {
      if (r.owner_kind !== "user") continue;
      out.push(accountChannel(r));
      if (!defaults.has(r.network)) out.push(r.network);
    }
    return [...new Set(out)];
  } catch {
    return [];
  }
}

/** Why the rule doesn't cover a post on these channels, or null: it does.
 *  covered: ruleChannels. */
export function ruleGap(r: PostRule, postsTo: string[], covered: string[]): string | null {
  const nets: string[] = networksOf(postsTo);
  if (nets.includes("tiktok")) return "a post on TikTok always needs the founder's own approval (TikTok asks for it on each post)";
  if (nets.includes("youtube")) return "a video on YouTube always needs the founder's own approval (YouTube asks for it on each upload)";
  if (postsTo.some((ch) => !covered.includes(ch))) return "it posts on an account the owner didn't connect themselves (the company's that someone else connected, a colleague's, one connected by a social link or through Unipile, or one from before posting rules: the owner can connect it again), so the founder approves it";
  const out = r.networks.length ? nets.filter((n) => !r.networks.includes(n)) : [];
  if (out.length) return `the founder's posting rule doesn't cover ${names(out)}`;
  return null;
}

/** One post under the rule, counted for the day (UTC); false: the day's most is reached. */
export async function usePostRule(db: D1Database, companyId: string, r: PostRule): Promise<boolean> {
  return r.maxPerDay ? reserveDailyLimit(db, usedKey(companyId), r.maxPerDay) : true;
}

/** Posts approved under the rule today (UTC). */
export async function postRuleUsedToday(db: D1Database, companyId: string): Promise<number> {
  const r = await db
    .prepare(`SELECT n FROM daily_cap WHERE day = ? AND kind = ?`)
    .bind(capDay(), usedKey(companyId))
    .first<{ n: number }>()
    .catch(() => null);
  return r?.n ?? 0;
}

/** The card asking the owner for the rule (postRule allow, company-do.ts):
 *  an open one asking something else is replaced. */
export function postRuleCard(c: { sql: any; slug: SiteRef }, r: { networks: string[]; maxPerDay: number | null }): { cardId: string } | { error: string } {
  const open = [...c.sql.exec(`SELECT id, payload FROM card WHERE status = 'pending' AND json_extract(payload, '$._action') = ?`, POST_RULE_ACTION)] as { id: string; payload: string }[];
  const same = open.find((o) => {
    try {
      const p = JSON.parse(o.payload);
      return JSON.stringify(p._networks) === JSON.stringify(r.networks) && (p._maxPerDay ?? null) === r.maxPerDay;
    } catch {
      return false;
    }
  });
  if (same) return { cardId: same.id };
  const now = new Date().toISOString();
  for (const o of open) c.sql.exec(`UPDATE card SET status = 'rejected', decided_at = ?, result = ? WHERE id = ? AND status = 'pending'`, now, "Replaced by a newer posting rule.", o.id);
  const out = createCard(
    c.sql,
    c.slug,
    {
      kind: "decision",
      title: "Let your AI approve its own posts",
      body: `Your connected AI asks: ${ruleText(r)}. Without it, each post waits for your own approval.`,
      payload: { networks: r.networks.length ? names(r.networks) : "every network but TikTok and YouTube", ...(r.maxPerDay ? { maxPerDay: r.maxPerDay } : {}), _action: POST_RULE_ACTION, _networks: r.networks, _maxPerDay: r.maxPerDay }
    },
    "mcp",
    { allowAction: true }
  );
  return "error" in out ? out : { cardId: out.card.id };
}

/** The rule card's action: only the owner's confirm link runs it
 *  (LINK_ONLY_ACTIONS; company-do.ts founderCardDeps). */
export function postRuleCardActions(o: { env: Env; companyId: () => Promise<string | null> }): CardActions {
  return {
    [POST_RULE_ACTION]: async (p) => {
      const companyId = await o.companyId();
      if (!companyId) return { error: "This company isn't known here.", close: true };
      const owner = await o.env.DB.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(companyId).first<{ user_id: string }>();
      if (!owner) return { error: "This company isn't known here.", close: true };
      const r = cleanRuleInput({ networks: p._networks, maxPerDay: p._maxPerDay });
      if ("error" in r) return { error: r.error, close: true };
      await setPostRule(o.env.DB, companyId, owner.user_id, r);
      return { result: `On: ${ruleText(r)}. Your AI stops it with decideApproval stopPostingRule.` };
    }
  };
}

/** A card of this action (the confirm page, cardView). */
export const isPostRuleCard = (c: Pick<Card, "payload">) => (c.payload as Record<string, unknown> | undefined)?._action === POST_RULE_ACTION;
