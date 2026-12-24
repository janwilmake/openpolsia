// The company's post cards when an account goes (social.ts stopPersonalIn):
// in the company's object, through late().

type Payload = { channels?: unknown[]; _targets?: Record<string, string> } & Record<string, unknown>;
type Row = { id: string; payload: string; result: string | null; status: string };

/** Accounts this company can't use any more (their person left it, or
 *  disconnected them): each scheduled post that would go out from one goes on
 *  without it, or, when nothing else is left to post from, is cancelled; why
 *  is on the card. A post still waiting for approval stays (its other
 *  channels, or the founder's own hand). accountId "": only by its key (the
 *  company still has the account another way). How many changed. */
function dropScheduledAccounts(sql: any, accounts: { network: string; key: string; accountId: string }[], why: string): number {
  let n = 0;
  const rows = [...sql.exec("SELECT id, payload, result FROM card WHERE kind = 'post' AND status = 'scheduled' AND json_valid(payload)")] as Row[];
  for (const row of rows) {
    const p = JSON.parse(row.payload) as Payload;
    const targets = p._targets || {};
    // Named by its key, or a bare network that was approved for it
    const goes = (ch: string) => accounts.some((a) => ch === `${a.network}:${a.key}` || (ch === a.network && !!a.accountId && targets[ch] === a.accountId));
    const channels = (p.channels || []).map(String);
    if (!channels.some(goes)) continue;
    const left = Object.fromEntries(Object.entries(targets).filter(([ch]) => !goes(ch)));
    const on = Object.keys(left).length > 0;
    const payload = JSON.stringify(on ? { ...p, channels: channels.filter((ch) => !goes(ch)), _targets: left } : p);
    const result = on ? `${String(row.result || "")}\n${why}: it no longer goes out there.` : `Cancelled: ${why}.`;
    n += [...sql.exec(
      `UPDATE card SET payload = ?, result = ?${on ? "" : ", status = 'rejected'"} WHERE id = ? AND status = 'scheduled' AND payload = ? RETURNING id`,
      payload,
      result.trim().slice(0, 1000),
      row.id,
      row.payload
    )].length;
  }
  return n;
}

/** Why accounts stop in a company: their person left it, or disconnected them */
export type AccountsGone = "left" | "disconnected";
/** dropScheduledAccounts, with who and why on the cards and in the line for
 *  the company's chat (null: nothing was scheduled) */
export function accountsLeft(sql: any, accounts: Parameters<typeof dropScheduledAccounts>[1], who: string, why: AccountsGone): { n: number; note: string | null } {
  const name = String(who).slice(0, 40);
  const n = dropScheduledAccounts(sql, accounts, `${name} ${{ left: "left the company, and the account is theirs", disconnected: "disconnected the account" }[why]}`);
  const did = { left: "left", disconnected: "disconnected their own social account" }[why];
  return { n, note: n ? `${name} ${did}: ${n} scheduled post${n === 1 ? "" : "s"} from it ${n === 1 ? "was" : "were"} taken off.` : null };
}
