// env.COMPANY of a worker app with "auth": true: the app's own company's
// data, for the person signed in to the app, with their role in the
// company. An admin dashboard (admin.example.com) shows the company's files,
// apps, domains, team and usage, and edits its files, without an agent.
//
//   const co = await env.COMPANY.as(request.headers);   // null: not signed in, or not in the team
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
// Who acts: the binding (an RPC stub of AppCompany below, made with props
// { companyId, app, env, tier } that the app can't see or change) takes the
// request's headers, not a name. The company DO (app-company-run.ts) checks
// them with that app environment's AUTH_SECRET: the helper's session
// cookie (only one from handleAuth's verified flows, as user.team) or the
// agent's proof (callApp, app-auth.ts); then the person's role now
// (members.ts), on every call, against the role the MCP's tool needs
// (tool-roles.ts). A write also needs the request to come from the app's
// own pages (Sec-Fetch-Site same-origin) or the agent's proof: apps on the
// apps domain are same-site to each other, so another company's page can't
// make a signed-in person's browser write here. Each write is in the
// company's activity and log: "<email> via the app `admin` changed ...".
//
// The app holds AUTH_SECRET, so its own code could seal any session: env.COMPANY
// trusts the app's code as the company's own (deployed by its team), as
// user.team does. What it adds: the role is the platform's, live, and a
// visitor's email typed into a form never becomes an identity.
//
// This part is small (the Worker's first part); the work is in the company
// DO (appCompanyCall), loaded with the second part.
import { RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "../../platform/types";
import { companySink, usageBuffer } from "../../platform/usage";
import type { AppEnv, Tier } from "./app-serve";

export interface AppCompanyProps {
  companyId: string;
  app: string;
  env: AppEnv;
  tier: Tier;
}

/** What of a request's headers says who it is (app-company-run.ts checks it). */
export interface AppCompanyCreds {
  /** The helper's session cookie (__Host-op_session) */
  session: string | null;
  /** The agent's proof (x-openpolsia-agent: callApp) */
  agent: string | null;
  /** Sec-Fetch-Site: "same-origin" lets a write through */
  site: string | null;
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

const SESSION_COOKIE = "__Host-op_session";
const AGENT_HEADER = "x-openpolsia-agent";

function cookie(header: string | null, name: string): string | null {
  for (const part of (header || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

/** The credentials in a request's headers (a Headers, or a plain object of them). */
export function credsOf(headers: unknown): AppCompanyCreds {
  const get = (n: string): string | null => {
    if (headers && typeof (headers as Headers).get === "function") return (headers as Headers).get(n);
    if (headers && typeof headers === "object") {
      for (const [k, v] of Object.entries(headers as Record<string, unknown>)) if (k.toLowerCase() === n && typeof v === "string") return v;
    }
    return null;
  };
  const cap = (v: string | null, max: number) => (v && v.length <= max ? v : null);
  return { session: cap(cookie(get("cookie"), SESSION_COOKIE), 4096), agent: cap(get(AGENT_HEADER), 4096), site: cap(get("sec-fetch-site"), 32) };
}

/** What a session holds, out of the app's reach (RPC shows an RpcTarget's
 *  prototype methods only, never its own fields; this isn't even one). */
interface Held {
  env: Env;
  p: AppCompanyProps;
  creds: AppCompanyCreds;
  waitUntil: (p: Promise<unknown>) => void;
}
const held = new WeakMap<object, Held>();
async function sessionCall(s: object, op: AppCompanyOp, args: unknown[]): Promise<any> {
  const h = held.get(s);
  if (!h) throw new Error("env.COMPANY: this session isn't valid.");
  const out = await appCompanyCall(h.env, h.p, h.creds, op, args, h.waitUntil);
  if ("error" in out) throw new Error(out.error);
  return out.data;
}

/** The company, for one signed-in person (env.COMPANY.as's answer). Each
 *  call is checked again in the company DO: a removal counts at once. */
export class AppCompanySession extends RpcTarget {
  constructor(h: Held) {
    super();
    held.set(this, h);
  }
  /** { email, name, role } */
  me() {
    return sessionCall(this, "me", []);
  }
  /** { name, slug, description, oneLiner, counts: { apps, documents, members, domains } } */
  overview() {
    return sessionCall(this, "overview", []);
  }
  /** A folder's documents, files and subfolders ("" the top; "plans/") */
  listFiles(folder?: string, cursor?: string) {
    return sessionCall(this, "listFiles", [folder ?? "", cursor]);
  }
  /** A document's text by path or id: { id, path, content, createdAt }; a file: its size and type (fileLink downloads it) */
  readFile(path: string) {
    return sessionCall(this, "readFile", [path]);
  }
  /** A download link for a file (15 minutes, 3 downloads, only while this person is in the team) */
  fileLink(path: string) {
    return sessionCall(this, "fileLink", [path]);
  }
  /** The company's apps: name, state, live address, last deploys */
  apps() {
    return sessionCall(this, "apps", []);
  }
  /** The company's own domains: hostname, app, live, status */
  domains() {
    return sessionCall(this, "domains", []);
  }
  /** The team: name, email, role, since */
  members() {
    return sessionCall(this, "members", []);
  }
  /** This month's usage cost, per app, against the budget */
  usage() {
    return sessionCall(this, "usage", []);
  }
  /** Write a whole document (its earlier version goes to the trash) */
  writeFile(path: string, content: string) {
    return sessionCall(this, "writeFile", [path, content]);
  }
  /** Change parts of a document: edits [{ oldText, newText, replaceAll? }], all or none */
  editFile(path: string, edits: unknown) {
    return sessionCall(this, "editFile", [path, edits]);
  }
  /** Store a file (bytes or text); one already there goes to the trash */
  uploadFile(path: string, data: unknown, contentType?: string) {
    return sessionCall(this, "uploadFile", [path, data, contentType]);
  }
  /** Delete a document or file into the trash (7 days) */
  deleteFile(path: string) {
    return sessionCall(this, "deleteFile", [path]);
  }
}

/** One call to the company DO, counted as one of the app's outgoing requests. */
async function appCompanyCall(env: Env, p: AppCompanyProps, creds: AppCompanyCreds, op: AppCompanyOp, args: unknown[], waitUntil: (x: Promise<unknown>) => void): Promise<AppCompanyAnswer> {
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
  /** The company as the person this request's headers sign in (pass
   *  request.headers: a Request's body would be used up), or null when
   *  nobody is signed in or they aren't in the company's team. */
  async as(headers: unknown): Promise<AppCompanySession | null> {
    if (typeof Request !== "undefined" && headers instanceof Request) throw new Error("env.COMPANY.as takes request.headers, not the request (its body would be used up).");
    const p = (this.ctx.props || {}) as AppCompanyProps;
    const creds = credsOf(headers);
    if (!creds.session && !creds.agent) return null;
    const waitUntil = (x: Promise<unknown>) => this.ctx.waitUntil?.(x);
    const out = await appCompanyCall(this.env, p, creds, "me", [], waitUntil);
    if ("error" in out) {
      if (out.status === 401 || out.status === 403) return null;
      throw new Error(out.error);
    }
    return new AppCompanySession({ env: this.env, p, creds, waitUntil });
  }
}
