// The central D1 failing for a moment (overloaded, reset, its connection
// lost): reads are tried again shortly, and what still fails answers 503,
// never a 404, a 401 or someone else's page.

/** D1 (or the way to it) failed, not the query: Cloudflare's messages for
 *  an overloaded or reset database, or one that runs a migration file
 *  (`wrangler d1 execute --file`). A wrong query isn't one. */
export function isDbTrouble(e: unknown): boolean {
  const text = String((e as Error)?.message || e);
  return /D1 DB\b|long-running import|Network connection lost|Cannot resolve D1|Internal error (in|while starting up) D1|storage caused object to be reset/i.test(text) && !/SQLITE_(ERROR|CONSTRAINT)|no such (table|column)/i.test(text);
}

/** A read, tried again after about each wait (ms, half to one and a half
 *  times it: many requests failing together don't come back together) when
 *  D1 had trouble. Only for reads: a write may have happened. */
export async function retryRead<T>(read: () => Promise<T>, waits: number[] = [100, 400]): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await read();
    } catch (e) {
      if (i >= waits.length || !isDbTrouble(e)) throw e;
      await new Promise((r) => setTimeout(r, waits[i] * (0.5 + Math.random())));
    }
  }
}

const TEXT = "This page can't be loaded right now. Please try again in a moment.";
/** The answer while the database has trouble: 503 (clients and search
 *  engines come back), never cached. A page for a browser, else JSON. */
export function dbTroubleResponse(request: Request): Response {
  const headers = { "Cache-Control": "no-store", "Retry-After": "5" };
  const page = (request.headers.get("accept") || "").toLowerCase().includes("text/html");
  if (!page) return Response.json({ error: "Temporarily unavailable. Please try again in a moment." }, { status: 503, headers });
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Temporarily unavailable</title></head>` +
      `<body style="font-family:system-ui,sans-serif;max-width:560px;margin:15vh auto;padding:0 16px;color:#222"><h1 style="font-size:22px">Temporarily unavailable</h1><p style="color:#555">${TEXT}</p></body></html>`,
    { status: 503, headers: { ...headers, "Content-Type": "text/html;charset=utf-8" } }
  );
}
