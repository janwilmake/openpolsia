// Shared by the tests of the recipe templates in skills/ (grow's short
// links, survey and waitlist; add-support): a recipe's files exactly as the
// skill serves them ("## apps/<app>/<file>" and its code block), deployed
// to a company's preview with scripts/app-fakes.ts (the app code really
// runs; the Worker Loader, AppHosts and SQLite are fakes), requests to it,
// its database, logs and crons, and Resend and env.AI faked.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fakeCompany } from "./app-fakes";
import { readAppLogs } from "../src/capabilities/hosting/app-logs";

let passed = 0;
let failed = 0;
export async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 10).join("\n  "));
  }
}
export function done() {
  console.log(`\n${passed} passed, ${failed} failed`);
  // Timers of the fakes (a cron run's timeout) would keep Node waiting
  process.exit(failed ? 1 : 0);
}

export const ROOT = process.env.OP_ROOT || process.cwd();
export const skillFile = (skill: string, f: string) => readFileSync(join(ROOT, "skills", skill, f), "utf8");

/** A recipe's files, as the skill serves them: each "## apps/<app>/<file>" heading and its code block */
export function recipeFiles(skill: string, f: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of skillFile(skill, f).matchAll(/^## apps\/[^/\s]+\/(\S+)\n\n```[a-z]*\n([\s\S]*?)\n```$/gm)) {
    assert.ok(!(m[1] in out), `${f}: ${m[1]} once`);
    out[m[1]] = m[2] + "\n";
  }
  return out;
}

/** Replace a part of a template (it must be there) */
export function swap(code: string, from: string | RegExp, to: string): string {
  assert.ok(typeof from === "string" ? code.includes(from) : from.test(code), `the template has ${from}`);
  return code.replace(from, to);
}

// ---------- Resend, faked ----------

export const emails: any[] = [];
let resendDown = false;
export const setResendDown = (down: boolean) => (resendDown = down);
globalThis.fetch = (async (input: any, init?: any) => {
  const req = new Request(input, init);
  const u = new URL(req.url);
  if (u.hostname === "api.resend.com" && u.pathname === "/emails") {
    if (resendDown) return Response.json({ message: "down" }, { status: 500 });
    emails.push(await req.json());
    return Response.json({ id: `email_${emails.length}` });
  }
  throw new Error("no internet in tests: " + u.hostname);
}) as typeof fetch;

export const form = (fields: Record<string, string>) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });

export const PREVIEW_HOST = (app: string) => `${app}--preview-abcd1234--acme.openpolsia.app`;

/** A company with one app of a recipe, deployed to its preview. ai: env.AI.run's answer. */
export async function setup(app: string, appFiles: Record<string, string>, o: { ai?: (model: string, inputs: any) => any } = {}) {
  const c = fakeCompany();
  if (o.ai) c.hosts.exports.AppAI = () => ({ run: async (model: string, inputs: any) => o.ai!(model, inputs) });
  for (const [p, content] of Object.entries(appFiles)) c.write(`apps/${app}/${p}`, content);
  const out: any = await c.apps.deploy({ name: app }, "acme");
  assert.equal(out.error, undefined, String(out.error));
  let n = 0;
  const req = async (path: string, init: RequestInit & { ip?: string; origin?: string; ua?: string } = {}) => {
    const headers = new Headers(init.headers);
    headers.set("cf-connecting-ip", init.ip ?? `203.0.113.${++n % 250}`);
    if (init.ua) headers.set("user-agent", init.ua);
    if (init.origin) headers.set("origin", init.origin);
    else if (!headers.has("sec-fetch-site")) headers.set("sec-fetch-site", "same-origin");
    const r = await c.apps.serve(app, "preview", new Request(`https://${PREVIEW_HOST(app)}${path}`, { ...init, headers, redirect: "manual" }));
    assert.equal(r.error, undefined, String(r.error));
    return r.response!;
  };
  const rows = async (sql: string) => {
    const q = (await c.apps.queryDb({ name: app, env: "preview", sql })) as any;
    assert.equal(q.error, undefined, String(q.error));
    return q.rows as any[];
  };
  const logs = async () => {
    await c.hosts.settle();
    c.apps.flushLogs();
    return readAppLogs(c.sql, { app, env: "preview", limit: 200 }).map((l) => `${l.level} ${l.text}`);
  };
  const cron = async (name: string) => (await c.apps.runCronNow({ app, name, env: "preview" })) as any;
  return { c, out, req, rows, logs, cron };
}
