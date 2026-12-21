// Unipile's requests to us (unipile.ts). No pages of ours: the founder
// accepts the risk in the chat (connectUnipile's panel, unipile-app.ts) and
// signs in on Unipile's own page.
//
//   POST /webhooks/unipile/notify/<key>/<sig>
//                                       Unipile's result of one sign-in: the
//                                       signature (HMAC of the key with
//                                       UNIPILE_WEBHOOK_SECRET) checked; the
//                                       account it names, for that key, is
//                                       then read back from Unipile before it
//                                       counts (unipile.ts activateUnipile)
//   POST /webhooks/unipile              Unipile's webhooks (messaging,
//                                       account_status): the Unipile-Auth
//                                       header must be UNIPILE_WEBHOOK_SECRET
//
// The webhooks answer 200 for anything they don't use; a message the inbox
// couldn't take answers 500, so Unipile sends it again. The body is read as
// text (Unipile's API-made webhooks send no Content-Type), at most 64 KB.
// Messages go to the inbox only as it reads any account (the company's inbox
// and this account's on: inbox.ts inboxReads), and only 1:1 chats (a group's
// messages are other people's conversations).
import type { Env } from "../../platform/types";
import { readCapped } from "../../mcp/mcp-secret";
import { timingSafeEqual } from "../../platform/encode";
import { companyInboxOn, inboxReads, inboxState, ingestSocialMessages, type InboxMessage } from "./inbox";
import { inboxRowOf, messageOfWebhook } from "./inbox-unipile";
import { UNIPILE_HOOK_PATH, UNIPILE_LABEL, UNIPILE_NOTIFY_PATH, activateUnipile, notifySignature, unipileAgain, unipileConfigured, unipileConnectOn, type UnipileRow } from "./unipile";
import { companyDo } from "../../platform/company-region";

/** Unipile's POSTs: the notify URL of a sign-in, and its webhooks. null:
 *  not one. ingest: the social inbox's (tests pass their own). */
export async function handleUnipileHook(
  request: Request,
  env: Env,
  url: URL,
  ingest: (env: Env, companyId: string, msgs: InboxMessage[]) => Promise<unknown> = ingestSocialMessages
): Promise<Response | null> {
  const p = url.pathname;
  if (p !== UNIPILE_HOOK_PATH && !p.startsWith(UNIPILE_NOTIFY_PATH)) return null;
  const ok = () => new Response("ok", { status: 200, headers: { "Content-Type": "text/plain" } });
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });
  if (!unipileConfigured(env)) {
    request.body?.cancel().catch(() => {});
    return new Response("Not available", { status: 503 });
  }
  if (p.startsWith(UNIPILE_NOTIFY_PATH)) {
    const m = /^([a-f0-9]{10})\/([A-Za-z0-9_-]{43})$/.exec(p.slice(UNIPILE_NOTIFY_PATH.length));
    if (!m || !timingSafeEqual(m[2], await notifySignature(env, m[1]))) {
      request.body?.cancel().catch(() => {});
      return new Response("Unauthorized", { status: 401 });
    }
    // The signed URL names the key; the account is the one Unipile reports
    // (checked against Unipile itself: activateUnipile)
    const b = await jsonBody(request);
    const status = String(b?.status || "");
    const id = typeof b?.account_id === "string" ? b.account_id : "";
    if ((status === "CREATION_SUCCESS" || status === "RECONNECTED") && id) {
      const r = await activateUnipile(env, m[1], id).catch((e) => ({ error: String((e as Error)?.name || "error") }));
      if ("error" in r) console.log("unipile notify not taken", r.error.slice(0, 40));
    }
    return ok();
  }
  // The webhooks: the header Jan set on them
  if (!timingSafeEqual(request.headers.get("unipile-auth") || "", String(env.UNIPILE_WEBHOOK_SECRET))) {
    request.body?.cancel().catch(() => {});
    return new Response("Unauthorized", { status: 401 });
  }
  const b = await jsonBody(request);
  if (!b) return ok();
  if (b.AccountStatus && typeof b.AccountStatus === "object") {
    await accountStatus(env, b.AccountStatus).catch((e) => console.error("unipile status failed", String((e as Error)?.name || "error").slice(0, 60)));
    return ok();
  }
  if (b.event === "message_received" && typeof b.account_id === "string") {
    const row = await env.DB.prepare(`SELECT * FROM unipile_account WHERE unipile_id = ? AND status IN ('connected', 'unpaid')`).bind(b.account_id).first<UnipileRow>().catch(() => null);
    if (!row || isGroup(b, row)) return ok();
    const msg = messageOfWebhook(row, b);
    // As the inbox reads any account: the company's inbox on, and this account's (never a colleague's)
    if (!msg) return ok();
    const [on, state] = await Promise.all([companyInboxOn(env.DB, row.company_id).catch(() => true), inboxState(env.DB, row.company_id, row.account_key).catch(() => null)]);
    if (!inboxReads(inboxRowOf(row), state?.enabled, on)) return ok();
    try {
      await ingest(env, row.company_id, [msg]);
    } catch (e) {
      console.error("unipile ingest failed", String((e as Error)?.name || "error").slice(0, 60));
      return new Response("Try again", { status: 500 });
    }
  }
  return ok();
}

/** A group chat's message: Unipile's is_group, or more than one person in
 *  its attendees besides the account itself (Unipile lists the others, and
 *  may list the account too) */
function isGroup(b: any, row: Pick<UnipileRow, "provider_user_id">): boolean {
  if (b.is_group === true || b.is_group === 1) return true;
  if (!Array.isArray(b.attendees)) return false;
  const self = new Set([b.account_info?.user_id, row.provider_user_id].filter((v) => typeof v === "string" && v));
  const others = new Set(b.attendees.map((a: any) => String(a?.attendee_provider_id || a?.attendee_id || "")).filter((id: string) => id && !self.has(id)));
  return others.size > 1;
}

async function jsonBody(request: Request): Promise<any> {
  const body = await readCapped(request, 64 * 1024, 20_000);
  if ("error" in body) return null;
  try {
    const j = JSON.parse(body.text);
    return j && typeof j === "object" ? j : null;
  } catch {
    return null;
  }
}

/** account_status: a login that stopped is marked to connect again (and
 *  back when Unipile says it works); one whose month is unpaid stays unpaid,
 *  with the stop noted; deleted at Unipile: disconnected here. */
async function accountStatus(env: Env, s: any): Promise<void> {
  const id = typeof s.account_id === "string" ? s.account_id : "";
  if (!id) return;
  const row = await env.DB.prepare(`SELECT * FROM unipile_account WHERE unipile_id = ?`).bind(id).first<UnipileRow>();
  if (!row) return;
  const message = String(s.message || "");
  const now = new Date().toISOString();
  if (["CREDENTIALS", "ERROR", "STOPPED", "PERMISSIONS"].includes(message)) {
    const r = await env.DB.prepare(`UPDATE unipile_account SET status = CASE status WHEN 'connected' THEN 'reconnect' ELSE status END, reconnect_since = ?, last_error = ?, updated_at = ? WHERE account_key = ? AND (status = 'connected' OR (status = 'unpaid' AND reconnect_since IS NULL)) RETURNING account_key`)
      .bind(now, message.toLowerCase(), now, row.account_key)
      .first();
    if (r) await note(env, row.company_id, `the ${UNIPILE_LABEL[row.network]} login through Unipile stopped (${row.network}:${row.account_key}): ${unipileAgain(env)}${unipileConnectOn(env) ? " within 7 days, or it is disconnected" : ". It is disconnected within 7 days"}`);
  } else if (["OK", "RECONNECTED", "SYNC_SUCCESS"].includes(message)) {
    await env.DB.prepare(`UPDATE unipile_account SET status = CASE status WHEN 'reconnect' THEN 'connected' ELSE status END, reconnect_since = NULL, last_error = NULL, updated_at = ? WHERE account_key = ? AND status IN ('reconnect', 'unpaid')`).bind(now, row.account_key).run();
  } else if (message === "DELETED") {
    // Gone at Unipile (deleted there, or by our own disconnect): nothing more to charge
    const r = await env.DB.prepare(`UPDATE unipile_account SET status = 'disconnected', disconnected_at = ?, updated_at = ? WHERE account_key = ? AND status IN ('connected', 'reconnect', 'unpaid') RETURNING account_key`)
      .bind(now, now, row.account_key)
      .first();
    if (r) await note(env, row.company_id, `the ${UNIPILE_LABEL[row.network]} account through Unipile (${row.network}:${row.account_key}) was removed at Unipile: disconnected`);
  }
}

async function note(env: Env, companyId: string, what: string): Promise<void> {
  try {
    await (companyDo(env, companyId) as unknown as { mcpAccountNote(w: string): Promise<void> }).mcpAccountNote(what);
  } catch {}
}
