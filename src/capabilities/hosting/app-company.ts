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
// members, usage; and mail, the company's emails, only for the owner and
// only for our own company's mail app for now (APP_COMPANY_MAIL); that app
// also reads the social inbox (social) and the texts and calls (phone), and
// its owner's own press answers a social message (answerSocial) or deletes a
// text or call (deletePhone): app-company-inbox.ts. Writes otherwise: the
// company's files only (writeFile, editFile,
// uploadFile, deleteFile: the MCP's rules, limits and 7-day trash).
// Never: deploys, the team, secrets, money, domains or settings, nor
// another company. A preview's writes change the real files too (there
// is no preview copy of the company's files), as a preview's email reaches
// real people.
//
// Who acts: only a pass the app can't make (app-auth.ts COMPANY_PASS):
// signed with a platform key for this company, app, environment, salt,
// session epoch and the company's pass epoch, given only where the platform
// verified the person itself (the broker's Google or Microsoft sign-in,
// callApp; never an email link: the app writes those emails, so a link it
// made for someone else's address could be fetched by a mail scanner and
// spent by the app), kept by the helper in its own cookie (runtime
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
// getting a lower role raises the company's pass epoch (team-shrank.ts):
// every pass ends, customers stay signed in. Someone who could deploy may
// have kept an app's AUTH_SECRET and could still fake user.team inside that
// app: redeploy it from reviewed code, or signOutUsers (the members tool
// says so). Each write is in the company's activity and log:
// "<email> via the app `admin` changed ...".
//
// This part is small (the Worker's first part); the work is in the company
// DO (appCompanyCall), loaded with the second part.
import { WorkerEntrypoint, type RpcTarget } from "cloudflare:workers";
import { late } from "../../late";
import type { Env } from "../../platform/types";
import type { AppEnv, Tier } from "./app-serve";
import { regionEnv } from "../../platform/region-files";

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

/** The calls (app-company-run.ts APP_COMPANY_OPS says which write) */
export type AppCompanyOp = "me" | "overview" | "listFiles" | "readFile" | "fileLink" | "apps" | "domains" | "members" | "usage" | "mail" | "mailFile" | "mailHtml" | "sendMail" | "cancelMail" | "moveMail" | "markSeen" | "social" | "phone" | "answerSocial" | "deletePhone" | "writeFile" | "editFile" | "uploadFile" | "deleteFile";

/** The company DO's answer to one call. status: 401 not signed in, 403 not
 *  allowed, 404 nothing there, 400 a bad argument, 503 try again. unsure:
 *  an email that may have gone out. */
export type AppCompanyAnswer = { ok: true; data: unknown } | { error: string; status: number; unsure?: true };

/** The company DO's method (company-do.ts). */
export interface AppCompanyDoor {
  appCompanyCall(app: string, env: AppEnv, creds: AppCompanyCreds, op: string, args: unknown[]): Promise<AppCompanyAnswer>;
}

export class AppCompany extends WorkerEntrypoint<Env, AppCompanyProps> {
  // env.FILES: each key in its company's bucket (region-files.ts)
  constructor(ctx: ExecutionContext, env: Env) {
    super(ctx, regionEnv(env));
  }
  /** The company as the person this request signs in: as(request.headers,
   *  request.method) (not the request: its body would be used up). null
   *  when nobody is signed in with a pass, they aren't in the company's
   *  team, or the request comes from another site in a way the helper
   *  refuses too. The work, and the session's class, come with the Worker's
   *  second part (app-company-run.ts appCompanyAs): this part stays small. */
  async as(headers: unknown, method: unknown): Promise<RpcTarget | null> {
    if (typeof Request !== "undefined" && headers instanceof Request) throw new Error("env.COMPANY.as takes (request.headers, request.method), not the request (its body would be used up).");
    if (typeof method !== "string" || !method) throw new Error("env.COMPANY.as takes the request's method too: as(request.headers, request.method).");
    return (await late()).appCompanyAs(this.env, (this.ctx.props || {}) as AppCompanyProps, headers, method, (x: Promise<unknown>) => this.ctx.waitUntil?.(x));
  }
}
