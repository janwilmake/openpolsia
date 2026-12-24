// A zone's DNS records in Cloudflare's API, once: the paths, a list of all
// of them and the single-record calls. Generic over the caller's own call
// (one account's token and its result type: cf-api.ts and its wrappers).

/** One account's Cloudflare call, as each wrapper makes it */
export type ZoneCall<R> = (method: string, path: string, body?: unknown) => Promise<R>;

/** /zones/<zone>/dns_records, or one record's path */
export const recordsPath = (zoneId: string, id?: string): string => `/zones/${encodeURIComponent(zoneId)}/dns_records${id === undefined ? "" : `/${encodeURIComponent(id)}`}`;

/** The records at one name (Cloudflare's ?name=, perPage of them) */
export const recordsNamed = <R>(call: ZoneCall<R>, zoneId: string, name: string, perPage: number): Promise<R> =>
  call("GET", `${recordsPath(zoneId)}?name=${encodeURIComponent(name)}&per_page=${perPage}`);
export const getRecord = <R>(call: ZoneCall<R>, zoneId: string, id: string): Promise<R> => call("GET", recordsPath(zoneId, id));
export const addRecord = <R>(call: ZoneCall<R>, zoneId: string, rec: unknown): Promise<R> => call("POST", recordsPath(zoneId), rec);
/** PATCH: only the fields given change */
export const patchRecord = <R>(call: ZoneCall<R>, zoneId: string, id: string, rec: unknown): Promise<R> => call("PATCH", recordsPath(zoneId, id), rec);
/** PUT: the whole record */
export const putRecord = <R>(call: ZoneCall<R>, zoneId: string, id: string, rec: unknown): Promise<R> => call("PUT", recordsPath(zoneId, id), rec);
export const deleteRecord = <R>(call: ZoneCall<R>, zoneId: string, id: string): Promise<R> => call("DELETE", recordsPath(zoneId, id));

/** A list answer: what listAllRecords pages through */
type Page<T> = { ok: true; result: T[] | null; info?: { total_pages?: number } | null } | { ok: false };

/** Every record of a zone: pages of 100, at most 50 pages. The first
 *  refusal is the answer; else all of them. */
export async function listAllRecords<T, R extends Page<T>>(call: ZoneCall<R>, zoneId: string): Promise<{ ok: true; records: T[] } | { ok: false; refused: R }> {
  const all: T[] = [];
  for (let page = 1; page <= 50; page++) {
    const r = await call("GET", `${recordsPath(zoneId)}?per_page=100&page=${page}`);
    if (!r.ok) return { ok: false, refused: r };
    const got = (r as Extract<Page<T>, { ok: true }>).result || [];
    all.push(...got);
    const info = (r as Extract<Page<T>, { ok: true }>).info;
    if (!info?.total_pages || page >= info.total_pages || !got.length) break;
  }
  return { ok: true, records: all };
}
