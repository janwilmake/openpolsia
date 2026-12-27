// Shared by domain-manage.ts and domain-openprovider.ts, which import each
// other: here, so it has its value before either is loaded (imports nothing).

/** SQL: no newer transfer in (of t's domain) that may have brought it. A newer
 *  one that was refused changes nothing: refused because the first one is
 *  under way, maybe */
export const NO_NEWER_TRANSFER = `NOT EXISTS (SELECT 1 FROM domain_transfer_in n WHERE n.domain = t.domain AND n.rowid > t.rowid AND (n.state != 'failed' OR n.no_answer = 1))`;
