// The founder decides or edits a card in "Needs you". One path for both
// places the founder does it: the dashboard (POST /cards/:id/decide and
// /cards/:id/edit, company-do.ts) and decideCard over MCP (mcp-apps.ts, the
// pendingApprovals app). Same checks (cards.ts decideCard and editCard),
// same founder-only actions (payload._action: live Stripe requests, Stripe
// verification, app rules, restore points, clone links; only this path
// passes them), same live updates and the same follow-up task for the
// company AI. The caller has checked that the founder (the company's owner)
// is the one asking: a signed-in session on the dashboard, a live grant of
// the owner over MCP.
import { decideCard, editCard, type Card, type CardActions, type CardEdits, type SiteRef } from "./cards";
import type { MailSender } from "./mail";

export interface FounderCardDeps {
  /** The company's mail sender (an approved email_reply is sent with it) */
  sender: MailSender;
  /** The website for post links (editCard) */
  site: () => Promise<SiteRef>;
  /** The founder-only card actions (apps, repos, payments) */
  actions: () => CardActions | Promise<CardActions>;
  /** Live updates for open dashboards */
  notify: (type: "card" | "email") => void;
  /** The company AI acts on the decision in a follow-up task */
  addTask: (title: string, description: string) => Promise<unknown>;
}

/** What the dashboard posts: { action, edits?, answer? } (edit: { edits }). */
export interface FounderCardInput {
  action?: unknown;
  edits?: unknown;
  answer?: unknown;
}

export type FounderCardAnswer = { status: 200 | 400; body: { card?: Card; error?: string } & Record<string, unknown> };

export async function founderCard(d: FounderCardDeps, id: string, op: "decide" | "edit", b: FounderCardInput): Promise<FounderCardAnswer> {
  const edits = b.edits && typeof b.edits === "object" && !Array.isArray(b.edits) ? (b.edits as CardEdits) : undefined;
  if (op === "edit") {
    const out = editCard(d.sender.sql, await d.site(), id, edits || {});
    if ("error" in out) return { status: 400, body: out };
    d.notify("card");
    return { status: 200, body: out };
  }
  const out = await decideCard(d.sender, id, String(b.action || ""), edits, typeof b.answer === "string" ? b.answer : undefined, await d.actions());
  if ("error" in out) {
    if (out.card) d.notify("card");
    return { status: 400, body: out };
  }
  if (out.card.kind === "email_reply") d.notify("email");
  d.notify("card");
  if (out.followUp) await d.addTask(out.followUp.title, out.followUp.description);
  // reply: for the founder only (a clone link, Stripe's verification link), never stored
  return { status: 200, body: { card: out.card, ...(out.reply || {}) } };
}
