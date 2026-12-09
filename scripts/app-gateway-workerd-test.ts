// An app's fetch() body through AppGateway's sendOutbound (apps.ts) in
// workerd itself (Miniflare, headless): the app's worker calls a gateway
// worker over a service binding (as globalOutbound does), the gateway runs
// sendOutbound's own source, the upstream is a local HTTP server. What
// Node's fetch can't show: in workerd a chunked body whose stream errors
// is ended as if complete, so a body past the cap must abort the call, or
// the upstream takes a cut-off upload for a whole one. Also: a fixed-length
// body keeps its Content-Length end to end, a declared one over the cap is
// never sent, a chunked one under it arrives whole.
// Run: node scripts/check.mjs app-gateway (with app-gateway-test)
import assert from "node:assert/strict";
import http from "node:http";
import { Miniflare } from "miniflare";
import { sendOutbound } from "../src/capabilities/hosting/apps";

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 8).join("\n  "));
  }
}

// ---------- The upstream ----------

interface Seen {
  id: string;
  length: string | null;
  chunked: boolean;
  bytes: number;
  /** The whole request arrived (its end, not a broken connection) */
  complete: boolean;
}
const seen = new Map<string, Seen>();
const server = http.createServer((req, res) => {
  const u = new URL(req.url || "/", "http://x");
  const id = u.searchParams.get("id") || "";
  const s: Seen = { id, length: req.headers["content-length"] ?? null, chunked: req.headers["transfer-encoding"] === "chunked", bytes: 0, complete: false };
  seen.set(id, s);
  // "early": answers before it has read the body (some APIs do)
  if (u.searchParams.get("early")) {
    res.writeHead(200, { "content-type": "text/plain" });
    res.write("early ");
  }
  req.on("data", (c: Buffer) => (s.bytes += c.length));
  req.on("error", () => {});
  req.on("end", () => {
    s.complete = true;
    res.end(JSON.stringify({ bytes: s.bytes }));
  });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
const port = (server.address() as { port: number }).port;

// ---------- The workers ----------

const MB = 1024 * 1024;
const CAP = 1 * MB;
// The gateway: sendOutbound as deployed, mapped to answers as AppGateway does
const GATEWAY = `const sendOutbound = ${sendOutbound.toString()};
export default {
  async fetch(request) {
    const out = await sendOutbound(request, ${CAP});
    if ("tooLarge" in out) return new Response("too large", { status: 413 });
    if ("error" in out) return new Response("failed: " + out.error, { status: 502 });
    return out.res;
  }
};`;
// The app: its fetch() goes to the gateway (globalOutbound)
const APP = `const chunked = (total) => {
  let left = total;
  return new ReadableStream({ pull(c) { if (left <= 0) return c.close(); const n = Math.min(left, 65536); left -= n; c.enqueue(new Uint8Array(n)); } });
};
export default {
  async fetch(request, env) {
    const u = new URL(request.url);
    const kind = u.searchParams.get("kind");
    const size = Number(u.searchParams.get("size"));
    const target = "http://127.0.0.1:${port}/up?" + u.searchParams;
    const body = kind === "chunked" ? chunked(size) : new Uint8Array(size);
    const res = await env.GW.fetch(target, { method: "POST", body });
    let text;
    try { text = await res.text(); } catch (e) { text = "READ ERROR " + String(e && e.message); }
    return Response.json({ status: res.status, text });
  }
};`;
const mf = new Miniflare({
  workers: [
    {
      config: {
        name: "app",
        compatibilityDate: "2024-12-01",
        manifest: { mainModule: "app.js", modules: { "app.js": { type: "esm", contents: APP } } },
        env: { GW: { type: "worker", worker: "gw" } }
      }
    },
    {
      config: {
        name: "gw",
        // As the platform's worker (wrangler.json)
        compatibilityDate: "2024-12-01",
        compatibilityFlags: ["nodejs_compat"],
        manifest: { mainModule: "gw.js", modules: { "gw.js": { type: "esm", contents: GATEWAY } } }
      }
    }
  ]
} as any);

const send = async (id: string, kind: "chunked" | "fixed", size: number, extra = "") =>
  (await (await mf.dispatchFetch(`http://app/?id=${id}&kind=${kind}&size=${size}${extra}`)).json()) as { status: number; text: string };
const settle = () => new Promise((r) => setTimeout(r, 300));

try {
  await test("a chunked body past the cap: 413, and the upstream never gets a whole request", async () => {
    const r = await send("over", "chunked", 2 * CAP);
    assert.equal(r.status, 413, JSON.stringify(r));
    await settle();
    const s = seen.get("over");
    assert.ok(!s?.complete, `the upstream took ${s?.bytes} bytes as a complete body`);
  });

  await test("past the cap with an upstream that answers early: no clean success, never complete upstream", async () => {
    const r = await send("early", "chunked", 2 * CAP, "&early=1");
    assert.ok(r.status === 413 || r.text.startsWith("READ ERROR"), JSON.stringify(r));
    await settle();
    const s = seen.get("early");
    assert.ok(!s?.complete, `the upstream took ${s?.bytes} bytes as a complete body`);
  });

  await test("a chunked body under the cap arrives whole (chunked, as on Workers)", async () => {
    const r = await send("under", "chunked", CAP - 1000);
    assert.equal(r.status, 200, JSON.stringify(r));
    assert.deepEqual(JSON.parse(r.text), { bytes: CAP - 1000 });
    const s = seen.get("under")!;
    assert.ok(s.complete && s.chunked);
  });

  await test("exactly the cap, chunked: passes", async () => {
    const r = await send("exact", "chunked", CAP);
    assert.equal(r.status, 200, JSON.stringify(r));
    assert.deepEqual(JSON.parse(r.text), { bytes: CAP });
  });

  await test("a fixed-length body keeps its Content-Length to the upstream", async () => {
    const r = await send("fixed", "fixed", 300_000);
    assert.equal(r.status, 200, JSON.stringify(r));
    const s = seen.get("fixed")!;
    assert.equal(s.length, "300000");
    assert.ok(!s.chunked && s.complete && s.bytes === 300_000);
  });

  await test("a fixed-length body over the cap: 413, nothing sent", async () => {
    const r = await send("fixedover", "fixed", 2 * CAP);
    assert.equal(r.status, 413, JSON.stringify(r));
    await settle();
    assert.ok(!seen.has("fixedover"));
  });
} finally {
  await mf.dispose();
  server.closeAllConnections();
  server.close();
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
