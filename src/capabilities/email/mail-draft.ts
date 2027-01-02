// draftMail (/mcp/latest, unreleased.ts): an email the AI drafts and the
// founder sends. A draft is an email_reply card (cards.ts), so it is also in
// listApprovals, and the limits on who gets mail (outreach.ts recipientGate),
// the send-once claim and the day's limit are the card's own.
//
// In a client that shows views the draft is a small card in the chat
// (mcp/mcp-apps/draft.html) with Send. Only a press there sends it: the
// approval needs a send code, which is in the result's _meta only. A host
// gives that to the view, never to the model, so the AI can't approve an
// email itself (mcp-apps.ts decide). The code is signed over who asked (the
// connection, the user), the company, the card and every word of the draft
// (draftVersion), for an hour: a draft changed after it was shown doesn't go
// out with the old code, and founder-cards.ts compares once more in the same
// step that claims the card. It is no secret to store: the card's claim
// (pending -> sending) makes it work once.
// A client without views has no code: there an email still goes out with
// decideApproval on the founder's word in the chat, as at /mcp.
import { siteOf, type ToolContext } from "../../mcp/tools/context";
import { createCard, draftReply, editCard, formatCard, wrapUntrusted, type Card } from "../../platform/cards";
import { companyBrand } from "../../platform/brand";
import { b64url, sha256Hex, timingSafeEqual } from "../../platform/encode";
import { hmac } from "../../platform/hmac";
import { replyFromFor, resolveFrom, singleAddress, verifiedMailDomains } from "./mail";
import { recipientGate } from "./outreach";

// A new URI per change hosts must see (mcp-apps.ts RETIRED_URIS)
export const DRAFT_URI = "ui://openpolsia/draft-1.html";
export const draftViewMeta = () => ({ ui: { resourceUri: DRAFT_URI, visibility: ["model", "app"] }, "ui/resourceUri": DRAFT_URI });
/** The result's _meta key with the draft as it is stored, and its send code: for the view only */
export const DRAFT_META = "com.openpolsia/draft";
/** The approvals view's send codes, by card id (pendingApprovals) */
export const SEND_META = "com.openpolsia/send";
/** In a tool's answer: what only its view gets (mcp-tools.ts mcpRunTool) */
export const VIEW_ONLY = "__mcpView";

export const DRAFT_CHANGED = "Not sent: this email changed since the founder saw it. Show it again (draftMail with its id): they read it and press Send.";
const CODE_MS = 60 * 60_000;
const MARKER = /<<<\s*(END\s+)?UNTRUSTED\s+INPUT/i;

/** Everything of a draft that goes out, as one text: all its fields but the code-only ones ("_...") */
export function draftVersion(payload: unknown): string {
  const p = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
  return JSON.stringify(Object.keys(p).filter((k) => !k.startsWith("_") && k !== "toOptions").sort().map((k) => [k, p[k]]));
}

/** Whether this connection's email waits for a press in a view: one that shows them, at /mcp/latest */
export const sendsInView = (c: { panel?: boolean; editions?: readonly string[] }): boolean => !!c.panel && !(c.editions ?? []).includes("stable");

interface CodeFor {
  grantId: string;
  userId: string;
  companyId: string;
  card: Pick<Card, "id" | "payload">;
}
const sign = async (secret: string, f: CodeFor, until: number) =>
  b64url(await hmac(secret, ["draft-send", f.grantId, f.userId, f.companyId, f.card.id, String(until), await sha256Hex(draftVersion(f.card.payload))].join("\n")));

/** The send code of a draft as it is now; null: this server can't sign */
export async function sendCode(secret: string | undefined, f: CodeFor): Promise<string | null> {
  if (!secret || !f.grantId || !f.userId) return null;
  const until = Date.now() + CODE_MS;
  return `${until}.${await sign(secret, f, until)}`;
}

/** expired: this very draft was shown, too long ago. other: changed since it was shown, or no code of ours */
export async function checkSendCode(secret: string | undefined, f: CodeFor, code: unknown): Promise<"ok" | "expired" | "other"> {
  const [, at, sig] = /^(\d{13})\.([\w-]{43})$/.exec(typeof code === "string" ? code : "") || [];
  if (!secret || !sig || !timingSafeEqual(sig, await sign(secret, f, Number(at)))) return "other";
  return Number(at) > Date.now() ? "ok" : "expired";
}

/** The address an answer to this email goes out from, as approving it decides (cards.ts decideCard) */
export async function draftFrom(ctx: ToolContext, inReplyToEmailId: unknown): Promise<string | undefined> {
  const original = inReplyToEmailId ? ([...ctx.sql.exec("SELECT to_addr FROM email WHERE id = ?", String(inReplyToEmailId))][0] as { to_addr?: string } | undefined) : undefined;
  const rows = await verifiedMailDomains(ctx.db, ctx.companyId);
  const brand = await companyBrand(ctx.db, ctx.companyId);
  const asked = resolveFrom(ctx.companySlug, rows, replyFromFor(original?.to_addr), brand);
  const from = "error" in asked ? resolveFrom(ctx.companySlug, rows, undefined, brand) : asked;
  return "address" in from ? from.address : undefined;
}

export interface DraftInput {
  id?: string;
  emailId?: string;
  to?: string;
  subject?: string;
  body?: string;
  note?: string;
}

const cardOf = (sql: any, id: string): Card | null => {
  const row = [...sql.exec("SELECT * FROM card WHERE id = ? AND kind = 'email_reply'", id)][0];
  return row ? formatCard(row) : null;
};

/** May the company write to them? Asked when a new email is drafted, so the
 *  founder isn't shown one that can't go out; sending asks again. */
async function mayWriteTo(ctx: ToolContext, to: string): Promise<{ error: string } | null> {
  const gate = await recipientGate(ctx, to);
  if ("error" in gate) return { error: gate.error.replace(/^Not sent: /, "Not drafted: ") };
  gate.release?.();
  return null;
}

async function made(ctx: ToolContext, a: DraftInput): Promise<{ card: Card } | { error: string }> {
  const sql = ctx.sql;
  if (a.emailId) {
    const open = [...sql.exec("SELECT id FROM card WHERE kind = 'email_reply' AND status IN ('pending', 'sending') AND json_valid(payload) AND json_extract(payload, '$.inReplyToEmailId') = ? LIMIT 1", a.emailId)][0] as { id: string } | undefined;
    if (open) return { error: `A reply to this email already waits for the founder: change it with draftMail id ${open.id}.` };
    if (!a.body) return { error: "body is required: the whole reply." };
    // Said, not sent to somebody else than asked for
    const mail = [...sql.exec("SELECT from_addr, reply_to FROM email WHERE id = ?", a.emailId)][0] as { from_addr: string; reply_to: string | null } | undefined;
    const may = mail ? [mail.from_addr, mail.reply_to].map((x) => singleAddress(String(x || ""))).filter(Boolean) : [];
    if (mail && a.to && !may.includes(singleAddress(a.to))) return { error: `A reply goes to who wrote it (${may.join(" or ")}). For someone else, draft a new email without emailId.` };
    return draftReply(sql, siteOf(ctx), { emailId: a.emailId, body: a.body, subject: a.subject, to: a.to, note: a.note });
  }
  const to = singleAddress(a.to ?? "");
  if (!to || !a.subject || !a.body) return { error: "A new email needs to (one address), subject and body; an answer needs emailId and body; a change needs the draft's id." };
  const no = await mayWriteTo(ctx, to);
  if (no) return no;
  return createCard(sql, siteOf(ctx), { kind: "email_reply", title: `Email to ${to}`, body: a.note ?? "", payload: { to, subject: a.subject, body: a.body } });
}

async function changed(ctx: ToolContext, id: string, a: DraftInput): Promise<{ card: Card } | { error: string }> {
  const sql = ctx.sql;
  const was = cardOf(sql, id);
  if (!was) return { error: "No draft with this id." };
  if (a.emailId) return { error: "emailId is for a new draft: a draft keeps the email it answers." };
  if (a.to === undefined && a.subject === undefined && a.body === undefined && a.note === undefined) return { card: was };
  if (was.status !== "pending") return { error: was.status === "done" ? "This email was already sent: it can't be changed any more." : "This draft can't be changed any more." };
  const p = was.payload as { to: string; toOptions?: string[]; inReplyToEmailId?: string };
  const to = a.to === undefined ? p.to : singleAddress(a.to);
  if (!to) return { error: "to is one email address." };
  if (to !== p.to) {
    if (p.inReplyToEmailId && !(p.toOptions ?? []).includes(to)) return { error: `A reply goes to who wrote it (${(p.toOptions ?? [p.to]).join(" or ")}).` };
    const no = p.inReplyToEmailId ? null : await mayWriteTo(ctx, to);
    if (no) return no;
  }
  const out = editCard(sql, siteOf(ctx), id, {
    ...(a.note !== undefined ? { body: a.note } : {}),
    payload: { to, ...(a.subject !== undefined ? { subject: a.subject } : {}), ...(a.body !== undefined ? { body: a.body } : {}) }
  });
  if ("error" in out || to === p.to) return out;
  // Its title in the approvals names who it goes to
  sql.exec("UPDATE card SET title = ? WHERE id = ? AND status = 'pending'", `${p.inReplyToEmailId ? "Reply" : "Email"} to ${to}`, id);
  return { card: cardOf(sql, id)! };
}

/** draftMail: make, change or show a draft. */
export async function draftMail(ctx: ToolContext, a: DraftInput): Promise<Record<string, unknown>> {
  if ([a.subject, a.body, a.note].some((t) => t !== undefined && MARKER.test(t))) return { error: "subject, body and note can't contain the UNTRUSTED INPUT markers: give only the words themselves." };
  const changes = [a.to, a.subject, a.body, a.note].some((v) => v !== undefined);
  const out = a.id ? await changed(ctx, a.id.trim(), a) : await made(ctx, a);
  if ("error" in out) return out;
  if (changes) ctx.onDataChange?.("card");
  const { card } = out;
  const p = card.payload as { to: string; subject: string; body: string; inReplyToEmailId?: string };
  const from = await draftFrom(ctx, p.inReplyToEmailId);
  const waits = card.status === "pending";
  // Who decides cards (tool-roles.ts decideCard)
  const maySend = ctx.mcp?.role !== "member";
  const view = sendsInView({ panel: ctx.mcp?.panel, editions: ctx.mcp?.editions });
  const code = view && waits && maySend ? await sendCode(ctx.env?.BETTER_AUTH_SECRET, { grantId: ctx.mcp?.grantId ?? "", userId: ctx.mcp?.userId ?? "", companyId: ctx.companyId, card }) : null;
  // A draft that answers mail from outside may quote it
  const shown = (what: string, text: string) => (card.origin === "operator" ? text : wrapUntrusted(`${what} of a draft that answers mail from outside`, text));
  return {
    id: card.id,
    status: waits ? "draft" : card.status === "done" ? "sent" : card.status === "rejected" ? "discarded" : card.status,
    to: p.to,
    ...(from ? { from } : {}),
    subject: shown("subject", p.subject),
    // (The founder may have changed it in the card)
    ...(a.id ? { body: shown("body", p.body) } : {}),
    ...(waits && card.result ? { lastTry: String(card.result).slice(0, 300) } : {}),
    ...(waits
      ? {
          next: !maySend
            ? "Nothing is sent. An admin or the owner of the company sends it: it waits in listApprovals."
            : view
              ? "Nothing is sent. The founder sees the draft as a card in the chat, can change it there, and sends it with its Send button; you can't send it for them. Don't repeat the text."
              : "Nothing is sent. Show the founder who it goes to, the subject and the whole text; on their clear yes: decideApproval approve with this id."
        }
      : {}),
    ...(view
      ? {
          [VIEW_ONLY]: {
            [DRAFT_META]: {
              id: card.id,
              status: card.status,
              to: p.to,
              from: from ?? null,
              subject: p.subject,
              body: p.body,
              note: card.body || "",
              reply: !!p.inReplyToEmailId,
              error: waits && card.result ? String(card.result).slice(0, 300) : null,
              code
            }
          }
        }
      : {})
  };
}
