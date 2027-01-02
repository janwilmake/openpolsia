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
import { pageOf, siteOf, type ToolContext } from "../../mcp/tools/context";
import { createCard, draftReply, editCard, formatCard, wrapUntrusted, type Card } from "../../platform/cards";
import { b64url, sha256Hex, timingSafeEqual } from "../../platform/encode";
import { hmac } from "../../platform/hmac";
import { MAILBOX_COMPANY, addressIn, singleAddress } from "./mail";
import { recipientGate } from "./outreach";
import { attach, type Attached } from "./mail-attach";
import { MAIL_OUT } from "./company-send";
import { filesOf, mailFile } from "./mail-files";
import { answersFrom, plannedAnswer, plannedMail, plannedState } from "./mailbox-send";
import { markdownToHtml } from "./newsletter";

// A new URI per change hosts must see (mcp-apps.ts RETIRED_URIS)
export const DRAFT_URI = "ui://openpolsia/draft-3.html";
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

export interface DraftInput {
  id?: string;
  emailId?: string;
  to?: string;
  subject?: string;
  body?: string;
  note?: string;
  cc?: string[];
  bcc?: string[];
  attachments?: string[];
  forward?: string;
  formatted?: boolean;
  sendAt?: string;
}

/** What a draft can have next to one person and a text (the card's payload) */
interface More {
  cc?: string[];
  bcc?: string[];
  attachments?: Attached[];
  /** body is the small Markdown (newsletter.ts) */
  formatted?: boolean;
  /** ISO: when it goes out after the press */
  sendAt?: string;
  /** The email it forwards */
  forwardOf?: string;
}
export const hasMore = (payload: unknown): boolean => {
  const p = (payload ?? {}) as More;
  return !!(p.cc?.length || p.bcc?.length || p.attachments?.length);
};
/** Whether it may go only with proof that the founder saw it on its card:
 *  a time and a layout are only there, whoever it answers */
export const needsCard = (origin: string | null | undefined, payload: unknown): boolean => {
  const p = (payload ?? {}) as More;
  return !!p.sendAt || !!p.formatted || (fromOutside(origin) && hasMore(payload));
};
/** A file's name for a model: what a stranger called it stays out (it is in the view) */
export const fileForAI = (f: Attached): string => (f.path.startsWith("mail/") ? f.path : f.name);

export const MORE_UNSEEN = "Not sent: this email has cc, bcc, files, a layout or a time, so the founder sends it from its card, in an app that shows cards (draftMail made it there).";
/** A draft made from what someone outside wrote or said: cc, bcc and files on it only as the founder saw them */
export const fromOutside = (origin: string | null | undefined): boolean => origin === "customer_email" || origin === "meeting";

/** The approvals view's files, by card id: their version, size and page (mcp-apps.ts) */
export const FILES_META = "com.openpolsia/files";
export const MORE_NEEDS_CARD = "A formatted or later email, and a reply or forward with cc, bcc or attachments, is sent only from its card, where the founder sees it all, and this app shows no cards. Draft it without them, or the founder uses an app that shows cards.";

const cardOf = (sql: any, id: string): Card | null => {
  const row = [...sql.exec("SELECT * FROM card WHERE id = ? AND kind = 'email_reply'", id)][0];
  return row ? formatCard(row) : null;
};

/** May the company write to them? Asked when a new email is drafted, so the
 *  founder isn't shown one that can't go out; sending asks again. */
async function mayWriteTo(ctx: ToolContext, to: string, replyTo?: string, many = false): Promise<{ error: string } | null> {
  const gate = await recipientGate(ctx, to, { replyTo });
  if ("error" in gate) return { error: gate.error.replace(/^Not sent: /, "Not drafted: ") };
  gate.release?.();
  // (as company-send.ts postCompanyEmail: their own link to stop is in it)
  return many && gate.optOut ? { error: `Not drafted: ${to} never wrote to the company, so an email to them carries their own link to stop it. Write to them alone.` } : null;
}

/** cc and bcc as asked, or as the draft has them: each person once (to before
 *  cc before bcc), each someone the company may write to. And the files. */
async function moreOf(ctx: ToolContext, a: DraftInput, to: string, was: More & { inReplyToEmailId?: string }, moved: boolean): Promise<{ more: More } | { error: string }> {
  const more: More = {};
  const people = a.cc !== undefined || a.bcc !== undefined || moved;
  if (people) {
    const seen = new Set([to.toLowerCase()]);
    for (const kind of ["cc", "bcc"] as const) {
      more[kind] = [];
      for (const given of a[kind] ?? was[kind] ?? []) {
        const one = singleAddress(given);
        if (!one) return { error: `"${String(given).slice(0, 100)}" in ${kind} isn't one valid email address.` };
        if (seen.has(one.toLowerCase())) continue;
        seen.add(one.toLowerCase());
        more[kind]!.push(one);
      }
    }
    const others = [...more.cc!, ...more.bcc!];
    if (others.length + 1 > MAIL_OUT.people) return { error: `An email can go to at most ${MAIL_OUT.people} people.` };
    if (others.length) {
      for (const one of [to, ...others]) {
        const no = await mayWriteTo(ctx, one, was.inReplyToEmailId, true);
        if (no) return no;
      }
    }
  }
  if (a.attachments !== undefined) {
    const files = await attach(ctx, a.attachments);
    if ("error" in files) return files;
    more.attachments = files;
  }
  if (a.formatted !== undefined) more.formatted = a.formatted;
  if (a.sendAt !== undefined) {
    const at = a.sendAt.trim();
    if (at && ctx.companySlug !== MAILBOX_COMPANY) return { error: "This company can't send email later yet: draft it without sendAt." };
    const t = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}.*(Z|[+-]\d{2}:?\d{2})$/.test(at) ? Date.parse(at) : NaN;
    if (at && !(t > Date.now() && t < Date.now() + 365 * 86_400_000)) return { error: "sendAt is a time from now to a year ahead, with its zone, e.g. 2027-03-01T09:00:00+01:00." };
    more.sendAt = at ? new Date(t).toISOString() : "";
  }
  if ((more.formatted ?? was.formatted) && (a.forward ?? was.forwardOf)) return { error: "A forward goes out as plain text: leave formatted out." };
  return { more };
}

/** Longest text of a card (cards.ts normalizePayload) */
const BODY = 10_000;
const LEFT_OUT = "\n[The rest is left out: it is too long to forward here]";

const unmarked = (s: unknown) => String(s).replace(/<<<+(?=\s*(END\s+)?UNTRUSTED\s+INPUT)/gi, "<<");

/** An email as it goes on in another one: what the founder wrote above it, who wrote it, its text */
function forwarded(mail: Record<string, any>, above: string): string {
  const head = `${above ? `${above}\n\n` : ""}---------- Forwarded message ----------\nFrom: ${addressIn(mail.from_addr)}\nDate: ${mail.created_at}\nSubject: ${unmarked(mail.subject)}\nTo: ${addressIn(mail.to_addr)}\n\n`;
  // (words like our markers would keep the founder from changing the draft)
  const text = unmarked(mail.body);
  return (head.length + text.length <= BODY ? head + text : (head + text).slice(0, BODY - LEFT_OUT.length) + LEFT_OUT).replace(/\u0000/g, "");
}

async function forward(ctx: ToolContext, a: DraftInput, to: string): Promise<{ card: Card; note?: string } | { error: string }> {
  const { sql } = ctx;
  const mail = [...sql.exec("SELECT * FROM email WHERE id = ?", a.forward)][0] as Record<string, any> | undefined;
  if (!mail) return { error: "No email with this id to forward." };
  if (mail.copy_of) return { error: "This is a copy of someone's own mailbox: they forward it themselves." };
  if ((a.body ?? "").length > 5000) return { error: "body: at most 5,000 characters above the forwarded email." };
  // Its files, unless others are named: each in the company's files first
  const mailbox = ctx.companySlug === MAILBOX_COMPANY;
  let paths = a.attachments;
  if (!paths && mailbox && ctx.env) {
    paths = [];
    for (const f of filesOf(sql, [String(mail.id)]).get(String(mail.id)) ?? []) {
      const kept = await mailFile({ env: ctx.env, companyId: ctx.companyId, sql, onSize: (d) => ctx.apps?.noteFilesDelta(d) }, String(mail.id), f.n);
      if ("error" in kept) return { error: `Not drafted: ${f.path}: ${kept.error} Or forward it without: attachments [].` };
      paths.push(kept.path);
    }
  }
  const extra = await moreOf(ctx, { ...a, attachments: paths }, to, {}, false);
  if ("error" in extra) return a.attachments || !/^The files of one email|at most \d+ files/.test(extra.error) ? extra : { error: `${extra.error} attachments [] forwards it without its files.` };
  if (needsCard("customer_email", extra.more) && !showsCard(ctx)) return { error: MORE_NEEDS_CARD };
  const spam = mailbox && [...sql.exec("SELECT 1 FROM email_more WHERE id = ? AND folder = 'spam'", String(mail.id))].length > 0;
  const subject = a.subject ?? (/^(fwd?|fw):/i.test(mail.subject) ? unmarked(mail.subject) : `Fwd: ${unmarked(mail.subject)}`).slice(0, 200);
  const made = createCard(sql, siteOf(ctx), { kind: "email_reply", title: `Email to ${to}`, body: a.note ?? "", payload: { to, subject, body: forwarded(mail, (a.body ?? "").trim()) } });
  if ("error" in made) return made;
  // Its words are an outsider's, or may be (our own email quotes theirs):
  // whoever shows the card to an AI marks them, as of an answer to one
  sql.exec("UPDATE card SET origin = 'customer_email' WHERE id = ?", made.card.id);
  const out = editCard(sql, siteOf(ctx), made.card.id, { payload: { ...extra.more, forwardOf: String(mail.id) } });
  if ("error" in out) return out;
  return { ...out, ...(spam ? { note: "This email is in spam: tell the founder." } : mailbox || a.attachments ? {} : { note: "Files that came with it aren't included: this company's email keeps none yet." }) };
}
const showsCard = (ctx: ToolContext) => sendsInView({ panel: ctx.mcp?.panel, editions: ctx.mcp?.editions });

async function made(ctx: ToolContext, a: DraftInput): Promise<{ card: Card; note?: string } | { error: string }> {
  const sql = ctx.sql;
  // In the same step as the card is made: it never waits without them
  const withMore = (out: { card: Card } | { error: string }, more: More) => ("error" in out || !(hasMore(more) || more.formatted || more.sendAt) ? out : editCard(sql, siteOf(ctx), out.card.id, { payload: { ...more } }));
  if (a.emailId && a.forward) return { error: "emailId answers an email, forward sends it on: give one of them." };
  if (a.emailId) {
    const open = [...sql.exec("SELECT id FROM card WHERE kind = 'email_reply' AND status IN ('pending', 'sending') AND json_valid(payload) AND json_extract(payload, '$.inReplyToEmailId') = ? LIMIT 1", a.emailId)][0] as { id: string } | undefined;
    if (open) return { error: `A reply to this email already waits for the founder: change it with draftMail id ${open.id}.` };
    const planned = ctx.companySlug === MAILBOX_COMPANY ? plannedAnswer(sql, a.emailId) : null;
    if (planned) return { error: `An answer to this email is planned already (${planned}): the founder changes it or takes it back in the mail app.` };
    if (!a.body) return { error: "body is required: the whole reply." };
    // Said, not sent to somebody else than asked for
    const mail = [...sql.exec("SELECT from_addr, reply_to FROM email WHERE id = ?", a.emailId)][0] as { from_addr: string; reply_to: string | null } | undefined;
    const may = mail ? [mail.from_addr, mail.reply_to].map((x) => singleAddress(String(x || ""))).filter(Boolean) : [];
    if (mail && a.to && !may.includes(singleAddress(a.to))) return { error: `A reply goes to who wrote it (${may.join(" or ")}). For someone else, draft a new email without emailId.` };
    const extra = await moreOf(ctx, a, singleAddress(a.to ?? "") || may[0] || "", { inReplyToEmailId: a.emailId }, false);
    if ("error" in extra) return extra;
    if ((hasMore(extra.more) || needsCard("customer_email", extra.more)) && !showsCard(ctx)) return { error: MORE_NEEDS_CARD };
    return withMore(draftReply(sql, siteOf(ctx), { emailId: a.emailId, body: a.body, subject: a.subject, to: a.to, note: a.note }), extra.more);
  }
  const to = singleAddress(a.to ?? "");
  if (!to || (!a.forward && (!a.subject || !a.body))) return { error: "A new email needs to (one address), subject and body; an answer needs emailId and body; a forward needs forward and to; a change needs the draft's id." };
  const no = await mayWriteTo(ctx, to);
  if (no) return no;
  if (a.forward) return forward(ctx, a, to);
  const extra = await moreOf(ctx, a, to, {}, false);
  if ("error" in extra) return extra;
  if (needsCard("operator", extra.more) && !showsCard(ctx)) return { error: MORE_NEEDS_CARD };
  return withMore(createCard(sql, siteOf(ctx), { kind: "email_reply", title: `Email to ${to}`, body: a.note ?? "", payload: { to, subject: a.subject, body: a.body } }), extra.more);
}

const asksMore = (a: DraftInput) => a.cc !== undefined || a.bcc !== undefined || a.attachments !== undefined || a.formatted !== undefined || a.sendAt !== undefined;

async function changed(ctx: ToolContext, id: string, a: DraftInput): Promise<{ card: Card } | { error: string }> {
  const sql = ctx.sql;
  const was = cardOf(sql, id);
  if (!was) return { error: "No draft with this id." };
  if (a.emailId || a.forward) return { error: "emailId and forward are for a new draft: a draft keeps the email it answers or forwards." };
  if (a.to === undefined && a.subject === undefined && a.body === undefined && a.note === undefined && !asksMore(a)) return { card: was };
  if (was.status !== "pending") return { error: was.status === "done" ? "This email was already sent: it can't be changed any more." : "This draft can't be changed any more." };
  const p = was.payload as { to: string; toOptions?: string[]; inReplyToEmailId?: string } & More;
  const to = a.to === undefined ? p.to : singleAddress(a.to);
  if (!to) return { error: "to is one email address." };
  if (to !== p.to) {
    if (p.inReplyToEmailId && !(p.toOptions ?? []).includes(to)) return { error: `A reply goes to who wrote it (${(p.toOptions ?? [p.to]).join(" or ")}).` };
    const no = p.inReplyToEmailId ? null : await mayWriteTo(ctx, to);
    if (no) return no;
  }
  const extra = await moreOf(ctx, a, to, p, to !== p.to);
  if ("error" in extra) return extra;
  if (needsCard(was.origin, extra.more) && !showsCard(ctx)) return { error: MORE_NEEDS_CARD };
  const out = editCard(sql, siteOf(ctx), id, {
    ...(a.note !== undefined ? { body: a.note } : {}),
    payload: { to, ...extra.more, ...(a.subject !== undefined ? { subject: a.subject } : {}), ...(a.body !== undefined ? { body: a.body } : {}) }
  });
  if ("error" in out || to === p.to) return out;
  // Its title in the approvals names who it goes to
  sql.exec("UPDATE card SET title = ? WHERE id = ? AND status = 'pending'", `${p.inReplyToEmailId ? "Reply" : "Email"} to ${to}`, id);
  return { card: cardOf(sql, id)! };
}

/** draftMail: make, change or show a draft. */
export async function draftMail(ctx: ToolContext, a: DraftInput): Promise<Record<string, unknown>> {
  if ([a.subject, a.body, a.note].some((t) => t !== undefined && MARKER.test(t))) return { error: "subject, body and note can't contain the UNTRUSTED INPUT markers: give only the words themselves." };
  const changes = asksMore(a) || [a.to, a.subject, a.body, a.note].some((v) => v !== undefined);
  const out = a.id ? await changed(ctx, a.id.trim(), a) : await made(ctx, a);
  if ("error" in out) return out;
  if (changes) ctx.onDataChange?.("card");
  const { card } = out;
  let p = card.payload as { to: string; subject: string; body: string; inReplyToEmailId?: string } & More;
  const from = await answersFrom(ctx, p.inReplyToEmailId);
  const waits = card.status === "pending";
  // Planned, its press done: what became of it since
  const later = card.status === "done" && p.sendAt ? plannedState(ctx.sql, card.id) : null;
  // (as it waits now: the founder may have changed it in the mail app)
  const plan = later && later !== "sent" ? (plannedMail(ctx.sql, 200_000).find((m) => m.id === card.id) as Record<string, any> | undefined) : undefined;
  if (plan) p = { ...p, to: plan.to.join(", "), cc: plan.cc, bcc: plan.bcc, subject: plan.subject, body: plan.body, formatted: plan.formatted, sendAt: plan.sendAt, attachments: plan.files.map((f: Attached) => ({ path: f.path, name: f.name, size: f.size, v: "" })) };
  // Who decides cards (tool-roles.ts decideCard)
  const maySend = ctx.mcp?.role !== "member";
  const view = showsCard(ctx);
  const code = view && waits && maySend ? await sendCode(ctx.env?.BETTER_AUTH_SECRET, { grantId: ctx.mcp?.grantId ?? "", userId: ctx.mcp?.userId ?? "", companyId: ctx.companyId, card }) : null;
  // A draft that answers mail from outside may quote it
  const shown = (what: string, text: string) => (card.origin === "operator" ? text : wrapUntrusted(`${what} of a draft that answers mail from outside`, text));
  return {
    id: card.id,
    status: waits ? "draft" : later ? later : card.status === "done" ? "sent" : card.status === "rejected" ? "discarded" : card.status,
    to: p.to,
    ...(p.cc ? { cc: p.cc } : {}),
    ...(p.bcc ? { bcc: p.bcc } : {}),
    ...(p.attachments ? { attachments: p.attachments.map((f) => f.path) } : {}),
    ...(p.formatted ? { formatted: true } : {}),
    ...(p.sendAt ? { sendAt: p.sendAt } : {}),
    ...(p.forwardOf ? { forwards: p.forwardOf } : {}),
    ...("note" in out && out.note ? { note: out.note } : {}),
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
              : "Nothing is sent. Show the founder everyone it goes to (cc and bcc too), its files, the subject and the whole text; on their clear yes: decideApproval approve with this id."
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
              cc: p.cc ?? [],
              bcc: p.bcc ?? [],
              // url: the file's own page, to read it before sending
              files: (p.attachments ?? []).map((f) => ({ name: f.name, path: f.path, size: f.size, v: f.v, url: pageOf(ctx, f.path) ?? null })),
              subject: p.subject,
              body: p.body,
              note: card.body || "",
              // Of the small Markdown, its text escaped (newsletter.ts): what goes out formatted
              html: p.formatted ? markdownToHtml(p.body) : null,
              sendAt: p.sendAt ?? null,
              later,
              forward: !!p.forwardOf,
              reply: !!p.inReplyToEmailId,
              error: waits && card.result ? String(card.result).slice(0, 300) : null,
              code
            }
          }
        }
      : {})
  };
}
