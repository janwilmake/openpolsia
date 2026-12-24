// The one fetch to Cloudflare's v4 API for domains and DNS. Each caller
// (domain-catchall, domain-cloudflare, domains, registrar, mail-dns) turns
// the reply into its own result, log line and error text; zone-records.ts
// has the DNS-record paths. The token is never logged or put in a reply.
// Not through here: app-import.ts (it throws, for bulk jobs), the AI,
// browser, analytics, meetings and GraphQL calls (other APIs of an account).

export const CF_API = "https://api.cloudflare.com/client/v4";

export interface CfError {
  code?: number;
  message?: string;
  source?: { pointer?: string };
}

/** Cloudflare's paging of a list (result_info): page counts or a cursor */
export interface ResultInfo {
  page?: number;
  per_page?: number;
  count?: number;
  total_count?: number;
  total_pages?: number;
  cursor?: string;
  cursors?: { after?: string };
}

/** The parsed answer: ok when HTTP and Cloudflare's success both say so.
 *  data is null when the body wasn't JSON. Not reached: status 0 and the
 *  error thrown (for the caller's log). */
export type CfReply<T> =
  | { reached: true; ok: boolean; status: number; data: { success?: boolean; result?: T; result_info?: ResultInfo; errors?: CfError[] } | null }
  | { reached: false; ok: false; status: 0; thrown: unknown };

/** One call. body: JSON, or FormData as it is; json: false sends no
 *  Content-Type (a bare read). Never throws. */
export async function cfRequest<T>(token: string, method: string, path: string, body?: unknown, o: { timeoutMs?: number; json?: boolean } = {}): Promise<CfReply<T>> {
  try {
    const form = typeof FormData !== "undefined" && body instanceof FormData;
    const res = await fetch(CF_API + path, {
      method,
      ...(o.timeoutMs ? { signal: AbortSignal.timeout(o.timeoutMs) } : {}),
      headers: form || o.json === false ? { Authorization: `Bearer ${token}` } : { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : form ? (body as FormData) : JSON.stringify(body)
    });
    const data = (await res.json().catch(() => null)) as Extract<CfReply<T>, { reached: true }>["data"];
    return { reached: true, ok: res.ok && !!data?.success, status: res.status, data };
  } catch (e) {
    return { reached: false, ok: false, status: 0, thrown: e };
  }
}

/** A path for the log: no query, ids as :id */
export const loggedPath = (path: string) => path.split("?")[0].replace(/[0-9a-f]{32}/g, ":id");
