// What the daily cron deletes because it is old, in one list run by one
// loop (worker.ts: pruneRetention). Each entry is one statement:
//   DELETE FROM <table> WHERE <column> < <cut> [AND (<where>)]
// with <cut> = now - keepMs in the column's own type: ms (a number), iso (an
// ISO time) or day (YYYY-MM-DD). One that fails is logged and the rest go on.
// A prune that does more than delete old rows (a file in R2 first, a token
// to revoke, a rollup or digest before) stays a function of its own:
// PRUNED_ELSEWHERE says where, and why a table with expires_at isn't pruned
// at all. scripts/retention-test.ts fails when a table with expires_at is in
// neither list.
import { AUDIT_DAYS } from "./audit";
import { SESSION_KEEP_EXPIRED_DAYS } from "./auth";
import { DPA_KEPT_DAYS } from "./company-dpa";
import { DAYS_KEEP_MS } from "./usage";
import { MAIL_RECORD } from "../capabilities/email/mail-record";

const DAY = 86400_000;

export interface Keep {
  table: string;
  column: string;
  type: "ms" | "iso" | "day";
  keepMs: number;
  where?: string;
}

export const RETENTION: readonly Keep[] = [
  // One-time links and sign-in states (one-time.ts), a day past their end
  { table: "one_time", column: "expires_at", type: "ms", keepMs: DAY },
  // Confirm-in-the-chat codes (confirm-switch.ts) and Stripe approval links (stripe-approval-link.ts)
  // (a code works a day at most; the privacy page says "about two days")
  { table: "confirm_chat_code", column: "created_at", type: "iso", keepMs: DAY },
  { table: "stripe_approval_link", column: "expires_at", type: "ms", keepMs: DAY },
  // Links to confirm a registrant's email address nobody clicked (registrant-email.ts); a confirmed one stays
  { table: "registrant_email_link", column: "expires_at", type: "ms", keepMs: 7 * DAY, where: "confirmed_at IS NULL" },
  // Daily counters (caps.ts)
  { table: "daily_cap", column: "day", type: "day", keepMs: 7 * DAY },
  // Sign-in sessions a week past their end, emailed sign-in links and sign-in states a day past theirs (auth.ts)
  { table: `"session"`, column: `"expiresAt"`, type: "iso", keepMs: SESSION_KEEP_EXPIRED_DAYS * DAY },
  { table: `"verification"`, column: `"expiresAt"`, type: "iso", keepMs: DAY },
  // Inbound webhook ids seen (inbound-mail.ts)
  { table: "mail_inbound_seen", column: "created_at", type: "iso", keepMs: 7 * DAY },
  // Skill loads per day (mcp-skill-use.ts)
  { table: "mcp_skill_use", column: "day", type: "day", keepMs: 90 * DAY },
  // The companies' activity, and the AI attestations kept as long (audit.ts, customer-data.ts)
  { table: "company_audit", column: "at", type: "iso", keepMs: AUDIT_DAYS * DAY },
  { table: "ai_attestation", column: "at", type: "iso", keepMs: AUDIT_DAYS * DAY },
  // Usage days for the billing page's chart (usage-days.ts)
  { table: "company_usage_day", column: "day", type: "day", keepMs: DAYS_KEEP_MS },
  // How companies' email arrived (mail-record.ts)
  { table: "mail_record_day", column: "day", type: "day", keepMs: MAIL_RECORD.keepDays * DAY },
  { table: "mail_record_step", column: "updated_at", type: "day", keepMs: MAIL_RECORD.keepDays * DAY },
  // A deleted company's DPA acceptances after 7 years (company-dpa.ts)
  { table: "company_dpa", column: "deleted_at", type: "iso", keepMs: DPA_KEPT_DAYS * DAY },
  // ... and its owner's yes to AI on the phone (phone-ai-optin.ts)
  { table: "phone_ai_optin", column: "deleted_at", type: "iso", keepMs: DPA_KEPT_DAYS * DAY },
  // Social account choices nobody made, past their time (social-retention.ts; LinkedIn's: social.ts, its token revoked first)
  { table: "social_page_choice", column: "expires_at", type: "ms", keepMs: 0, where: "network != 'linkedin_page'" },
  // Social connect links, sign-in states and invites (social.ts)
  { table: "social_connect_link", column: "expires_at", type: "ms", keepMs: DAY },
  { table: "social_oauth_state", column: "expires_at", type: "ms", keepMs: 0 },
  { table: "social_invite", column: "expires_at", type: "ms", keepMs: DAY },
  // Secret links and their instructions (mcp-secret.ts)
  { table: "mcp_secret_link", column: "expires_at", type: "ms", keepMs: DAY },
  { table: "mcp_secret_link_instructions", column: "expires_at", type: "ms", keepMs: DAY },
  // uploadFiles links (mcp-upload-files.ts)
  { table: "mcp_upload_files", column: "expires_at", type: "ms", keepMs: DAY }
];

/** Tables with expires_at that RETENTION leaves alone, and why (scripts/retention-test.ts). */
export const PRUNED_ELSEWHERE: Readonly<Record<string, string>> = {
  // More than a DELETE
  account_export: "account.ts pruneAccountLinks: its file in R2 first",
  domain_oauth_state: "domain-cloudflare.ts cleanupOAuthStates: its Cloudflare token revoked first",
  mcp_upload: "mcp-upload.ts pruneMcpUploads: its bytes in R2 first",
  // saveFile is gone (#939): empty, nothing writes them; a drop migration follows
  mcp_file_call: "nothing writes it (saveFile removed)",
  mcp_file_upload: "nothing writes it (saveFile removed)",
  mcp_code: "mcp-oauth.ts pruneMcpAuth, with the grants and sessions it checks",
  mcp_token: "mcp-oauth.ts pruneMcpAuth, with the grants and sessions it checks",
  company_delete_code: "mcp-oauth.ts pruneMcpAuth (becomes a one_time kind: Raptor #4)",
  confirmation: "confirmations.ts pruneConfirmations: decided posts too",
  claude_org_jti: "claude-org.ts pruneAutoConnect, with the grants it checks",
  social_link: "social-link.ts pruneSocialLinkRows: after the day's digest",
  mail_suppression: "outreach.ts pruneOutreach, with the outreach counters",
  agent_trial: "mcp-trial.ts expireTrials: the trial's company ends with it",
  meet_file: "meet-events.ts: expires_at is when the recording's file goes from R2",
  // Pruned where a new one is made
  start_carry: "start-flow.ts: before each new one",
  admin_challenge: "admin.ts: before each new one",
  admin_device: "admin.ts: before each new device login",
  account_passkey_challenge: "stepup.ts: before each new one",
  // expires_at isn't the row's end
  domain_registration: "the domain's own end; the registration stays",
  social_account: "the network token's end; the account stays until disconnected",
  admin_token: "until revoked (admin.ts)",
  company_invite: "a team's invites: removed with the company (members.ts)",
  company_transfer: "a handover: removed when done or with the company (members.ts, handover.ts)",
  stripe_setup_link: "Stripe set-up state: removed with the company (stripe-connect.ts)",
  // Folded into one_time (migration 0201): no code writes them; a later migration drops them
  wallet_confirm_link: "one_time kind wallet-link; drop later",
  account_delete_link: "one_time kind account-delete; drop later",
  mcp_token_link: "one_time kind mcp-token; drop later",
  ad_oauth_state: "one_time kind ads-oauth; drop later",
  // No code uses them (0 rows): a later migration drops them
  mcp_delete_link: "unused; drop later",
  delete_unlock: "unused; drop later",
  ai_slot: "unused; drop later"
};

const cutOf = (k: Keep, now: number): number | string => {
  const at = now - k.keepMs;
  if (k.type === "ms") return at;
  const iso = new Date(at).toISOString();
  return k.type === "iso" ? iso : iso.slice(0, 10);
};

export const retentionSql = (k: Keep): string => `DELETE FROM ${k.table} WHERE ${k.column} < ?${k.where ? ` AND (${k.where})` : ""}`;

/** The daily cron: every entry (or only those tables), one after the other. Rows deleted. */
export async function pruneRetention(db: D1Database, now = Date.now(), only?: readonly string[]): Promise<number> {
  let n = 0;
  for (const k of RETENTION) {
    if (only && !only.includes(k.table.replace(/"/g, ""))) continue;
    try {
      const r = await db.prepare(retentionSql(k)).bind(cutOf(k, now)).run();
      n += Number(r.meta?.changes ?? 0);
    } catch (e) {
      console.log("retention prune failed", k.table, String(e).slice(0, 120));
    }
  }
  return n;
}
