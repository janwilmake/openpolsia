// The central D1 failing for a moment (overloaded, reset, its connection
// lost): what that says nothing about is never decided on it. Reads are
// tried again shortly, and what still fails answers 503, never a 404, a 401
// or someone else's page.
import { D1_READ_ONLY_MESSAGE } from "./db-read-only";

/** D1 (or the way to it) failed, not the query: Cloudflare's messages for
 *  an overloaded or reset database, or one that runs a migration file
 *  (`wrangler d1 execute --file`). A constraint, a missing column or a bug
 *  of ours isn't one: it won't pass by itself. */
export function isDbTrouble(e: unknown): boolean {
  const text = String((e as Error)?.message || e);
  // The read-only switch (db-read-only.ts): a write refused for a few minutes
  if (text.includes(D1_READ_ONLY_MESSAGE)) return true;
  return /D1 DB\b|long-running import|Network connection lost|Cannot resolve D1|Internal error (in|while starting up) D1|caused object to be reset|internal error; reference|Failed to parse body as JSON/i.test(text) && !/SQLITE_(ERROR|CONSTRAINT)|no such (table|column)/i.test(text);
}

/** How long a failed read is remembered (not asked again meanwhile). */
export const TROUBLE_KEEP_MS = 2_000;
/** Per key: read again by someone until then at most (a request that went
 *  away never says it stopped), or failed until then */
const RETRYING_MS = 3_000;
const retrying = new Map<string, { until: number }>();
const failedUntil = new Map<string, number>();
/** Forget what failed (the tests). */
export const forgetTrouble = () => (retrying.clear(), failedUntil.clear());

/** A read, tried again after about each wait (ms, half to one and a half
 *  times it: many requests failing together don't come back together) when
 *  D1 had trouble. Only for reads: a write may have happened. `key` (what
 *  is read): retries must not multiply the load of an overloaded database,
 *  so of the callers with the same key one retries, and after it failed
 *  none asks for TROUBLE_KEEP_MS. The answers themselves aren't shared. */
export async function retryRead<T>(read: () => Promise<T>, key?: string, waits: number[] = [100, 400]): Promise<T> {
  const until = key ? failedUntil.get(key) : undefined;
  if (until) {
    if (Date.now() < until) throw new Error("D1 DB had trouble a moment ago: not asked again yet.");
    failedUntil.delete(key!);
  }
  let mine: { until: number } | undefined;
  try {
    for (let i = 0; ; i++) {
      try {
        return await read();
      } catch (e) {
        if (!isDbTrouble(e)) throw e;
        if (key && !mine) {
          if (Date.now() < (retrying.get(key)?.until ?? 0)) throw e;
          if (retrying.size > 5_000) retrying.clear();
          retrying.set(key, (mine = { until: Date.now() + RETRYING_MS }));
        }
        if (i >= waits.length) {
          if (key) {
            if (failedUntil.size > 5_000) failedUntil.clear();
            failedUntil.set(key, Date.now() + TROUBLE_KEEP_MS);
          }
          throw e;
        }
        await new Promise((r) => setTimeout(r, waits[i] * (0.5 + Math.random())));
      }
    }
  } finally {
    if (mine && retrying.get(key!) === mine) retrying.delete(key!);
  }
}

const TITLE = "Temporarily unavailable";
const TEXT = "This page can't be loaded right now. Please try again in a moment.";
const SHORT = "Temporarily unavailable. Please try again in a moment.";
/** The answer while the database has trouble: 503 (clients and search
 *  engines come back), never cached: a page for a browser, JSON for a
 *  client that takes it and for the platform's APIs, else a line of text. */
export function dbTroubleResponse(request: Request, text = TEXT, short = SHORT): Response {
  const headers = { "Cache-Control": "no-store", "Retry-After": "5" };
  const accept = (request.headers.get("accept") || "").toLowerCase();
  if (accept.includes("text/html")) {
    return new Response(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${TITLE}</title></head>` +
        `<body style="font-family:system-ui,sans-serif;max-width:560px;margin:15vh auto;padding:0 16px;color:#222"><h1 style="font-size:22px">${TITLE}</h1><p style="color:#555">${text}</p></body></html>`,
      { status: 503, headers: { ...headers, "Content-Type": "text/html;charset=utf-8" } }
    );
  }
  if (accept.includes("json") || /^\/(api|mcp|oauth|webhooks?)(\/|$)/.test(new URL(request.url).pathname)) return Response.json({ error: short }, { status: 503, headers });
  return new Response(short + "\n", { status: 503, headers: { ...headers, "Content-Type": "text/plain; charset=utf-8" } });
}
