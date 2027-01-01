// The founder decides or edits a card in "Needs you": decideCard over MCP
// (mcp-apps.ts, the pendingApprovals app; the dashboard's decide and edit
// routes went in step 9 of research/mcp-only.md). The checks are cards.ts
// decideCard and editCard; only this path passes the founder-only actions
// (payload._action: live Stripe requests, Stripe verification, app rules,
// undoing app scripts, clone links). The follow-up of a decision goes back to
// the connected agent (the answer is its text, not the founder's). The
// caller has checked that the founder (the company's owner) is the one
// asking: a live grant of the owner over MCP.
import { decideCard, editCard, type Card, type CardActions, type CardEdits, type PostPublisher, type SiteRef } from "./cards";
import type { MailSender } from "../capabilities/email/mail";
import { DRAFT_CHANGED, MORE_UNSEEN, draftVersion, fromOutside, hasMore } from "../capabilities/email/mail-draft";

export interface FounderCardDeps {
  /** The company's mail sender (an approved email_reply is sent with it) */
  sender: MailSender;
  /** The website for post links (editCard) */
  site: () => Promise<SiteRef>;
  /** The founder-only card actions (apps, repos, payments) */
  actions: () => CardActions | Promise<CardActions>;
  /** Approving a post posts it from the company's connected accounts
   *  (social.ts socialPublisher); without it a post is only marked done */
  publisher?: PostPublisher;
  /** A post from its confirm page: still as the page showed it? (decideCard post.same) */
  same?: (payload: string) => Promise<Record<string, string> | null>;
  /** The user id of who decides (decideCard post.approver); unknown: a post on somebody's own TikTok isn't approved */
  approver?: string;
}

/** What follows from a decision, for the connected agent (MCP) */
export interface FounderFollowUp {
  /** What the card asked */
  asked: string;
  said: string;
  payload: Record<string, unknown>;
  decision: string;
  answer: string | null;
}

/** What decideCard sends: { action, edits?, answer? } (edit: { edits }). */
export interface FounderCardInput {
  action?: unknown;
  edits?: unknown;
  answer?: unknown;
  /** An email sent from its card: the draft as the founder saw it (mail-draft.ts draftVersion) */
  seen?: unknown;
}

export type FounderCardAnswer = { status: 200 | 400; body: { card?: Card; error?: string } & Record<string, unknown> };

export async function founderCard(d: FounderCardDeps, id: string, op: "decide" | "edit", b: FounderCardInput): Promise<FounderCardAnswer> {
  const edits = b.edits && typeof b.edits === "object" && !Array.isArray(b.edits) ? (b.edits as CardEdits) : undefined;
  if (op === "edit") {
    const out = editCard(d.sender.sql, await d.site(), id, edits || {});
    if ("error" in out) return { status: 400, body: out };
    return { status: 200, body: out };
  }
  const actions = await d.actions();
  // Compared here with nothing awaited before decideCard claims the card: what goes out is what they saw
  if (typeof b.seen === "string") {
    const row = [...d.sender.sql.exec("SELECT payload FROM card WHERE id = ? AND status = 'pending'", id)][0] as { payload: string } | undefined;
    if (row && draftVersion(JSON.parse(row.payload || "{}")) !== b.seen) return { status: 400, body: { error: DRAFT_CHANGED } };
  } else if (b.action === "approve") {
    // ... and without that proof, nobody and no file the founder may not have seen (mcp-apps.ts decide says it first)
    const row = [...d.sender.sql.exec("SELECT origin, payload FROM card WHERE id = ? AND kind = 'email_reply'", id)][0] as { origin: string; payload: string } | undefined;
    if (row && fromOutside(row.origin) && hasMore(JSON.parse(row.payload || "{}"))) return { status: 400, body: { error: MORE_UNSEEN } };
  }
  const out = await decideCard(
    d.sender,
    id,
    String(b.action || ""),
    edits,
    typeof b.answer === "string" ? b.answer : undefined,
    actions,
    d.publisher ? { publisher: d.publisher, site: d.site, ...(d.same ? { same: d.same } : {}), approver: d.approver } : undefined
  );
  if ("error" in out) return { status: 400, body: out };
  let followUp: FounderFollowUp | undefined;
  if (out.followUp) {
    const c = out.card;
    const payload = Object.fromEntries(Object.entries((c.payload || {}) as Record<string, unknown>).filter(([k]) => !k.startsWith("_")));
    followUp = { asked: c.title, said: c.body || "", payload, decision: c.status, answer: typeof b.answer === "string" && b.answer.trim() ? b.answer.trim() : null };
  }
  // reply: for the founder only (a clone link, Stripe's verification link), never stored
  return { status: 200, body: { card: out.card, ...(out.reply || {}), ...(followUp ? { followUp } : {}) } };
}
