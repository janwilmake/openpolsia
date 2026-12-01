// Can OpenPolsia read the real CPU time of each invocation of a Worker
// Loader sandbox, from outside it? (phase 3, metering: src/usage.ts)
// The sandbox is loaded with `tails: [ctx.exports.Tail({ props: { company: "c1", app: "shop" } })]`; Tail stores
// each trace's cpuTime and wallTime in Store; /results shows them. Checked:
// a stateless fetch that burns CPU, one that only waits, and the same code
// as a Durable Object facet (class App) of a parent DO. Run check.mjs.
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

const CODE = `import { DurableObject } from "cloudflare:workers";
function burn(n) { let x = 0; for (let i = 0; i < n; i++) x += Math.sqrt(i) * Math.sin(i); return x; }
async function answer(request) {
  const u = new URL(request.url);
  const n = Number(u.searchParams.get("n") || 0);
  const wait = Number(u.searchParams.get("wait") || 0);
  if (wait) await new Promise((r) => setTimeout(r, wait));
  const x = burn(n);
  return new Response("ok " + n + " " + wait + " " + (x > 0));
}
export default { async fetch(request) { return answer(request); } };
export class App extends DurableObject { async fetch(request) { return answer(request); } }
`;

interface Env {
  LOADER: any;
  STORE: DurableObjectNamespace;
  HOST: DurableObjectNamespace;
}

function sandbox(env: Env, ctx: any) {
  return env.LOADER.get("tail-check-v2", () => ({
    compatibilityDate: "2026-11-01",
    mainModule: "main.js",
    modules: { "main.js": CODE },
    env: {},
    globalOutbound: null,
    tails: [ctx.exports.Tail({ props: { company: "c1", app: "shop" } })]
  }));
}

export class Tail extends WorkerEntrypoint<Env> {
  async tail(events: any[]) {
    const store = this.env.STORE.get(this.env.STORE.idFromName("all")) as any;
    for (const e of events) {
      const url = e?.event?.request?.url || null;
      await store.add({ props: (this.ctx as any).props, url, cpuTime: e.cpuTime, wallTime: e.wallTime, outcome: e.outcome, executionModel: e.executionModel, scriptName: e.scriptName, entrypoint: e.entrypoint, durableObjectId: e.durableObjectId || null, eventKeys: e.event ? Object.keys(e.event) : [] });
    }
  }
}

export class Store extends DurableObject<Env> {
  async add(row: unknown) {
    const list = ((await this.ctx.storage.get("rows")) as unknown[]) || [];
    list.push(row);
    await this.ctx.storage.put("rows", list.slice(-200));
  }
  async rows() {
    return ((await this.ctx.storage.get("rows")) as unknown[]) || [];
  }
}

export class Host extends DurableObject<Env> {
  async fetch(request: Request): Promise<Response> {
    const w = sandbox(this.env, this.ctx);
    const facet = (this.ctx as any).facets.get("f", () => ({ class: w.getDurableObjectClass("App") }));
    return facet.fetch(request);
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: any): Promise<Response> {
    try {
      return await route(request, env, ctx);
    } catch (e) {
      return new Response("threw: " + String((e as Error)?.stack || e), { status: 500 });
    }
  }
};

async function route(request: Request, env: Env, ctx: any): Promise<Response> {
  {
    const u = new URL(request.url);
    if (u.pathname === "/results") return Response.json(await (env.STORE.get(env.STORE.idFromName("all")) as any).rows());
    if (u.pathname === "/run") {
      const t0 = Date.now();
      const res = await sandbox(env, ctx).getEntrypoint(null, { limits: { cpuMs: 5000 } }).fetch(request);
      return new Response((await res.text()) + " wall " + (Date.now() - t0));
    }
    if (u.pathname === "/facet") {
      const t0 = Date.now();
      const res = await env.HOST.get(env.HOST.idFromName("h")).fetch(request);
      return new Response((await res.text()) + " wall " + (Date.now() - t0));
    }
    return new Response("not found", { status: 404 });
  }
}
