// env.COMPANY of a worker app with "auth": true: the app's own company's
// data, for the person signed in to the app, with their role in the
// company. An admin dashboard (admin.example.com) shows the company's files,
// apps, domains, team and usage, and edits its files, without an agent.
//
//   const co = await env.COMPANY.as(request.headers, request.method);  // null: not signed in, or not in the team
//   if (!co) return Response.redirect(new URL("/auth/login?next=/", request.url), 303);
//   const { documents, files } = await co.listFiles("plans/");
//   const firm = await co.readFile("FIRM.md");              // { id, path, content }
//   await co.writeFile("plans/q1.md", "...");               // only from the app's own pages
//
// Reads: me, overview, listFiles, readFile, fileLink, apps, domains,
// members, usage. Writes: the company's files only (writeFile, editFile,
// uploadFile, deleteFile: the MCP's rules, limits and 7-day trash).
// Never: deploys, the team, secrets, money, domains or settings, nor
// another company. A preview's writes change the real files too (there
// is no preview copy of the company's files), as a preview's email reaches
// real people.
//
// Who acts: only a pass the app can't make (app-auth.ts COMPANY_PASS):
// signed with a platform key for this company, app, environment, salt and
// session epoch, given only where the platform verified the person itself
// (the broker's Google or Microsoft sign-in, a sign-in link it saw go to
// that mailbox, callApp), kept by the helper in its own cookie (runtime
// r37) or sent by callApp in a header the edge strips from visitors. So
// env.AUTH_SECRET, which the app's code holds, is not enough: a session the
// app seals itself, or a key someone logged, reaches no company file. The
// binding (an RPC stub of AppCompany below, with props { companyId, app,
// env, tier } that the app can't see or change) takes the request's headers
// and method; the company DO (app-company-run.ts) checks the pass, the
// person's role now (members.ts) on every call against the role the MCP's
// tool needs (tool-roles.ts), and the helper's own rules for a request from
// elsewhere (apps on the apps domain are same-site to each other): a
// WebSocket or a request that isn't GET or HEAD only from the app's own
// origin, and a write only from it (or callApp). Someone leaving the team or
// getting a lower role raises every app's epoch (members.ts teamShrank):
// every pass ends. Each write is in the company's activity and log:
// "<email> via the app `admin` changed ...".
//
// This part is small (the Worker's first part); the work is in the company
// DO (appCompanyCall), loaded with the second part.
import { WorkerEntrypoint, type RpcTarget } from "cloudflare:workers";
import { late } from "../../late";
import type { Env } from "../../platform/types";
import { companySink, usageBuffer } from "../../platform/usage";
import type { AppEnv, Tier } from "./app-serve";

export interface AppCompanyProps {
  companyId: string;
  app: string;
  env: AppEnv;
  tier: Tier;
}

/** What of a request says who it is and where it comes from (app-company-run.ts checks it). */
export interface AppCompanyCreds {
  /** env.COMPANY's pass from a sign-in (the helper's cookie, COMPANY_PASS.cookie) */
  pass: string | null;
  /** callApp's pass for this request (COMPANY_PASS.header) */
  agentPass: string | null;
  /** The request's method, as the app got it */
  method: string;
  /** The request's Upgrade, Origin, Host, Sec-Fetch-Site and Sec-Fetch-Mode */
  upgrade: string | null;
  origin: string | null;
  host: string | null;
  site: string | null;
  mode: string | null;
}

/** The calls, and whether each writes. */
export const APP_COMPANY_OPS = {
  me: false,
  overview: false,
  listFiles: false,
  readFile: false,
  fileLink: false,
  apps: false,
  domains: false,
  members: false,
  usage: false,
  writeFile: true,
  editFile: true,
  uploadFile: true,
  deleteFile: true
} as const;
export type AppCompanyOp = keyof typeof APP_COMPANY_OPS;

/** The company DO's answer to one call. status: 401 not signed in, 403 not
 *  allowed, 404 nothing there, 400 a bad argument, 503 try again. */
export type AppCompanyAnswer = { ok: true; data: unknown } | { error: string; status: number };

/** The company DO's method (company-do.ts). */
export interface AppCompanyDoor {
  appCompanyCall(app: string, env: AppEnv, creds: AppCompanyCreds, op: string, args: unknown[]): Promise<AppCompanyAnswer>;
}

// (app-auth.ts COMPANY_PASS: not imported, this part stays small)
const PASS_COOKIE = "__Host-op_pass";
const PASS_HEADER = "x-openpolsia-pass";

function cookie(header: string | null, name: string): string | null {
  for (const part of (header || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

/** The credentials in a request's headers (a Headers, or a plain object of them) and its method. */
export function credsOf(headers: unknown, method: string): AppCompanyCreds {
  const get = (n: string): string | null => {
    if (headers && typeof (headers as Headers).get === "function") return (headers as Headers).get(n);
    if (headers && typeof headers === "object") {
      for (const [k, v] of Object.entries(headers as Record<string, unknown>)) if (k.toLowerCase() === n && typeof v === "string") return v;
    }
    return null;
  };
  const cap = (v: string | null, max: number) => (v && v.length <= max ? v : null);
  return {
    pass: cap(cookie(get("cookie"), PASS_COOKIE), 4096),
    agentPass: cap(get(PASS_HEADER), 4096),
    method: String(method).toUpperCase().slice(0, 16),
    upgrade: cap(get("upgrade"), 64),
    origin: cap(get("origin"), 300),
    host: cap(get("host"), 300),
    site: cap(get("sec-fetch-site"), 32),
    mode: cap(get("sec-fetch-mode"), 32)
  };
}

/** One call to the company DO, counted as one of the app's outgoing requests. */
export async function appCompanyCall(env: Env, p: AppCompanyProps, creds: AppCompanyCreds, op: AppCompanyOp, args: unknown[], waitUntil: (x: Promise<unknown>) => void): Promise<AppCompanyAnswer> {
  if (!p.companyId || !p.app || (p.env !== "preview" && p.env !== "production")) return { error: "env.COMPANY isn't available for this app.", status: 503 };
  usageBuffer.add(companySink(env), p.companyId, p.app, "fetches", 1, waitUntil);
  try {
    const door = env.COMPANY_DO.get(env.COMPANY_DO.idFromName(p.companyId)) as unknown as AppCompanyDoor;
    return await door.appCompanyCall(p.app, p.env, creds, op, args);
  } catch (e) {
    console.error("app company call failed", op, String((e as Error)?.message || e).slice(0, 200));
    return { error: "env.COMPANY: something went wrong. Try again.", status: 503 };
  }
}

export class AppCompany extends WorkerEntrypoint<Env, AppCompanyProps> {
  /** The company as the person this request signs in: as(request.headers,
   *  request.method) (not the request: its body would be used up). null
   *  when nobody is signed in with a pass, they aren't in the company's
   *  team, or the request comes from another site in a way the helper
   *  refuses too. */
  async as(headers: unknown, method: unknown): Promise<RpcTarget | null> {
    if (typeof Request !== "undefined" && headers instanceof Request) throw new Error("env.COMPANY.as takes (request.headers, request.method), not the request (its body would be used up).");
    if (typeof method !== "string" || !method) throw new Error("env.COMPANY.as takes the request's method too: as(request.headers, request.method).");
    const p = (this.ctx.props || {}) as AppCompanyProps;
    const creds = credsOf(headers, method);
    if (!creds.pass && !creds.agentPass) return null;
    const waitUntil = (x: Promise<unknown>) => this.ctx.waitUntil?.(x);
    const out = await appCompanyCall(this.env, p, creds, "me", [], waitUntil);
    if ("error" in out) {
      if (out.status === 401 || out.status === 403) return null;
      throw new Error(out.error);
    }
    // The session's class comes with the Worker's second part (app-company-run.ts): this part stays small
    const { AppCompanySession } = await late();
    return new AppCompanySession({ env: this.env, p, creds, waitUntil });
  }
}
