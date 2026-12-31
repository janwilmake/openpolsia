// The people on X whose name a company has already, so X isn't asked (and
// the founder doesn't pay) for the same person again: social_x_name in the
// company's object, a row per person, written when a name was bought for the
// inbox (company-do.ts socialXNames) or for a post card (x-parent.ts). Who
// asks X for the others: x-read.ts readXNames.
//
// A name is known, and kept, for PRUNE_AFTER_DAYS from the moment X gave it,
// whatever happens to the message or card it was bought for. Its copies (on
// messages: meta.named; on post cards: _parents.*.namedAt; on answer cards:
// _named) carry that moment and go with it: social-retention.ts. After that
// it is read again, once, which also brings a changed name up to date.
import { X_NAME_SQL, keptSince } from "./social-retention";

export interface XName {
  id: string;
  handle: string;
  name: string | null;
  /** When X gave it (ISO) */
  at: string;
}

/** Those of these people whose name the company has */
export function knownXNames(sql: any, ids: readonly string[], now = Date.now()): XName[] {
  if (!ids.length) return [];
  sql.exec(X_NAME_SQL);
  return [...sql.exec("SELECT id, handle, name, at FROM social_x_name WHERE at >= ? AND id IN (SELECT value FROM json_each(?))", keptSince(now), JSON.stringify(ids.slice(0, 200).map(String)))].map((r: any) => ({ id: r.id, handle: r.handle, name: r.name, at: r.at }));
}

/** Names X just gave, through this account (disconnected: they go) */
export function learnXNames(sql: any, names: readonly XName[], accountKey: string): void {
  sql.exec(X_NAME_SQL);
  for (const n of names.slice(0, 200))
    sql.exec("INSERT INTO social_x_name (id, handle, name, at, account_key) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET handle = excluded.handle, name = excluded.name, at = excluded.at, account_key = excluded.account_key WHERE excluded.at >= at", n.id, n.handle, n.name, n.at, accountKey);
}

/** Over the company's object: the names it has of these people, after keeping those just bought */
export function xNames(sql: any, ids: readonly string[], bought?: { names: XName[]; accountKey: string }): XName[] {
  if (bought) learnXNames(sql, bought.names, bought.accountKey);
  return knownXNames(sql, ids);
}
