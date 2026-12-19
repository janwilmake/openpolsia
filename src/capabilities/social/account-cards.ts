// The company's post cards when an account changes hands or goes (social.ts
// stopPersonalIn, takeOverProfiles): in the company's object, through late().

type Payload = { channels?: unknown[]; _targets?: Record<string, string> } & Record<string, unknown>;
type Row = { id: string; payload: string; result: string | null; status: string };

/** Accounts this company can't use any more (their person left it, or
 *  disconnected them): each scheduled post that would go out from one goes on
 *  without it, or, when nothing else is left to post from, is cancelled; why
 *  is on the card. A post still waiting for approval stays (its other
 *  channels, or the founder's own hand). accountId "": only by its key (the
 *  company still has the account another way). How many changed. */
export function dropScheduledAccounts(sql: any, accounts: { network: string; key: string; accountId: string }[], why: string): number {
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

/** An account the company goes on using under another key (a profile that was
 *  the company's, now its person's own): the cards name that one. bare: the
 *  bare network meant it here, so on a card that still waits it becomes the
 *  key too (a scheduled one: when it was approved for this account). A post
 *  going out this moment is left alone. How many changed. */
export function renameAccountOnCards(sql: any, a: { network: string; from: string; to: string; accountId: string; bare: boolean }): number {
  let n = 0;
  const to = `${a.network}:${a.to}`;
  const rows = [...sql.exec("SELECT id, payload, status FROM card WHERE kind = 'post' AND status <> 'sending' AND json_valid(payload)")] as Row[];
  for (const row of rows) {
    const p = JSON.parse(row.payload) as Payload;
    const approved = p._targets?.[a.network];
    const bare = row.status === "scheduled" ? approved === a.accountId : row.status === "pending" && a.bare;
    const named = (ch: string) => (ch === `${a.network}:${a.from}` || (bare && ch === a.network) ? to : ch);
    const next: Payload = { ...p };
    if (Array.isArray(p.channels)) next.channels = [...new Set(p.channels.map((ch) => named(String(ch))))];
    // What the code keeps per channel (_targets, _posted, _ids ...)
    for (const [k, v] of Object.entries(p)) if (k.startsWith("_") && v && typeof v === "object" && !Array.isArray(v)) next[k] = Object.fromEntries(Object.entries(v).map(([ch, x]) => [named(ch), x]));
    const payload = JSON.stringify(next);
    if (payload === JSON.stringify(p)) continue;
    n += [...sql.exec("UPDATE card SET payload = ? WHERE id = ? AND status = ? AND payload = ? RETURNING id", payload, row.id, row.status, row.payload)].length;
  }
  return n;
}
