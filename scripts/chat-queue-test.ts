// The founder's email queue and chat turns in the company DO (from the
// review of PR #81), run by node scripts/check.mjs chat:
// - two drains on one instance answer a queued email once
// - after a restart a new instance tries again with the same run id; after
//   3 cut-off tries the founder is told it couldn't be answered
// - an email that waits while another turn writes: once its turn has the
//   lock, its message is the last row before its own run, so its history
//   ends with the founder's email (not with the other turn's last words)
// Runs the real CompanyDO methods on Node's SQLite and an in-memory
// storage; the AI part of a turn (startChatTurn) is a stub.
import { DatabaseSync } from "node:sqlite";
import { CompanyDO } from "../src/company-do";
import { buildChatHistory } from "../src/admin-run";
import { chatAt, chatRunWriter } from "../src/chat-log";

let fails = 0;
const ok = (c: unknown, m: string, d?: unknown) => {
  console.log((c ? "  ok   " : "  FAIL ") + m + (c || d === undefined ? "" : "  " + JSON.stringify(d)));
  if (!c) fails++;
};

function storage() {
  const kv = new Map<string, any>();
  let alarm: number | null = null;
  const db = new DatabaseSync(":memory:");
  const sql = {
    exec(q: string, ...a: any[]) {
      const sel = /^\s*SELECT/i.test(q);
      if (!sel && !a.length) {
        db.exec(q);
        return Object.assign([], { toArray: () => [], one: () => undefined });
      }
      const st = db.prepare(q);
      const rows = sel ? (st.all(...a) as any[]).map((r) => ({ ...r })) : (st.run(...a), []);
      return Object.assign(rows, { toArray: () => rows, one: () => rows[0] });
    }
  };
  return {
    kv,
    db,
    sql,
    get: async (k: string) => structuredClone(kv.get(k)),
    put: async (k: string, v: any) => {
      kv.set(k, structuredClone(v));
    },
    getAlarm: async () => alarm,
    setAlarm: async (t: number) => {
      alarm = t;
    }
  };
}
function makeDO(st: ReturnType<typeof storage>) {
  const waits: Promise<unknown>[] = [];
  const ctx = { storage: st, waitUntil: (p: Promise<unknown>) => waits.push(p), id: { toString: () => "x" } };
  // The class fields (locks, maps), without the constructor's setup
  const d: any = new (class extends (CompanyDO as any) {
    constructor() {
      super();
    }
  } as any)();
  d.ctx = ctx;
  d.env = {};
  d.notifySSE = () => {};
  return { d, waits };
}

async function main() {
  console.log("founder emails: the queue and their turns");
  {
    const st = storage();
    const { d } = makeDO(st);
    let calls = 0;
    let finish!: () => void;
    d.founderEmailTurn = async () => {
      calls++;
      await new Promise<void>((r) => (finish = r));
      return { ok: true, emailed: true };
    };
    d.keepFounderEmailAlarm = async () => {};
    await d.queueFounderEmail({ content: "hi", subject: "s" });
    const p1 = d.drainFounderEmails();
    const p2 = d.drainFounderEmails();
    await new Promise((r) => setTimeout(r, 10));
    finish();
    await Promise.all([p1, p2]);
    ok(calls === 1, "same instance: two drains answer the email once", calls);
    ok(!(st.kv.get("founderEmailQueue") || []).length, "the queue is empty after");
  }
  {
    // Restarts mid-turn: each new instance tries again with the same run
    // id; the 4th time the founder is told it couldn't be answered
    const st = storage();
    const tries: { runId: string; gaveUp: boolean }[] = [];
    const hung = async (_b: any, runId: string, gaveUp = false) => {
      tries.push({ runId, gaveUp });
      return gaveUp ? { ok: true, emailed: true } : new Promise(() => {});
    };
    const a = makeDO(st).d;
    a.keepFounderEmailAlarm = async () => {};
    a.founderEmailTurn = hung;
    await a.queueFounderEmail({ content: "hi", subject: "s" });
    void a.drainFounderEmails();
    await new Promise((r) => setTimeout(r, 10));
    for (let i = 0; i < 4; i++) {
      const b = makeDO(st).d;
      b.keepFounderEmailAlarm = async () => {};
      b.founderEmailTurn = hung;
      await Promise.race([b.drainFounderEmails(), new Promise((r) => setTimeout(r, 10))]);
    }
    ok(new Set(tries.map((t) => t.runId)).size === 1, "every retry uses the same run id", tries);
    ok(
      tries.length === 4 && tries.slice(0, 3).every((t) => !t.gaveUp) && tries[3].gaveUp && !(st.kv.get("founderEmailQueue") || []).length,
      "3 tries at most; then the founder is told (once) and the email leaves the queue",
      tries
    );
  }
  {
    // An email arrives while a dashboard turn (run A) still writes
    const st = storage();
    st.db.exec("CREATE TABLE chat_message (id TEXT PRIMARY KEY, role TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'message', content TEXT NOT NULL, created_at TEXT NOT NULL, task_id TEXT, source TEXT, run_id TEXT)");
    const { d } = makeDO(st);
    st.sql.exec("INSERT INTO chat_message (id, role, content, run_id, created_at) VALUES ('u1', 'user', 'Build me a page', 'A', ?)", chatAt(st.sql));
    const turnA = chatRunWriter(st.sql, { runId: "A" });
    turnA.start();
    turnA.textDelta("Let me look.");
    const releaseA = d.chatLock.tryTake();
    let historyAtStart: any[] = [];
    d.startChatTurn = async () => {
      historyAtStart = buildChatHistory(st.sql);
      return { response: new Response(""), reply: Promise.resolve("ok") };
    };
    const meta = { companyId: "c1", companySlug: "acme", companyName: "Acme", companyUserId: "u" };
    const emailTurn = d.chatTurn("Also: what's my domain?", meta, "email", "E");
    await new Promise((r) => setTimeout(r, 10));
    ok(
      (st.db.prepare("SELECT COUNT(*) AS n FROM chat_message WHERE run_id = 'E' AND role = 'user'").get() as any).n === 1,
      "the email shows in the chat at once, while it waits for its turn"
    );
    // Turn A goes on after the email came in, then ends
    turnA.closeText(false);
    turnA.textDelta("Done, the page is live.");
    turnA.finish();
    releaseA();
    await emailTurn;
    const last = historyAtStart[historyAtStart.length - 1];
    ok(last && last.role === "user" && /what's my domain/.test(last.content), "its turn's history ends with the founder's email", historyAtStart.map((m) => m.role + ": " + m.content.slice(0, 50)));
    ok(
      historyAtStart.some((m) => m.role === "assistant" && /Done, the page is live/.test(m.content)),
      "and has the other turn's whole reply before it",
      historyAtStart
    );
    const order = (st.db.prepare("SELECT id, run_id, role FROM chat_message WHERE type = 'message' ORDER BY created_at").all() as any[]).map((r) => r.run_id + ":" + r.role);
    ok(order[order.length - 1] === "E:user" && order.filter((x) => x === "E:user").length === 1, "the email is stored once, after the other turn's rows", order);
  }
  console.log(fails ? `\n${fails} queue check(s) failed` : "\nall queue checks passed");
}
main().then(
  () => process.exit(fails ? 1 : 0),
  (e) => {
    console.error(e);
    process.exit(1);
  }
);
