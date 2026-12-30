// The names of people on X a company knows already, so X isn't asked (and
// the founder doesn't pay) for the same person again: from the inbox's
// messages and from the post cards that answer or quote someone. In the
// company's object (company-do.ts socialXNames, cards.ts); who asks X for
// the others: x-read.ts readXNames.
//
// A name is known for as long as we may keep it (social-retention.ts): from
// the moment X gave it (meta.named of a message, namedAt of a card's
// parent), also when a later message or card took it over. After that it is
// read again, once, which also brings a changed name up to date.
import { PRUNE_AFTER_DAYS } from "./social-retention";

export interface XName {
  id: string;
  handle: string;
  /** null: a card knows only the handle */
  name: string | null;
  /** When X gave it (ISO) */
  at: string;
}

export function knownXNames(sql: any, ids: readonly string[], now = Date.now()): XName[] {
  if (!ids.length) return [];
  const list = JSON.stringify(ids.slice(0, 200).map(String));
  const oldest = new Date(now - PRUNE_AFTER_DAYS * 86400_000).toISOString();
  const has = (table: string) => [...sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", table)].length > 0;
  const rows: XName[] = [];
  // (A message from before names carried their time: X gave it when it came in)
  if (has("social_message"))
    rows.push(
      ...sql.exec(
        `SELECT author_id AS id, author_handle AS handle, author_name AS name, COALESCE(json_extract(meta, '$.named'), received_at) AS at
         FROM social_message WHERE network = 'x' AND author_handle IS NOT NULL AND author_id IN (SELECT value FROM json_each(?))`,
        list
      )
    );
  if (has("card"))
    for (const key of ["replyTo", "quote"])
      rows.push(
        ...sql.exec(
          `SELECT json_extract(payload, '$._parents.${key}.author') AS id, substr(json_extract(payload, '$._parents.${key}.by'), 2) AS handle, NULL AS name, json_extract(payload, '$._parents.${key}.namedAt') AS at
           FROM card WHERE kind = 'post' AND created_at >= ? AND json_valid(payload) AND json_extract(payload, '$._parents.${key}.namedAt') IS NOT NULL
             AND json_extract(payload, '$._parents.${key}.author') IN (SELECT value FROM json_each(?))`,
          oldest,
          list
        )
      );
  // The newest of each; of two as new, the one with the name
  const best = new Map<string, XName>();
  for (const r of rows) {
    if (!r.handle || !(r.at >= oldest)) continue;
    const b = best.get(r.id);
    if (!b || r.at > b.at || (r.at === b.at && !b.name)) best.set(r.id, { id: r.id, handle: r.handle, name: r.name ?? null, at: r.at });
  }
  return [...best.values()];
}
