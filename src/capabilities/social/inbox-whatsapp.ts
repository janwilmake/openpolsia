// WhatsApp in the social inbox (inbox.ts): the company's WhatsApp sender
// (phone/whatsapp.ts) pushes what it gets (Twilio's webhook calls
// ingestSocialMessages: network whatsapp, kind dm, windowEndsAt 24 hours
// on); nothing is polled.
//
// - The account: the sender, as an AccountRow without a token (accounts):
//   there is no social_account row for it.
// - An answer (reply, or dm to the author: on WhatsApp both are the same
//   conversation): free-form while the contact's own 24-hour window is open
//   (phone/whatsapp.ts keeps it from Twilio's webhook); after it only an
//   approved template, replySocial meta {contentSid, variables}: metaProblem
//   checks its shape and that the card's text is the template as it will
//   read (at the draft and the approval), afterWindow lets the inbox take it past
//   window_ends_at, and sendWhatsApp asks Twilio whether Meta approved it
//   (and keeps marketing ones to people who wrote before). A refusal is an
//   InboxError in our words; one that can never go closes the card.
// No top-level side effects: inbox-all.ts registers it.
import type { Env } from "../../platform/types";
import type { AccountRow } from "./social";
import { InboxError, type InboxMetaContext, type InboxProvider } from "./inbox-providers";
import { cleanVariables, sendWhatsApp, templateDraftProblem, waKey, whatsappSender, type WaEnv, type WhatsAppSenderRow } from "../phone/whatsapp";

/** The sender as the inbox's account (no social_account row, no token) */
export function senderAccount(row: WhatsAppSenderRow): AccountRow {
  return {
    company_id: row.company_id,
    network: "whatsapp" as AccountRow["network"],
    account_id: row.number,
    handle: row.number,
    name: row.display_name,
    token_enc: "",
    refresh_enc: null,
    expires_at: null,
    refresh_expires_at: null,
    pds: null,
    connected_at: row.created_at,
    updated_at: row.updated_at,
    last_error: null,
    account_key: waKey(row.number),
    owner_kind: "founder",
    label: null,
    owner_email: null,
    invite_id: null
  };
}

const TEMPLATE_SID = /^HX[0-9a-f]{32}$/;
const isTemplate = (meta: Record<string, unknown> | undefined) => !!meta && TEMPLATE_SID.test(String(meta.contentSid ?? ""));

/** replySocial meta for WhatsApp: a template, {contentSid, variables}; at
 *  the draft and the approval, the card's text must be the template as it
 *  will read (its body from Twilio): the founder approves what goes.
 *  sendWhatsApp checks it once more when it sends */
async function metaProblem(meta: Record<string, unknown>, ctx: InboxMetaContext): Promise<string | null> {
  const extra = Object.keys(meta).filter((k) => k !== "contentSid" && k !== "variables");
  if (extra.length) return `meta takes contentSid and variables only (not ${extra.join(", ")}).`;
  if (!isTemplate(meta)) return "meta.contentSid: an approved template's SID, HX... (phoneStatus templates).";
  const v = cleanVariables(meta.variables);
  if ("error" in v) return `meta.${v.error}`;
  const why = await templateDraftProblem(ctx.env as unknown as WaEnv, ctx.companyId, String(meta.contentSid), meta.variables, ctx.text);
  // One that may pass later (Twilio didn't answer, the phone paused): the card waits
  if (why && !why.final) throw new InboxError(why.error);
  return why?.error ?? null;
}

/** An answer through the inbox, to the conversation's contact */
async function send(env: Env, account: AccountRow, to: string | null, text: string, meta: Record<string, unknown> | undefined): Promise<{ url?: string }> {
  const r = await sendWhatsApp(env as unknown as WaEnv, account.company_id, { to, text, contentSid: isTemplate(meta) ? meta!.contentSid : undefined, variables: meta?.variables, accountKey: account.account_key });
  if (!r.ok) throw new InboxError(r.error, { close: !!r.final });
  return {};
}

export const whatsappInbox: InboxProvider = {
  network: "whatsapp",
  label: "WhatsApp",
  accounts: async (env, companyId) => {
    const row = await whatsappSender(env.DB, companyId);
    return row && row.status !== "signup" && row.status !== "closed" ? [senderAccount(row)] : [];
  },
  // On WhatsApp every message is a DM: a reply answers in it
  reply: (env, account, msg, text, opts) => send(env, account, msg.thread_ref || msg.author_id, text, opts?.meta),
  dm: (env, account, msg, text, opts) => send(env, account, msg.author_id, text, opts?.meta),
  canReply: (msg) => (msg.kind === "dm" ? null : "On WhatsApp only messages to the company's number are answered."),
  metaProblem,
  afterWindow: (meta) => isTemplate(meta)
};
