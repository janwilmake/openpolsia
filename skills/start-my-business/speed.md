# Fast worker apps: the edge cache, purge, the entry

## The edge cache: "cache": {"enabled": true}

In openpolsia.json (or the wrangler config). A GET or HEAD it holds is answered near the visitor before any app code runs (turned off, budget and traffic rules still come first).

- Kept only when the answer asks: `Cache-Control: public, s-maxage=300, stale-while-revalidate=86400` (max-age, Expires, CDN-Cache-Control and Vary work too).
- Never kept: Set-Cookie answers, visitors signed in through "auth", Authorization, Range, WebSockets, writes.
- Files from serveFiles and env.ASSETS: kept a minute. Browsers ask again each time (ETag, 304), so a deploy shows at once.
- Per host, path and query. A deploy starts empty (`"cross_version_cache": true` keeps it).
- `ctx.cache.purge({...})` in the default export empties the whole app environment within about 2 seconds, whatever it names.

## "entry": "default": the default export first

With `export class App extends DurableObject`, every request goes to App "main", in one place. With a default export too and `{"entry": "default"}`, the default export answers near each visitor and reaches App as a Durable Object:

```js
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/robots.txt") return new Response("User-agent: *\nAllow: /\n");
    const res = await env.OBJECTS.App.get(env.OBJECTS.App.idFromName("main")).fetch(request); // env.APP with "objects": {"APP": "App"}
    if (res.ok && url.pathname === "/hooks/push") ctx.waitUntil(ctx.cache.purge({ purgeEverything: true }));
    return res;
  }
};
```

- The object named "main" is the one, with the data, visitors had before; switching back loses nothing.
- testApp, webhooks and curl take the same way; queryAppDb and changeAppData stay with App "main". Crons run scheduled() and mail runs email() of the default export, else of class App.
- `caches.default` and `caches.open()` work there too, per data centre: purge doesn't reach them.
