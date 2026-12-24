// /status on the brand sites: is the platform up, checked live, and the
// incident history (incidents.ts). No third-party status service. Checks,
// at most once a minute per isolate (CACHE_MS; the answer also says
// max-age=60), each with its own time limit:
// - the worker: it answered;
// - the platform database (D1): SELECT 1;
// - file storage (R2): a HEAD of a key that doesn't exist (one class B
//   read), when the FILES binding is there.
// There is no KV binding. /status.json gives the same as JSON for monitors;
// both answer 503 while a check fails. While the platform's D1 is read-only
// (DB_READ_ONLY, db-read-only.ts) both say so ("readOnly": true), with 200:
// scripts/d1-move-eu.sh checks it before it copies anything.
import { INCIDENTS, type Incident } from "./incidents";
import { brandText, type Brand } from "./brand";
import { escapeHtml, type Env } from "./types";
import { D1_READ_ONLY_MESSAGE, isReadOnlyDb } from "./db-read-only";

export const STATUS_PATH = "/status";
export const STATUS_JSON_PATH = "/status.json";
const CACHE_MS = 60_000;
const CHECK_TIMEOUT_MS = 5_000;

export interface StatusCheck {
  name: string;
  ok: boolean;
  ms: number;
}
export interface StatusResult {
  ok: boolean;
  checkedAt: string;
  checks: StatusCheck[];
  incidents: Incident[];
  /** The platform's D1 refuses writes for a few minutes (db-read-only.ts) */
  readOnly?: true;
}

let last: { at: number; result: StatusResult } | null = null;

/** Forget the cached result (checks). */
export function forgetStatus(): void {
  last = null;
}

async function timed(name: string, run: () => Promise<unknown>): Promise<StatusCheck> {
  const t0 = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([run(), new Promise((_, reject) => (timer = setTimeout(() => reject(new Error("timeout")), CHECK_TIMEOUT_MS)))]);
    return { name, ok: true, ms: Date.now() - t0 };
  } catch (e) {
    console.log("status check failed", name, String((e as Error)?.message || e).slice(0, 120));
    return { name, ok: false, ms: Date.now() - t0 };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** The checks, run now (or the result of the last minute). */
export async function statusChecks(env: Pick<Env, "DB" | "FILES">, now = Date.now()): Promise<StatusResult> {
  if (last && now - last.at < CACHE_MS) return last.result;
  const checks = [
    { name: "Sites, apps and MCP", ok: true, ms: 0 },
    await timed("Database", () => env.DB.prepare("SELECT 1 AS ok").first()),
    ...(env.FILES ? [await timed("File storage", () => env.FILES!.head("status/probe"))] : [])
  ];
  const result: StatusResult = { ok: checks.every((c) => c.ok), checkedAt: new Date(now).toISOString(), checks, incidents: INCIDENTS, ...(isReadOnlyDb(env.DB) ? { readOnly: true as const } : {}) };
  last = { at: now, result };
  return result;
}

const day = (iso: string) => {
  const d = new Date(iso);
  return isNaN(d.getTime()) ? iso : d.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
};

/** The page (written for OpenPolsia; brandText renames it). */
export function statusPageHTML(r: StatusResult, brand: Brand): string {
  const rows = r.checks.map((c) => `<tr><td>${escapeHtml(c.name)}</td><td class="${c.ok ? "up" : "down"}">${c.ok ? "Up" : "Down"}</td><td class="ms">${c.ok && c.ms ? `${c.ms} ms` : ""}</td></tr>`).join("");
  const incidents = r.incidents.length
    ? `<table>${r.incidents
        .map((i) => `<tr><td>${escapeHtml(day(i.start))}${i.end ? "" : " <span class=\"down\">ongoing</span>"}</td><td><strong>${escapeHtml(i.title)}</strong><br>${escapeHtml(i.summary)}</td></tr>`)
        .join("")}</table>`
    : `<p>No incidents.</p>`;
  return brandText(
    `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Status — OpenPolsia</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { font-family: Georgia, 'Times New Roman', serif; color: #111; background: #fff; }
    .container { max-width: 860px; margin: 0 auto; padding: 40px 24px 60px; }
    .header { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 48px; }
    .header h1 { font-size: 42px; font-weight: 700; letter-spacing: -0.5px; }
    .header a, .footer, table, p.when { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; }
    .header a { font-size: 15px; color: #111; text-underline-offset: 3px; }
    h2 { font-size: 28px; font-weight: 700; margin-bottom: 8px; }
    h3 { font-size: 20px; font-weight: 700; margin: 36px 0 10px; }
    p { font-size: 17px; line-height: 1.6; color: #222; }
    p.when { font-size: 14px; color: #666; margin-bottom: 20px; }
    table { width: 100%; border-collapse: collapse; font-size: 15px; line-height: 1.45; color: #222; }
    td { text-align: left; vertical-align: top; padding: 8px 12px 8px 0; border-top: 1px solid #e4e4e4; }
    td:first-child { width: 40%; }
    .up { color: #2f7a4f; font-weight: 600; }
    .down { color: #b3261e; font-weight: 600; }
    .ms { color: #666; text-align: right; }
    .divider { border: none; border-top: 1px solid #ddd; margin: 60px 0 24px; }
    .footer { font-size: 14px; color: #555; display: flex; gap: 24px; flex-wrap: wrap; }
    .footer a { color: #111; text-underline-offset: 2px; }
    @media (prefers-color-scheme: dark) {
      body { background: #1a1a1a; color: #e0e0e0; }
      .header a, .footer a { color: #e0e0e0; }
      p, table { color: #ccc; }
      p.when, .ms, .footer { color: #999; }
      td { border-top-color: #333; }
      .up { color: #7fc79c; }
      .down { color: #f08a80; }
      .divider { border-top-color: #333; }
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h1>Open Polsia</h1>
      <a href="/">Home</a>
    </div>
    <h2>${r.ok ? "All systems up" : "Something is down"}</h2>
    <p class="when">Checked ${escapeHtml(r.checkedAt.slice(0, 16).replace("T", " "))} UTC, at most once a minute. <a href="/status.json">JSON</a></p>
    ${r.readOnly ? `<p>${escapeHtml(D1_READ_ONLY_MESSAGE)} Sites and apps stay up; signing in and saving changes wait.</p>` : ""}
    <table>${rows}</table>
    <h3>Incidents</h3>
    ${incidents}
    <hr class="divider" />
    <div class="footer">
      <a href="/security">Security</a>
      <a href="/privacy">Privacy</a>
      <a href="/terms">Terms</a>
      <a href="https://github.com/janwilmake/openpolsia">Source</a>
    </div>
  </div>
</body>
</html>`,
    brand
  );
}

/** GET /status and /status.json */
export async function handleStatus(env: Env, path: string, brand: Brand): Promise<Response> {
  const r = await statusChecks(env);
  const status = r.ok ? 200 : 503;
  const headers = { "Cache-Control": "public, max-age=60" };
  if (path === STATUS_JSON_PATH) return Response.json(r, { status, headers });
  return new Response(statusPageHTML(r, brand), { status, headers: { ...headers, "Content-Type": "text/html;charset=utf-8" } });
}
