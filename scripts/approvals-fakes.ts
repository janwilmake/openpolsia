// /approvals with test data for its checks (approvals-instant-test.ts): the
// real handleApprovals, the migrations on Node's SQLite as D1, and per company
// an object that keeps its cards in SQLite and decides them with the real code
// (linkCardDecision, postSeenOf, postsWaiting); only the network a post goes
// to is pretend. D1 and the object can take a while per call (lag; claim: the
// object, from a decision until its card says "sending"), as they do away from
// Node, and each call is counted.
import { readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { handleApprovals } from "../src/platform/approvals";
import { CARD_TABLE_SQL, createCard, listCards } from "../src/platform/cards";
import { linkCardDecision } from "../src/capabilities/payments/stripe-approval-link";
import { postSeenOf, postsWaiting } from "../src/capabilities/social/post-approval";

export const SECRET = "test-better-auth-secret-0123456789abcdef";
const ROOT = process.env.OP_ROOT || process.cwd();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function approvalsWorld() {
  const main = new DatabaseSync(":memory:");
  main.exec(`CREATE TABLE "company" (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, slug TEXT, description TEXT, method TEXT, source_input TEXT, created_at TEXT, active INTEGER, activated_at TEXT)`);
  // (one that needs a table this has not is left out: /approvals reads none of those)
  for (const f of readdirSync(join(ROOT, "migrations")).filter((f) => f.endsWith(".sql")).sort()) for (const s of [readFileSync(join(ROOT, "migrations", f), "utf8")]) try { main.exec(s); } catch {}
  const at = new Date().toISOString();
  main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u1', 'Olive', 'owner@example.com', 1, ?, ?)`).run(at, at);

  const w = {
    main,
    lag: { d1: 0, object: 0, claim: 0 },
    /** The companies whose object can't be reached now */
    down: new Set<string>(),
    /** ... and those whose object never answers */
    silent: new Set<string>(),
    calls: { d1: 0, object: 0 },
    signedIn: true,
    /** What a network does with a post, by its text */
    publish: async (_text: string): Promise<{ url: string } | { error: string }> => ({ url: "https://x.com/acme/status/1" }),
    published: [] as string[],
    waits: [] as Promise<unknown>[],
    q: (sql: string, ...a: any[]) => (main.prepare(sql).all(...a) as any[]).map((r) => ({ ...r })),
    company,
    post,
    act,
    stripe,
    ask,
    serve,
    env: null as any,
    objects: {} as Record<string, any>
  };
  const d1 = (): any => {
    const stmt = (q: string, args: any[] = []): any => {
      const go = async <T>(f: () => T): Promise<T> => {
        w.calls.d1++;
        if (w.lag.d1) await sleep(w.lag.d1);
        return f();
      };
      const all = () => (main.prepare(q).all(...args) as any[]).map((r) => ({ ...r }));
      return {
        bind: (...a: any[]) => stmt(q, a.map((x) => (x === undefined ? null : typeof x === "boolean" ? +x : x))),
        first: (col?: string) => go(() => ((r) => (r ? (col ? r[col] : r) : null))(all()[0])),
        all: () => go(() => ({ results: all(), success: true, meta: {} })),
        run: () => go(() => ({ success: true, results: [], meta: { changes: Number(main.prepare(q).run(...args).changes) } })),
        now: all
      };
    };
    return { prepare: (q: string) => stmt(q), batch: async (l: any[]) => l.map((s) => ({ results: s.now(), meta: {} })) };
  };
  const DB = d1();

  function company(id: string, name: string, x = true) {
    main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES (?, 'u1', ?, ?, 'describe', ?, 1)`).run(id, name, id, at);
    if (x) main.prepare(`INSERT INTO social_account (company_id, network, account_id, handle, token_enc, connected_at, updated_at, account_key) VALUES (?, 'x', ?, ?, 't', ?, ?, 'main')`).run(id, id, `@${id}`, at, at);
    const db = new DatabaseSync(":memory:");
    db.exec(CARD_TABLE_SQL);
    const sql = { exec: (q: string, ...a: any[]) => db.prepare(q).all(...a.map((v) => (v === undefined ? null : v))) as any[] };
    for (const c of ["proposed_by", "decided_by", "decided_via"]) try { db.exec(`ALTER TABLE card ADD COLUMN ${c} TEXT`); } catch {}
    const publisher: any = {
      connected: async (c: string[]) => c,
      cantPost: () => null,
      label: () => "X",
      mediaFingerprint: async () => ({}),
      publish: async (_n: string, text: string) => {
        const r = await w.publish(text);
        if ("url" in r) w.published.push(text);
        return r;
      }
    };
    const deps: any = { sender: { sql }, site: async () => ({ slug: id }), actions: () => ({}), publisher };
    const rpc = <A extends any[], T>(f: (...a: A) => Promise<T> | T) => async (...a: A): Promise<T> => {
      w.calls.object++;
      if (w.lag.object) await sleep(w.lag.object);
      if (w.silent.has(id)) await new Promise(() => {});
      if (w.down.has(id)) throw new Error("the object can't be reached");
      return f(...a);
    };
    w.objects[id] = {
      sql,
      mcpAppData: rpc(async () => (void postsWaiting(DB, id, sql), { cards: listCards(sql).filter((c) => c.status === "pending" || c.status === "sending") })),
      mcpPostSeen: rpc((_c: any, card: string) => postSeenOf(sql, publisher, card)),
      mcpLinkCardDecision: rpc(async (_c: any, card: string, decision: any, by?: string, via = "link", seen?: string, markOnly?: boolean, approver?: string) => {
        if (w.lag.claim) await sleep(w.lag.claim);
        return linkCardDecision({ sql, deps: { ...deps, approver }, id: card, decision, by, via, seen, markOnly });
      })
    };
  }
  /** A waiting post; its id on /approvals */
  async function post(companyId: string, text: string, ageMin = 1, payload: Record<string, unknown> = {}): Promise<string> {
    const { sql } = w.objects[companyId];
    const out = createCard(sql, companyId as any, { kind: "post", title: text.slice(0, 40), body: text, payload: { text, channels: ["x"], ...payload } });
    if ("error" in out) throw new Error(out.error);
    sql.exec("UPDATE card SET created_at = ? WHERE id = ?", new Date(Date.now() - ageMin * 60_000).toISOString(), out.card.id);
    await postsWaiting(DB, companyId, sql);
    return w.q("SELECT id FROM confirmation WHERE card_id = ?", out.card.id)[0].id;
  }
  /** Something else that waits, with Approve in the list; what it is for doesn't exist, so approving it fails with a reason */
  function act(companyId: string, title: string, ageMin = 1): string {
    const id = "cf_" + Buffer.from(crypto.getRandomValues(new Uint8Array(12))).toString("base64url");
    main.prepare(`INSERT INTO confirmation (id, user_id, company_id, kind, title, payload, status, created_at, expires_at) VALUES (?, 'u1', ?, 'act', ?, '{"action":"none"}', 'pending', ?, ?)`).run(id, companyId, title, Date.now() - ageMin * 60_000, Date.now() + 86400_000);
    return id;
  }

  /** A live Stripe request: Review, never Approve in the list */
  function stripe(companyId: string, title: string, ageMin = 1): string {
    const { sql } = w.objects[companyId];
    const out = createCard(sql, companyId as any, { kind: "decision", title, body: "", payload: { _action: "stripe_live_request", _req: { method: "POST", path: "/v1/refunds", query: "", body: "charge=ch_1&amount=500" }, _currency: "eur", what: "charge: ch_1\namount: 500" } }, "operator", { allowAction: true });
    if ("error" in out) throw new Error(out.error);
    const id = "cf_" + Buffer.from(crypto.getRandomValues(new Uint8Array(12))).toString("base64url");
    main.prepare(`INSERT INTO confirmation (id, user_id, company_id, kind, card_id, grant_id, status, created_at, expires_at) VALUES (?, 'u1', ?, 'card', ?, 'g1', 'pending', ?, ?)`).run(id, companyId, out.card.id, Date.now() - ageMin * 60_000, Date.now() + 86400_000);
    return id;
  }

  w.env = { DB, BETTER_AUTH_SECRET: SECRET, X_CLIENT_ID: "x", X_CLIENT_SECRET: "x", COMPANY_DO: { idFromName: (n: string) => n, get: (n: string) => w.objects[n] } };
  const auth: any = { api: { getSession: async () => (w.signedIn ? { user: { id: "u1", email: "owner@example.com", name: "Olive" } } : null) } };
  async function ask(url: string, init: RequestInit = {}): Promise<Response> {
    const u = new URL(url, "https://openpolsia.com");
    return (await handleApprovals(new Request(u, init), w.env, u, auth, { waitUntil: (p: Promise<unknown>) => void w.waits.push(p) } as any)) ?? new Response("Not here", { status: 404 });
  }
  /** The same on a port, for a browser. before: what a check does to a request first ("drop": no answer) */
  async function serve(before: (method: string, path: string) => unknown = () => null, port = 0) {
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      if ((await before(req.method!, req.url!)) === "drop") return void req.socket.destroy();
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
      const r = await ask(`http://localhost:${(server.address() as any).port}${req.url}`, { method: req.method, headers, ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) }).catch((e) => new Response(String(e), { status: 500 }));
      res.writeHead(r.status, Object.fromEntries(r.headers));
      res.end(Buffer.from(await r.arrayBuffer()));
    });
    await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
    return { origin: `http://localhost:${(server.address() as any).port}`, close: () => (server.closeAllConnections(), server.close()) };
  }
  return w;
}
