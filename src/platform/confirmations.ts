// Confirmations only the founder gives (decision of 15 December 2026):
// what can't be undone, asked for by an AI, runs only after the founder's
// own click in their browser, with a passkey (stepup.ts). The AI can't
// approve any of them (decideCard gives the link back), and never sees a
// token: the founder opens the confirm page or the inbox, signed in.
// - kind "card": a card in the company's object that only a confirm link
//   approves (stripe-approval-link.ts LINK_ONLY_ACTIONS: a live Stripe
//   write, an app's live rule, ads, the founder's own Stripe account),
//   indexed here when its link is made (makeApprovalLink).
// - kind "post": a waiting post card (social/post-approval.ts postsWaiting,
//   kept by the company's object). No passkey, no connection and no end: it
//   waits until decided, for the owner and every admin (user_id is empty).
// - kind "team": an owner invite (a handover), an admin invite, a transfer,
//   a member made admin (mcp-members.ts). The invite is made and emailed
//   only at the confirm. Also the owner's Claude organisation let in for a
//   domain's people (claude-org.ts): a standing permission; and "Only our
//   organisation's AI" turned on (ai-access.ts).
// - kind "delete": deleting a company when it does something a restore
//   doesn't undo (delete-company.ts lasting).
// - kind "act": closing the phone, releasing a number, turning a bought
//   domain's renewal off, on their own (mcp/confirmed-act.ts): the parts of
//   a delete that can't be undone, so they aren't a way around it.
// Each is valid CONFIRM_TTL_MS, for the company's owner who asked, and is
// checked again when confirmed (still the owner, the asking connection
// still connected, the target still valid). /approvals (approvals.ts) lists
// them across the founder's companies, newest first.
import { reserveDailyLimit } from "./caps";
import type { DomainCode } from "./domain-proof";
import { b64url, sha256Hex } from "./encode";
import { isChatGptClient } from "../mcp/mcp-chatgpt";

/** How long a confirmation waits for the founder */
export const CONFIRM_TTL_MS = 7 * 86400_000;
export const INBOX_PATH = "/approvals";
/** New confirmations per company and day (an AI can't flood the inbox) */
export const CONFIRMATIONS_PER_DAY = 30;
export type ConfirmKind = "card" | "team" | "delete" | "act" | "post";
export const CONFIRM_ID = /^cf_[A-Za-z0-9_-]{16}$/;

export const confirmUrl = (origin: string, id: string) => `${origin}${INBOX_PATH}/${id}`;
export const inboxUrl = (origin: string) => origin + INBOX_PATH;

export interface ConfirmationRow {
  id: string;
  user_id: string;
  company_id: string;
  kind: ConfirmKind;
  card_id: string | null;
  title: string;
  asked_by: string | null;
  grant_id: string | null;
  payload: string;
  status: string;
  created_at: number;
  expires_at: number;
  decided_at: number | null;
  result: string | null;
}

/** What a page showed of a confirmation (seen in its form): asked again
 *  meanwhile with other details, the same row says something else, and the
 *  page's click must not approve that. */
export const seenOf = (r: Pick<ConfirmationRow, "title" | "payload">): Promise<string> => sha256Hex(`confirmation:${r.title}\n${r.payload}`);

/** A handover: the company becomes someone else's */
export function isHandover(r: Pick<ConfirmationRow, "kind" | "payload">): boolean {
  if (r.kind !== "team") return false;
  try {
    const p = JSON.parse(r.payload);
    return p.action === "transfer" || p.role === "owner";
  } catch {
    return true;
  }
}

/** The payload of a Claude organisation let in (claude-org.ts), or null */
export function autoConnectAsk(r: Pick<ConfirmationRow, "kind" | "payload">): { issuer: string; domain: string; code: DomainCode | null } | null {
  if (r.kind !== "team") return null;
  try {
    const p = JSON.parse(r.payload);
    return p.action === "autoConnect" ? { issuer: String(p.claudeOrganisation || ""), domain: String(p.domain || ""), code: p.code && typeof p.code.value === "string" ? p.code : null } : null;
  } catch {
    return null;
  }
}

/** "Only our organisation's AI" turned on (ai-access.ts), asked on the company's page */
export function aiAccessAsk(r: Pick<ConfirmationRow, "kind" | "payload">): boolean {
  if (r.kind !== "team") return false;
  try {
    return JSON.parse(r.payload).action === "aiAccess";
  } catch {
    return false;
  }
}

/** What lasts longer than a batch's 10 minutes: a handover, a new admin. It
 *  needs a passkey check made for it alone (stepup.ts), so its page first. */
export const needsOwnCheck = (r: Pick<ConfirmationRow, "kind">): boolean => r.kind === "team";

/** The inbox entry of a card (its own check is made for it), or null */
export const cardConfirmationId = (db: D1Database, userId: string, companyId: string, cardId: string): Promise<string | null> =>
  db.prepare(`SELECT id FROM confirmation WHERE company_id = ? AND card_id = ? AND user_id = ?`).bind(companyId, cardId, userId).first<{ id: string }>().then((r) => r?.id ?? null);

/** A new confirmation (kind team, delete or act), or why not. The same pending
 *  ask (same company, kind and key) is given back instead of a second one. */
export async function addConfirmation(
  db: D1Database,
  o: { userId: string; companyId: string; kind: "team" | "delete" | "act"; key: string; title: string; askedBy: string | null; grantId: string | null; payload: Record<string, unknown> },
  now = Date.now()
): Promise<{ id: string; existing: boolean } | { error: string }> {
  const same = await db
    .prepare(`SELECT id FROM confirmation WHERE user_id = ? AND company_id = ? AND kind = ? AND status = 'pending' AND expires_at > ? AND json_extract(payload, '$.key') = ? LIMIT 1`)
    .bind(o.userId, o.companyId, o.kind, now, o.key)
    .first<{ id: string }>();
  if (same) {
    // The newest wish counts (a why changed); still the same ask
    await db.prepare(`UPDATE confirmation SET payload = ?, title = ?, grant_id = ?, asked_by = ? WHERE id = ? AND status = 'pending'`).bind(JSON.stringify({ ...o.payload, key: o.key }), o.title.slice(0, 200), o.grantId, o.askedBy ? o.askedBy.slice(0, 200) : null, same.id).run();
    return { id: same.id, existing: true };
  }
  if (!(await reserveDailyLimit(db, `confirmations:${o.companyId}`, CONFIRMATIONS_PER_DAY))) return { error: `${CONFIRMATIONS_PER_DAY} confirmations were asked for this company today, the most a day (UTC).` };
  const id = "cf_" + b64url(crypto.getRandomValues(new Uint8Array(12)));
  await db
    .prepare(`INSERT INTO confirmation (id, user_id, company_id, kind, title, asked_by, grant_id, payload, status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`)
    .bind(id, o.userId, o.companyId, o.kind, o.title.slice(0, 200), o.askedBy ? o.askedBy.slice(0, 200) : null, o.grantId, JSON.stringify({ ...o.payload, key: o.key }), now, now + CONFIRM_TTL_MS)
    .run();
  return { id, existing: false };
}

/** A link-only card's confirm link was made (the card waits): it waits in
 *  the inbox too, once per card; a new link renews who asked, and its age
 *  only when it had expired, was closed or was a former owner's. */
export async function indexCard(db: D1Database, o: { userId: string; companyId: string; cardId: string; grantId: string }, now = Date.now()): Promise<void> {
  const id = "cf_" + b64url(crypto.getRandomValues(new Uint8Array(12)));
  await db
    .prepare(
      `INSERT INTO confirmation (id, user_id, company_id, kind, card_id, grant_id, status, created_at, expires_at) VALUES (?, ?, ?, 'card', ?, ?, 'pending', ?, ?)
       ON CONFLICT (company_id, card_id) WHERE card_id IS NOT NULL DO UPDATE SET grant_id = excluded.grant_id, user_id = excluded.user_id, status = 'pending', decided_at = NULL,
         created_at = CASE WHEN confirmation.status = 'pending' AND confirmation.user_id = excluded.user_id AND confirmation.expires_at > excluded.created_at THEN confirmation.created_at ELSE excluded.created_at END,
         expires_at = CASE WHEN confirmation.status = 'pending' AND confirmation.user_id = excluded.user_id AND confirmation.expires_at > excluded.created_at THEN confirmation.expires_at ELSE excluded.expires_at END`
    )
    .bind(id, o.userId, o.companyId, o.cardId, o.grantId, now, now + CONFIRM_TTL_MS)
    .run();
}

/** Claim a pending, unexpired confirmation for its decision (one use):
 *  true when this call got it. as: only while it still says this (the row
 *  whose page was approved: what runs is what was claimed). */
export async function claimConfirmation(db: D1Database, id: string, userId: string, status: "approved" | "declined", as?: Pick<ConfirmationRow, "title" | "payload">, now = Date.now()): Promise<boolean> {
  const row = await db
    .prepare(`UPDATE confirmation SET status = ?1, decided_at = ?2 WHERE id = ?3 AND user_id = ?4 AND status = 'pending' AND expires_at > ?2 AND (?5 IS NULL OR (payload = ?5 AND title = ?6)) RETURNING id`)
    .bind(status, now, id, userId, as?.payload ?? null, as?.title ?? null)
    .first();
  return !!row;
}

/** What came of it, once decided (failed: it was approved but didn't run) */
export async function settleConfirmation(db: D1Database, id: string, result: string, failed = false): Promise<void> {
  await db.prepare(`UPDATE confirmation SET result = ?, status = CASE WHEN ? THEN 'failed' ELSE status END WHERE id = ?`).bind(result.slice(0, 500), failed ? 1 : 0, id).run();
}

/** A card was decided, and this is what came of it: the truth for its entry,
 *  also over another click's claim that didn't get through (no result), or
 *  id's own */
export async function settleCard(db: D1Database, companyId: string, cardId: string, status: "approved" | "declined", result: string, id: string | null): Promise<void> {
  await db
    .prepare(`UPDATE confirmation SET status = ?1, result = ?2, decided_at = CASE WHEN status = 'pending' THEN ?3 ELSE decided_at END WHERE company_id = ?4 AND card_id = ?5 AND (status = 'pending' OR result IS NULL OR id = ?6)`)
    .bind(status, result.slice(0, 500), Date.now(), companyId, cardId, id)
    .run()
    .catch(() => {});
}

/** A card decided elsewhere (its confirm link, a reject in the chat): its
 *  inbox entry closes. */
export async function closeCardConfirmation(db: D1Database, companyId: string, cardId: string, status: "approved" | "declined" | "done", result?: string): Promise<void> {
  await db
    .prepare(`UPDATE confirmation SET status = ?, decided_at = ?, result = COALESCE(?, result) WHERE company_id = ? AND card_id = ? AND status = 'pending'`)
    .bind(status, Date.now(), result ? result.slice(0, 500) : null, companyId, cardId)
    .run()
    .catch(() => {});
}

/** A decision claims its row first (approved or declined, no result yet) and
 *  settles it after. How long one may take to reach the company's object:
 *  until then a claimed post isn't listed again; after it, one whose card
 *  still waits was cut off, and is (post-approval.ts postsWaiting, postRows). */
export const CLAIM_MS = 40_000;
const CUT_OFF = "f.status IN ('approved', 'declined') AND f.result IS NULL AND f.decided_at";

/** The companies whose posts user ?1 decides: their own, and those they are an admin of */
const POSTS_OF = `SELECT id FROM "company" WHERE user_id = ?1 UNION SELECT company_id FROM company_member WHERE user_id = ?1 AND role = 'admin'`;

/** What waits on /approvals: the founder's own confirmations, and posts.
 *  after: only what was asked later than that */
export async function pendingCount(db: D1Database, userId: string, now = Date.now(), after = 0): Promise<number> {
  const [own, posts] = await Promise.all([
    passkeyCount(db, userId, now, null, after),
    db
      .prepare(`SELECT COUNT(*) AS n FROM confirmation f JOIN "company" c ON c.id = f.company_id WHERE f.company_id IN (${POSTS_OF}) AND f.card_id IS NOT NULL AND f.kind = 'post' AND f.status = 'pending' AND f.created_at > ?2`)
      .bind(userId, after)
      .first<{ n: number }>()
      .catch(() => null)
  ]);
  return own + Number(posts?.n || 0);
}

/** The founder's own pending confirmations, as far as they still own the
 *  company (a handover since: no longer theirs to confirm). Without posts. */
async function passkeyCount(db: D1Database, userId: string, now = Date.now(), grantId: string | null = null, after = 0): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM confirmation f JOIN "company" c ON c.id = f.company_id AND c.user_id = f.user_id WHERE f.user_id = ?1 AND f.kind != 'post' AND f.status = 'pending' AND f.expires_at > ?2 AND f.created_at > ?4
         AND NOT EXISTS (SELECT 1 FROM mcp_grant g WHERE g.id = ?3 AND g.client_id = 'claude-auto-connect' AND g.company_id IS NOT f.company_id)`
    )
    .bind(userId, now, grantId, after)
    .first<{ n: number }>()
    .catch(() => null);
  return Number(row?.n || 0);
}

/** For MCP answers: how many wait for the passkey, and where (never a token or an approve
 *  link). grantId: who asks; a connection by auto-connect (auto-connect.ts)
 *  hears only of its own company's. ChatGPT's
 *  (by its grant, or chatgpt: by the request) gets no link while a card
 *  waits there: that page also confirms ad campaigns and live payments
 *  (mcp-chatgpt.ts) */
export async function inboxLine(db: D1Database, userId: string, origin: string, grantId: string | null, chatgpt = false): Promise<{ pending: number; inbox: string }> {
  const [pending, g] = await Promise.all([
    passkeyCount(db, userId, Date.now(), grantId),
    grantId ? db.prepare(`SELECT client_id, client_name, EXISTS (SELECT 1 FROM confirmation WHERE user_id = ?2 AND kind = 'card' AND status = 'pending' AND expires_at > ?3) AS card FROM mcp_grant WHERE id = ?1`).bind(grantId, userId, Date.now()).first<{ client_id: string; client_name: string; card: number }>().catch(() => null) : null
  ]);
  return { pending, inbox: g?.card && (chatgpt || isChatGptClient(g)) ? "the Approvals page of their dashboard" : inboxUrl(origin) };
}

/** The inbox's rows: pending (and expired in the last CONFIRM_TTL_MS),
 *  newest first, only of companies the user owns now. */
export async function inboxRows(db: D1Database, userId: string, now = Date.now()): Promise<(ConfirmationRow & { company_name: string; company_slug: string | null })[]> {
  const { results } = await db
    .prepare(
      `SELECT f.*, c.name AS company_name, c.slug AS company_slug FROM confirmation f JOIN "company" c ON c.id = f.company_id AND c.user_id = f.user_id
        WHERE f.user_id = ? AND f.kind != 'post' AND f.status = 'pending' AND f.expires_at > ? ORDER BY f.created_at DESC LIMIT 100`
    )
    .bind(userId, now - CONFIRM_TTL_MS)
    .all<ConfirmationRow & { company_name: string; company_slug: string | null }>();
  return results ?? [];
}

/** The posts that wait for the user, newest first; then the claimed ones
 *  without a result that may have been cut off (approvals.ts cutOff) */
export async function postRows(db: D1Database, userId: string): Promise<(ConfirmationRow & { company_name: string; company_slug: string | null })[]> {
  const { results } = await db
    .prepare(
      `SELECT f.*, c.name AS company_name, c.slug AS company_slug FROM confirmation f JOIN "company" c ON c.id = f.company_id
        WHERE f.company_id IN (${POSTS_OF}) AND f.card_id IS NOT NULL AND f.kind = 'post' AND (f.status = 'pending' OR (${CUT_OFF} < ?2)) ORDER BY f.status = 'pending' DESC, f.created_at DESC LIMIT 100`
    )
    .bind(userId, Date.now() - CLAIM_MS)
    .all<ConfirmationRow & { company_name: string; company_slug: string | null }>();
  return results ?? [];
}

/** One of the user's confirmations (any status), with its company when they
 *  still own it; a post of a company they own or are an admin of */
export async function confirmationOf(db: D1Database, id: string, userId: string): Promise<(ConfirmationRow & { company_name: string | null; company_slug: string | null; owned: number }) | null> {
  if (!CONFIRM_ID.test(id)) return null;
  return db
    .prepare(`SELECT f.*, c.name AS company_name, c.slug AS company_slug, (c.id IS NOT NULL) AS owned FROM confirmation f LEFT JOIN "company" c ON c.id = f.company_id AND (f.kind = 'post' OR c.user_id = f.user_id)
        WHERE f.id = ?2 AND CASE WHEN f.kind = 'post' THEN c.id IN (${POSTS_OF}) ELSE f.user_id = ?1 END`)
    .bind(userId, id)
    .first<ConfirmationRow & { company_name: string | null; company_slug: string | null; owned: number }>();
}

/** The daily cron: decided or expired a month ago, gone; and a deleted company's posts */
export async function pruneConfirmations(db: D1Database, now = Date.now()): Promise<void> {
  await db.prepare(`DELETE FROM confirmation WHERE expires_at < ?1 OR (kind = 'post' AND ((status != 'pending' AND decided_at < ?1) OR company_id NOT IN (SELECT id FROM "company")))`).bind(now - 30 * 86400_000).run();
}

/** A card's kind of ask, in words, for the inbox */
export const CARD_ACTION_LABEL: Record<string, string> = {
  stripe_live_request: "Live Stripe",
  stripe_app_rule: "Live Stripe rule for an app",
  ads_campaign: "Ad campaign",
  stripe_owner_account: "Your own Stripe account",
  post_rule: "Posting rule for your AI",
  stripe_shared_link: "Payment link on your own Stripe account (old kind: ask again)"
};
