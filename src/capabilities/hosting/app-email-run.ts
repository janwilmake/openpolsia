// One email for an app's email handler, in its live version (apps.ts
// deliverEmail has what it does and answers; where the mail comes from:
// email/app-email.ts). Behind late() (late-part.ts), in the company's
// object. apps["x"]: what is private to CompanyApps, with its type.
import { reserveDailyCount } from "../email/mail";
import { CPU_CHARGE_MAX_MS, EDGE_CPU_MS } from "../../platform/usage";
import { cronDuration } from "./app-cron-runner";
import { APP_DAILY_REQUESTS, APP_EMAIL, MAIN_CLASS, MAIN_OBJECT, runCaptured, tracedCpu, type AppEnv, type CapturedLog } from "./app-serve";
import type { CompanyApps } from "./apps";
import { EMAIL_OP, OP_HEADER } from "./runtime-api";

type Kept = (why: string, level?: "warn" | "error") => Promise<{ ok: false }>;
interface Email {
  name: string;
  rule: string;
  body: ReadableStream<Uint8Array> | null;
  bytes: number;
  note?: string | null;
}
/** As in apps.ts: one object of a class */
interface ObjectRef {
  cls: string;
  name: string;
}
interface Limits {
  inHand: Map<string, number>;
  queueMs: number;
  runMs: number;
}

export async function deliverEmail(apps: CompanyApps, limits: Limits, email: Email): Promise<{ ok: boolean; rejected?: true }> {
  const { name, rule, body, bytes } = email;
  const kept: Kept = async (why, level = "warn") => {
    await body?.cancel().catch(() => {}); // (already read: nothing)
    return apps.emailKept(name, rule, why, level);
  };
  const target = apps.mailTarget(name);
  if ("error" in target) return kept(target.error);
  if (target.note) return kept(target.note);
  // Room for it (APP_EMAIL.atOnceBytes); one alone always fits
  const inHand = () => limits.inHand.get(name) || 0;
  const until = Date.now() + limits.queueMs;
  while (inHand() && inHand() + bytes > APP_EMAIL.atOnceBytes) {
    if (Date.now() >= until) return kept("the app has too many large emails in hand at once.");
    await new Promise((r) => setTimeout(r, 100));
  }
  limits.inHand.set(name, inHand() + bytes);
  try {
    return await run(apps, limits, email, kept);
  } finally {
    limits.inHand.set(name, inHand() - bytes);
  }
}

async function run(apps: CompanyApps, limits: Limits, { name, rule, body, note }: Email, kept: Kept): Promise<{ ok: boolean; rejected?: true }> {
  const env: AppEnv = "production";
  const rec = await apps["record"](name, env);
  const a = apps["app"](name);
  const v = rec.version ? apps["version"](rec.version.id) : undefined;
  if (!a || !v) return kept("the app changed just now.");
  if (apps["moveOut"].copying(name)) return kept("the app is moving to another company.");
  if (!rec.version!.loaderId) return kept("the app's code needs a saved card to run.");
  if (rec.budget) return kept("the company's monthly budget for apps is reached.");
  apps["writeRequests"]();
  const daily = APP_DAILY_REQUESTS[rec.tier];
  if (rec.overLimit || (Number.isFinite(daily) && !reserveDailyCount(apps["sql"], "app_request", daily))) return kept("the app's free requests for today are used up.");
  if (rec.tier !== "paid" && !(await apps["takeAccountRequest"]().catch(() => true))) return kept("the free requests of the owner's companies for today are used up.");
  const ask = (content: BodyInit | null) =>
    new Request("https://openpolsia.internal/__openpolsia/email", {
      method: "POST",
      headers: { [OP_HEADER]: EMAIL_OP, "Content-Type": "application/octet-stream" },
      body: content,
      redirect: "manual",
      duplex: "half"
    } as RequestInit);
  const main: ObjectRef = { cls: MAIN_CLASS, name: MAIN_OBJECT };
  const lines: CapturedLog[] = [];
  const started = Date.now();
  let facet = !!v.has_app_class;
  const run = (async (): Promise<Record<string, any>> => {
    const send = async (request: Request, obj?: ObjectRef) => {
      const res = await runCaptured(() => apps["runInSandbox"](a, env, v, request, undefined, obj), request, lines);
      return (await res.json().catch(() => ({ ok: false, error: `The app answered ${res.status} without a result.` }))) as Record<string, any>;
    };
    // "entry": "default": its email handler, else App "main"'s
    if (apps["entryDefault"](v)) facet = !!(await send(ask('{"probe":true}\n'))).noHandler;
    return send(ask(body), facet ? main : undefined);
  })().catch((e): Record<string, any> => ({ ok: false, error: String((e as Error)?.stack || (e as Error)?.message || e).slice(0, 2000) }));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const out = await Promise.race([
    run,
    new Promise<Record<string, any>>((r) => (timer = setTimeout(() => r({ ok: false, late: true, error: `Stopped after ${cronDuration(limits.runMs)} (the limit of one email).` }), limits.runMs + APP_EMAIL.graceMs)))
  ]);
  clearTimeout(timer);
  const ms = Date.now() - started;
  for (const l of lines) l.text = `email: ${l.text}`;
  if (note) lines.unshift({ at: started, level: "warn", text: `email: ${note}`, status: null });
  await apps["recordLogs"](name, env, lines);
  // Metered as a cron's run: a class App's on its AppHost
  if (!facet) apps["usage"].add(name, { requests: 1, cpu_ms: tracedCpu(apps["state"].exports) ? EDGE_CPU_MS : Math.min(Math.max(ms, 1), CPU_CHARGE_MAX_MS) });
  if (out.ok !== true) {
    const error = String(out.error || "The email handler failed.");
    // (No handler, an unreadable email, a full database: not the app's error)
    if (!out.noHandler && !out.unread) await apps["recordError"](name, env, `email: ${error}`);
    return kept(error.split("\n")[0].slice(0, 300), "error");
  }
  const rejected = typeof out.rejected === "string";
  await apps["recordLogs"](name, env, [{ at: Date.now(), level: "info", text: `email for ${rule}: ${rejected ? `refused by the app (setReject: ${out.rejected.replace(/\s+/g, " ").slice(0, 300)}), not kept, no bounce` : "handled by the app"} in ${ms}ms`, status: null }]);
  return { ok: true, ...(rejected ? { rejected: true as const } : {}) };
}
