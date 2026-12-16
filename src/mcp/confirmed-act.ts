// What can't be undone, asked for on its own: closing the phone, releasing a
// number, turning a bought domain's renewal off (also on the domains page:
// domain-sales-routes.ts; an AI can drive the founder's browser). The same parts of a company
// delete wait for the founder's passkey (delete-company.ts lasting), so here
// they do too, else an AI could do them first and delete after. The tools
// (phone-tools.ts, mcp-domains.ts) ask with waitForAct; confirmedAct runs it
// when the founder confirmed it on /approvals, checked again: the same phone
// with the same numbers, the domain still theirs.
import type { Env } from "../platform/types";
import type { RegRow } from "../capabilities/domains/domain-sales";
import { CONFIRM_TTL_MS, addConfirmation, confirmUrl, inboxLine, type ConfirmationRow } from "../platform/confirmations";
import { closePhone, liveNumbers, notifyPhoneChanged, phoneAccount, releaseNumber, type PhoneEnv } from "../capabilities/phone/phone";
import { ownedReg, setDomainAutoRenew } from "../capabilities/domains/domain-manage";

export type LastingAct = { act: "phone_close"; sid: string | null; numbers: string[] } | { act: "phone_release"; number: string } | { act: "renew_off"; domain: string };

/** Turning its renewal off changes something (a failed renewal is tried
 *  again until the owner lets it end): only then it waits for the founder.
 *  Already the owner's choice, or refused anyway: answered at once. */
export const renewOffWaits = (r: RegRow): boolean => r.state === "registered" && !(r.auto_renew !== 1 && r.auto_renew_off_at) && !(r.expires_at && r.renewal_paid_for === r.expires_at);
/** The confirmation of it. grantId null: the founder's own click on the domains page. */
export const askRenewOff = (db: D1Database, o: { userId: string; grantId: string | null; origin: string; row: RegRow }) =>
  waitForAct(db, {
    ...o,
    companyId: o.row.company_id,
    title: `Turn the renewal of ${o.row.domain} off: it ends on ${String(o.row.expires_at || "").slice(0, 10) || "its date"}, with the website and email on it`,
    does: { act: "renew_off", domain: o.row.domain }
  });

/** What a tool answers while it waits for the founder. title: what it does. */
export async function waitForAct(
  db: D1Database,
  o: { userId: string; grantId: string | null; origin: string; companyId: string; title: string; does: LastingAct }
): Promise<Record<string, unknown> & { error?: string }> {
  const subject = o.does.act === "renew_off" ? o.does.domain : o.does.act === "phone_release" ? o.does.number : "phone";
  const client = !o.grantId ? { n: "you, on the domains page" } : await db.prepare(`SELECT client_name AS n FROM mcp_grant WHERE id = ?`).bind(o.grantId).first<{ n: string }>().catch(() => null);
  const cf = await addConfirmation(db, { userId: o.userId, companyId: o.companyId, kind: "act", key: `${o.does.act}:${subject}`, title: o.title, askedBy: client?.n || null, grantId: o.grantId, payload: { ...o.does, origin: o.origin } });
  if ("error" in cf) return { error: `${cf.error} Nothing was changed.` };
  const url = confirmUrl(o.origin, cf.id);
  const approvals = await inboxLine(db, o.userId, o.origin, o.grantId ?? null);
  return {
    waiting: true,
    confirmationId: cf.id,
    confirmUrl: url,
    expiresAt: new Date(Date.now() + CONFIRM_TTL_MS).toISOString(),
    approvals,
    note: `Nothing is changed yet: this can't be undone, so only the founder confirms it, in their browser with their passkey. Give them this link and say in one line what it does: ${url} (or all that waits: ${approvals.inbox}). It works ${CONFIRM_TTL_MS / 86400_000} days. You can't confirm it yourself; don't call this again for it.`
  };
}

export async function confirmedAct(env: Env, row: Pick<ConfirmationRow, "user_id" | "company_id" | "payload">): Promise<{ ok: boolean; text: string }> {
  const e = env as unknown as PhoneEnv;
  const no = (why: string) => ({ ok: false, text: `Nothing was changed: ${why}` });
  let p: (LastingAct & { origin?: string }) | null = null;
  try {
    p = JSON.parse(row.payload);
  } catch {}
  if (p?.act === "phone_close") {
    const now = (await liveNumbers(env.DB, row.company_id)).map((n) => n.number);
    const account = await phoneAccount(env.DB, row.company_id);
    if (!account || account.status === "closed" || account.account_sid !== p.sid) return no("this phone was closed or moved already.");
    if (now.some((n) => !(p as { numbers: string[] }).numbers.includes(n))) return no("the phone has other numbers now. Ask your AI again.");
    if (!(await closePhone(e, row.company_id, "closed by the founder", Date.now(), p.sid))) return no("the phone company didn't close it. Ask your AI again in a few minutes.");
    return { ok: true, text: "The phone is closed and its numbers are released." };
  }
  if (p?.act === "phone_release") {
    const r = await releaseNumber(e, row.company_id, p.number);
    if (!r.ok) return no(r.error);
    await notifyPhoneChanged(e, row.company_id).catch(() => {});
    return { ok: true, text: `${r.released} is released.` };
  }
  if (p?.act === "renew_off") {
    const found = await ownedReg(env.DB, row.user_id, p.domain);
    if (!found || found.row.company_id !== row.company_id) return no(`${p.domain} isn't in this company any more.`);
    const r = await setDomainAutoRenew(env, found.row, false, String(p.origin || ""));
    return r.ok ? { ok: true, text: String(r.note || `Auto-renew of ${p.domain} is off.`) } : no(r.error);
  }
  return no("this ask can't be read.");
}
