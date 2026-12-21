// Screenshots and PDFs on Cloudflare's Browser Rendering, for apps and for
// the agent:
//
// - env.BROWSER of a worker app (openpolsia.json "browser": true): an RPC
//   stub of AppBrowser (from ctx.exports, see sandboxBindings in
//   app-serve.ts) with props { companyId, app, env, tier } the app can't
//   change. Each call answers the file's bytes (a Uint8Array):
//
//     const pdf = await env.BROWSER.pdf({ html: invoiceHtml, format: "a4" });
//     return new Response(pdf, { headers: { "Content-Type": "application/pdf" } });
//     const png = await env.BROWSER.screenshot({ url: "https://example.com", device: "phone" });
//
// - screenshotPage, the agent's MCP tool: how a page (an app's preview or
//   live address, or any public page) looks on a desktop or a phone, as an
//   image in the chat.
//
// The browser runs on Cloudflare's network, not OpenPolsia's, so it can't
// reach anything private of ours. On our side, only http(s) addresses with
// a public host name are sent to it (no IP addresses, private names,
// metadata hosts or OpenPolsia's own site; the companies' apps on
// openpolsia.app are fine). The page's own requests (images, scripts) to
// files, localhost and private IP ranges are blocked best-effort with
// rejectRequestPattern (REJECT_REQUESTS). Limits per render: HTML up to
// 2 MB, the page load up to 20 s, the file up to 10 MB.
//
// Costs: Browser Rendering's browser time (X-Browser-Ms-Used, else the
// time the call took) at $0.09 per browser hour, metered for the company's
// monthly budget (usage.ts browser_ms); and BROWSER_DAILY renders per
// company and UTC day (apps and the agent together, D1 daily_cap).
//
// It uses the REST API's quick actions (/pdf, /screenshot): the worker's
// compatibility date (2024-12-01) is older than the browser binding's
// quickAction needs (2026-03-24), and a binding would need puppeteer. Setup:
// the Worker secrets CF_ACCOUNT_ID (already there for reconciliation) and
// CF_BROWSER_TOKEN, an API token with "Browser Rendering: Edit".

import { WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "../../platform/types";
import type { AppEnv, Tier } from "./app-serve";
import { reserveDailyLimit } from "../../platform/caps";
import { usageBuffer, companySink } from "../../platform/usage";
import { hostBlockReason, readCapped } from "../../platform/net-guard";
import { onSitesDomain } from "../../platform/hosts";
import { regionEnv } from "../../platform/region-files";

declare module "../../platform/types" {
  interface Env {
    /** Cloudflare API token with "Browser Rendering: Edit" (app-browser.ts);
     *  the account is CF_ACCOUNT_ID */
    CF_BROWSER_TOKEN?: string;
  }
}

/** Renders per company and UTC day (apps and screenshotPage together). */
export const BROWSER_DAILY: Record<Tier, number> = { free: 10, paid: 200 };
export const BROWSER_MAX_HTML = 2 * 1024 * 1024;
export const BROWSER_MAX_OUTPUT = 10 * 1024 * 1024;
/** The page load (gotoOptions.timeout), and the whole call. */
export const BROWSER_LOAD_MS = 20_000;
export const BROWSER_CALL_MS = 45_000;

export const DEVICES = {
  desktop: { width: 1280, height: 800, deviceScaleFactor: 1 },
  phone: { width: 390, height: 844, deviceScaleFactor: 2 }
} as const;
const WAIT_UNTIL = ["load", "domcontentloaded", "networkidle0", "networkidle2"] as const;
const PDF_FORMATS = ["a4", "a5", "a3", "letter", "legal"] as const;
const SHOT_TYPES = ["png", "jpeg", "webp"] as const;
/** The page's own requests to block (best effort; the browser is
 *  Cloudflare's, this is a second fence): files, localhost, IP literals in
 *  private ranges (10/8, 127/8, 0/8, 169.254/16, 192.168/16, 172.16/12,
 *  100.64/10 CGNAT) and any IPv6 literal. How Cloudflare reads these
 *  strings isn't documented, so each pattern comes twice: "/re/" (read as a
 *  regex literal; taken as plain regex source it can never match, since
 *  "/" comes before "^") and "(re)" (plain source; with its first and last
 *  character cut off it is still re). None of the forms can block more. */
const REJECT_SOURCES = [
  "^file:",
  "^https?:\\/\\/(localhost|0\\.|10\\.|127\\.|169\\.254\\.|192\\.168\\.|172\\.(1[6-9]|2[0-9]|3[01])\\.|100\\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\\.|\\[)"
];
export const REJECT_REQUESTS = REJECT_SOURCES.flatMap((re) => [`/${re}/`, `(${re})`]);

export class BrowserError extends Error {}

/** Why this address isn't rendered, or null when it may be. */
export function renderUrlBlockReason(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "that isn't a URL";
  }
  return urlBlockReason(u);
}

function urlBlockReason(u: URL): string | null {
  if (u.protocol !== "https:" && u.protocol !== "http:") return "only http:// and https:// addresses";
  if (u.username || u.password) return "no user name or password in the address";
  if (u.port && u.port !== "443" && u.port !== "80") return "only the default ports";
  // The companies' apps (openpolsia.app, firmkit.cloud) are public pages
  if (onSitesDomain(u.hostname)) return null;
  const blocked = hostBlockReason(u.hostname);
  return blocked ? blocked.replace("isn't reachable from bash", "isn't rendered") : null;
}

export interface PdfOptions {
  url?: string;
  html?: string;
  format?: (typeof PDF_FORMATS)[number];
  landscape?: boolean;
  printBackground?: boolean;
  margin?: { top?: string; right?: string; bottom?: string; left?: string };
  scale?: number;
  waitUntil?: (typeof WAIT_UNTIL)[number];
}
export interface ScreenshotOptions {
  url?: string;
  html?: string;
  device?: keyof typeof DEVICES;
  width?: number;
  height?: number;
  fullPage?: boolean;
  type?: (typeof SHOT_TYPES)[number];
  quality?: number;
  waitUntil?: (typeof WAIT_UNTIL)[number];
}

const PDF_KEYS = new Set(["url", "html", "format", "landscape", "printBackground", "margin", "scale", "waitUntil"]);
const SHOT_KEYS = new Set(["url", "html", "device", "width", "height", "fullPage", "type", "quality", "waitUntil"]);

/** The request body for Browser Rendering, or why not. */
export function renderBody(kind: "pdf" | "screenshot", raw: unknown): { body: Record<string, unknown>; contentType: string } | { error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: `Give an object: { url } or { html }.` };
  const o = raw as Record<string, unknown>;
  const keys = kind === "pdf" ? PDF_KEYS : SHOT_KEYS;
  const extra = Object.keys(o).filter((k) => !keys.has(k));
  if (extra.length) return { error: `Unknown option${extra.length > 1 ? "s" : ""} ${extra.slice(0, 3).join(", ")}. Options: ${[...keys].join(", ")}.` };
  if ((o.url === undefined) === (o.html === undefined)) return { error: "Give url or html, one of them." };
  const body: Record<string, unknown> = {};
  if (o.url !== undefined) {
    if (typeof o.url !== "string") return { error: "url must be a string." };
    let u: URL;
    try {
      u = new URL(o.url);
    } catch {
      return { error: "That address isn't rendered: that isn't a URL." };
    }
    const why = urlBlockReason(u);
    if (why) return { error: `That address isn't rendered: ${why}.` };
    // The address as we checked it (parsed), never the raw text
    body.url = u.href;
  } else {
    if (typeof o.html !== "string" || !o.html) return { error: "html must be a non-empty string." };
    if (new TextEncoder().encode(o.html).length > BROWSER_MAX_HTML) return { error: `html is larger than ${BROWSER_MAX_HTML / 1024 / 1024} MB.` };
    body.html = o.html;
  }
  if (o.waitUntil !== undefined && !(WAIT_UNTIL as readonly unknown[]).includes(o.waitUntil)) return { error: `waitUntil must be one of ${WAIT_UNTIL.join(", ")}.` };
  body.gotoOptions = { waitUntil: o.waitUntil || "networkidle2", timeout: BROWSER_LOAD_MS };
  body.rejectRequestPattern = REJECT_REQUESTS;
  if (kind === "pdf") {
    if (o.format !== undefined && !(PDF_FORMATS as readonly unknown[]).includes(o.format)) return { error: `format must be one of ${PDF_FORMATS.join(", ")}.` };
    if (o.landscape !== undefined && typeof o.landscape !== "boolean") return { error: "landscape must be true or false." };
    if (o.printBackground !== undefined && typeof o.printBackground !== "boolean") return { error: "printBackground must be true or false." };
    if (o.scale !== undefined && !(typeof o.scale === "number" && o.scale >= 0.1 && o.scale <= 2)) return { error: "scale must be a number from 0.1 to 2." };
    let margin: Record<string, string> | undefined;
    if (o.margin !== undefined) {
      if (!o.margin || typeof o.margin !== "object" || Array.isArray(o.margin)) return { error: 'margin is { top, right, bottom, left }, e.g. { top: "2cm" }.' };
      margin = {};
      for (const [k, v] of Object.entries(o.margin as Record<string, unknown>)) {
        if (!["top", "right", "bottom", "left"].includes(k) || typeof v !== "string" || !/^\d{1,3}(\.\d{1,2})?(px|in|cm|mm)?$/.test(v)) return { error: 'margin is { top, right, bottom, left } with values like "2cm", "0.5in" or "20px".' };
        margin[k] = v;
      }
    }
    body.pdfOptions = {
      format: o.format || "a4",
      landscape: !!o.landscape,
      printBackground: o.printBackground !== false,
      ...(margin ? { margin } : {}),
      ...(o.scale !== undefined ? { scale: o.scale } : {}),
      timeout: BROWSER_LOAD_MS
    };
    return { body, contentType: "application/pdf" };
  }
  if (o.device !== undefined && !Object.prototype.hasOwnProperty.call(DEVICES, o.device as string)) return { error: "device must be desktop or phone." };
  const device = DEVICES[(o.device as keyof typeof DEVICES) || "desktop"];
  const dim = (k: "width" | "height", def: number) => {
    const v = o[k];
    if (v === undefined) return def;
    return Number.isInteger(v) && (v as number) >= 200 && (v as number) <= 2400 ? (v as number) : null;
  };
  const width = dim("width", device.width);
  const height = dim("height", device.height);
  if (width === null || height === null) return { error: "width and height are whole numbers of pixels from 200 to 2400." };
  if (o.fullPage !== undefined && typeof o.fullPage !== "boolean") return { error: "fullPage must be true or false." };
  if (o.type !== undefined && !(SHOT_TYPES as readonly unknown[]).includes(o.type)) return { error: `type must be one of ${SHOT_TYPES.join(", ")}.` };
  const type = (o.type as string) || "png";
  if (o.quality !== undefined && (type === "png" || !(Number.isInteger(o.quality) && (o.quality as number) >= 1 && (o.quality as number) <= 100))) {
    return { error: "quality is a whole number from 1 to 100, for jpeg or webp." };
  }
  body.viewport = { width, height, deviceScaleFactor: device.deviceScaleFactor };
  body.screenshotOptions = { type, fullPage: !!o.fullPage, ...(o.quality !== undefined ? { quality: o.quality } : {}) };
  return { body, contentType: `image/${type}` };
}

/** Sends one render to Browser Rendering; the raw answer. */
export type BrowserRenderer = (kind: "pdf" | "screenshot", body: Record<string, unknown>) => Promise<Response>;

/** The REST API's quick actions with the platform's token, or null when
 *  the secrets aren't set. */
export function restRenderer(env: Pick<Env, "CF_ACCOUNT_ID" | "CF_BROWSER_TOKEN">): BrowserRenderer | null {
  const account = env.CF_ACCOUNT_ID;
  const token = env.CF_BROWSER_TOKEN;
  if (!account || !token) return null;
  return (kind, body) =>
    fetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/browser-rendering/${kind}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(BROWSER_CALL_MS)
    });
}

export interface BrowserDeps {
  render: BrowserRenderer | null;
  db: D1Database;
  /** Browser ms used, for the monthly budget */
  meter(ms: number): void;
  now?: () => number;
}

/** One render for a company: checked, within its daily renders, metered.
 *  Throws BrowserError with our words. */
export async function renderPage(
  deps: BrowserDeps,
  caller: { companyId: string; tier: Tier },
  kind: "pdf" | "screenshot",
  options: unknown
): Promise<{ bytes: Uint8Array<ArrayBuffer>; contentType: string; ms: number }> {
  if (!deps.render) throw new BrowserError("Screenshots and PDFs aren't available right now.");
  const plan = renderBody(kind, options);
  if ("error" in plan) throw new BrowserError(plan.error);
  const limit = BROWSER_DAILY[caller.tier === "paid" ? "paid" : "free"];
  if (!(await reserveDailyLimit(deps.db, `browser:${caller.companyId}`, limit))) {
    throw new BrowserError(`The company's daily limit of ${limit} screenshots and PDFs is reached. It resets at 00:00 UTC.`);
  }
  const now = deps.now || Date.now;
  const started = now();
  let res: Response;
  try {
    res = await deps.render(kind, plan.body);
  } catch (e) {
    const timeout = (e as Error)?.name === "TimeoutError" || (e as Error)?.name === "AbortError";
    deps.meter(Math.max(now() - started, 1));
    throw new BrowserError(timeout ? `The page took longer than ${BROWSER_CALL_MS / 1000} seconds.` : "The browser couldn't be reached. Try again in a minute.");
  }
  const reported = Number(res.headers.get("x-browser-ms-used"));
  const ms = Number.isFinite(reported) && reported > 0 ? reported : Math.max(now() - started, 1);
  deps.meter(ms);
  const type = (res.headers.get("content-type") || "").toLowerCase();
  if (!res.ok || type.includes("json")) {
    let why = `status ${res.status}`;
    try {
      const j = (await res.json()) as { errors?: { message?: string }[] };
      if (j?.errors?.[0]?.message) why = String(j.errors[0].message).replace(/\s+/g, " ").slice(0, 300);
    } catch {
      /* not JSON */
    }
    console.error(JSON.stringify({ browser_failed: why.slice(0, 200), status: res.status, company: caller.companyId }));
    throw new BrowserError(res.status === 429 ? "The browser is busy. Try again in a minute." : `The page couldn't be rendered: ${why}`);
  }
  const tooLarge = new Error("too large");
  try {
    const bytes = await readCapped(res, BROWSER_MAX_OUTPUT, () => tooLarge);
    return { bytes, contentType: plan.contentType, ms };
  } catch (e) {
    if (e === tooLarge) throw new BrowserError(`The ${kind === "pdf" ? "PDF" : "image"} is larger than ${BROWSER_MAX_OUTPUT / 1024 / 1024} MB: use a smaller page${kind === "screenshot" ? ", fullPage false or type jpeg" : ""}.`);
    throw new BrowserError("The file couldn't be read. Try again.");
  }
}

export interface AppBrowserProps {
  companyId: string;
  app: string;
  env: AppEnv;
  tier: Tier;
}

export class AppBrowser extends WorkerEntrypoint<Env, AppBrowserProps> {
  // env.FILES: each key in its company's bucket (region-files.ts)
  constructor(ctx: ExecutionContext, env: Env) {
    super(ctx, regionEnv(env));
  }
  private async run(kind: "pdf" | "screenshot", options: unknown): Promise<Uint8Array> {
    const p = (this.ctx.props || {}) as AppBrowserProps;
    try {
      if (!p.companyId || !p.app) throw new BrowserError("Screenshots and PDFs aren't available for this app.");
      const out = await renderPage(
        {
          render: restRenderer(this.env),
          db: this.env.DB,
          meter: (ms) => usageBuffer.add(companySink(this.env), p.companyId, p.app, "browser_ms", ms, (x) => this.ctx.waitUntil?.(x))
        },
        p,
        kind,
        options
      );
      return out.bytes;
    } catch (e) {
      if (e instanceof BrowserError) throw new Error(e.message);
      console.error("app browser failed", String((e as Error)?.stack || e).slice(0, 300));
      throw new Error("Browser: something went wrong. Try again.");
    }
  }
  async pdf(options: PdfOptions): Promise<Uint8Array> {
    return this.run("pdf", options);
  }
  async screenshot(options: ScreenshotOptions): Promise<Uint8Array> {
    return this.run("screenshot", options);
  }
}
