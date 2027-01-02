// The account's routes (account.ts): the account page's two buttons (signed
// in, same-origin POSTs: worker.ts isCrossSiteWrite), the export's download
// link and the deletion's confirm link: both emailed to the account's
// address, and both opened signed in as that account (the founder's browser
// session).
import { recordAccepted } from "./terms-versions";
import { type Auth } from "./auth";
import { signInRedirect } from "./sign-in";
import type { Env } from "./types";
import { brandOfHost } from "./brand";
import { DELETE_PATH, EXPORT_PATH, deleteAccount, deletionPlan, handleExportDownload, liveDeleteLink, releaseDeleteLink, requestDeleteLink, requestExport, sameEmail, useDeleteLink } from "./account";
import { setConfirmInChat } from "./confirm-switch";
import { FOR_CHAT, STEPUP_CLEAR, useStepup, verifyHref } from "./stepup";
import { deleteIntro, introInput, saveIntro } from "./founder-intro";
import { ACCOUNT_SOCIALS_API, changeAccountSocials } from "../capabilities/social/account-socials";
import { changeAccountCalendars } from "../capabilities/calendar/calendar-connect";
import { ACCOUNT_CALENDARS_API } from "../capabilities/calendar/pages/calendars";
import { CONSENT_HEADERS, accountDeletePageHTML, deleteMessagePageHTML } from "../mcp/pages/mcp-consent";
import { AGENTS_BUYING_PATH } from "../capabilities/payments/agent-mandate";
import { handleAgentsBuying } from "../capabilities/payments/pages/agents-buying";

export const ACCOUNT_EXPORT_API = "/api/account/export";
export const ACCOUNT_DELETE_API = "/api/account/delete-link";
export const ACCOUNT_INTRO_API = "/api/account/intro";
export const ACCOUNT_CONFIRM_API = "/api/account/confirm-in-chat";

const pageOf = (title: string, message: string, status = 200, headers: Record<string, string> = {}) =>
  new Response(deleteMessagePageHTML(title, message), { status, headers: { ...CONSENT_HEADERS, ...headers } });

/** The sign-in cookies, cleared (the account is gone; a cached session cookie would linger for minutes). */
function clearedCookies(url: URL): Headers {
  const h = new Headers();
  const secure = url.protocol === "https:";
  for (const name of ["better-auth.session_token", "better-auth.session_data"]) {
    for (const n of secure ? [`__Secure-${name}`, name] : [name]) h.append("Set-Cookie", `${n}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`);
  }
  return h;
}

export async function handleAccountRoutes(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, url: URL, auth: Auth): Promise<Response | null> {
  const p = url.pathname;
  // The export's link: also signed in as that account (the link alone isn't
  // enough: an agent that reads the founder's mail could use it)
  if (p.startsWith(EXPORT_PATH)) {
    if (request.method !== "GET") return pageOf("Not here", "Open the link in your browser.", 405);
    const session = await auth.api.getSession({ headers: request.headers });
    if (!session) return signInRedirect(request, p);
    return handleExportDownload(request, env, url, session.user.id);
  }

  // The account page's buttons (/account): the signed-in founder's own account
  if (p === ACCOUNT_EXPORT_API || p === ACCOUNT_DELETE_API) {
    if (request.method !== "POST") return Response.json({ error: "POST only" }, { status: 405 });
    const session = await auth.api.getSession({ headers: request.headers });
    if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
    const r = p === ACCOUNT_EXPORT_API ? await requestExport(env, session.user.id, url.origin) : await requestDeleteLink(env, session.user.id, url.origin);
    return Response.json(r.ok ? { ok: true, email: r.email } : { ok: false, error: r.error }, { status: r.ok ? 200 : 429, headers: { "Cache-Control": "no-store" } });
  }

  // "About you" on the account page (founder-intro.ts): {intro, links} saves, {delete: true} deletes
  if (p === ACCOUNT_INTRO_API) {
    if (request.method !== "POST") return Response.json({ error: "POST only" }, { status: 405 });
    const session = await auth.api.getSession({ headers: request.headers });
    if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
    const raw = await request.text().catch(() => "");
    let body: Record<string, unknown> | null = null;
    try {
      body = raw.length <= 10_000 ? JSON.parse(raw) : null;
    } catch {}
    if (!body || typeof body !== "object") return Response.json({ ok: false, error: "Try again." }, { status: 400 });
    if (body.delete === true) await deleteIntro(env.DB, session.user.id);
    else {
      const v = introInput({ intro: body.intro ?? "", links: body.links ?? [] });
      if ("error" in v) return Response.json({ ok: false, error: v.error }, { status: 400 });
      await saveIntro(env.DB, session.user.id, v);
    }
    return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
  }

  // "Confirm in the chat" (confirm-switch.ts): {on}. On: only from this
  // page, a browser that says so (isCrossSiteWrite lets a missing header by),
  // after a passkey check made for this, used once (stepup.ts): it lets the AI approve
  // without one from then on. Off: the session is enough
  if (p === ACCOUNT_CONFIRM_API) {
    if (request.method !== "POST") return Response.json({ error: "POST only" }, { status: 405 });
    const session = await auth.api.getSession({ headers: request.headers });
    if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
    const on = (await request.json<{ on?: unknown }>().catch(() => null))?.on;
    if (typeof on !== "boolean" || (on && request.headers.get("origin") !== url.origin)) return Response.json({ ok: false, error: "Try again." }, { status: 400 });
    if (on && !(await useStepup(request, env, session.user.id, FOR_CHAT))) {
      return Response.json({ ok: false, error: "Turning it on needs your passkey.", verify: verifyHref("/account"), purpose: FOR_CHAT }, { status: 403, headers: { "Cache-Control": "no-store" } });
    }
    // The card says it accepts the terms: kept first (not kept: it stays off)
    if (on) await recordAccepted(env.DB, session.user.id, "confirm");
    await setConfirmInChat(env, session.user.id, on);
    return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store", ...(on ? { "Set-Cookie": STEPUP_CLEAR } : {}) } });
  }

  // "Personal socials" (account-socials.ts): a form's button, on to the
  // connect page or back here
  if (p === ACCOUNT_SOCIALS_API) {
    if (request.method !== "POST") return pageOf("Not here", "Use the icons on your account page (/account).", 405);
    const session = await auth.api.getSession({ headers: request.headers });
    if (!session) return signInRedirect(request, "/account");
    const body = await request.text().catch(() => "");
    const r = await changeAccountSocials(env, session.user.id, url.origin, new URLSearchParams(body.length <= 500 ? body : ""), (x) => ctx.waitUntil(x));
    if ("error" in r) return pageOf("Not connected", r.error, r.status);
    return new Response(null, { status: 303, headers: { Location: r.to, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
  }

  // "Calendars" (capabilities/calendar/): their switches, and what each company gets
  if (p === ACCOUNT_CALENDARS_API) {
    if (request.method !== "POST") return pageOf("Not here", "Use your account page (/account).", 405);
    const session = await auth.api.getSession({ headers: request.headers });
    if (!session) return signInRedirect(request, "/account");
    const body = await request.text().catch(() => "");
    return changeAccountCalendars(env, session.user, new URLSearchParams(body.length <= 6000 ? body : ""));
  }

  // Agents buying (agent-mandate.ts): the person's own mandate; its card is on /account
  if (p === AGENTS_BUYING_PATH) return handleAgentsBuying(request, env, url, auth);

  if (!p.startsWith(DELETE_PATH)) return null;
  if (request.method !== "GET" && request.method !== "POST") return pageOf("Not here", "Open the link in your browser.", 405);
  const token = p.slice(DELETE_PATH.length);
  // The founder's own browser, signed in: the emailed link alone isn't
  // enough (an agent that reads the founder's mail could use it)
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    if (request.method === "POST") return pageOf("Signed out", "Sign in, then open the link again.", 401);
    return signInRedirect(request, p);
  }
  const now = Date.now();
  const link = { user_id: session.user.id };
  if (!(await liveDeleteLink(env.DB, token, link.user_id, now))) return pageOf("Link expired", "This link was used, expired, is for another account or doesn't exist. Ask for a new one on your account page (/account).", 410);
  const plan = await deletionPlan(env, link.user_id);
  if (!plan) return pageOf("Already gone", "This account was deleted already.", 410);
  const view = (wrongEmail = false) =>
    accountDeletePageHTML({
      email: plan.email,
      companies: plan.companies.map((c) => c.name),
      teams: plan.teams.map((t) => t.name),
      blockers: plan.blockers,
      notices: plan.notices,
      action: p,
      wrongEmail,
      brand: brandOfHost(url.hostname)
    });
  if (request.method === "GET" || plan.blockers.length) return new Response(view(), { status: plan.blockers.length && request.method === "POST" ? 409 : 200, headers: CONSENT_HEADERS });

  // The click: the address typed (the link stays usable when it is wrong), then the link used, once
  const body = await request.text().catch(() => "");
  const typed = body.length <= 2000 ? new URLSearchParams(body).get("confirm") ?? "" : "";
  if (!sameEmail(typed, plan.email)) return new Response(view(true), { status: 400, headers: CONSENT_HEADERS });
  if (!(await useDeleteLink(env.DB, token, link.user_id, now))) return pageOf("Link expired", "This link was used already.", 410);
  const signedOut = (res: Response) => {
    for (const c of clearedCookies(url).getSetCookie()) res.headers.append("Set-Cookie", c);
    return res;
  };
  let r;
  try {
    r = await deleteAccount(env, link.user_id, (x) => ctx.waitUntil(x));
  } catch (e) {
    // Cut off after it started: the hourly cron finishes it
    console.error("account deletion failed", String((e as Error)?.message || e).slice(0, 200));
    return signedOut(pageOf("Deleting", "Your account is being deleted. We finish within the hour and email you.", 202));
  }
  if (r.ok) return signedOut(pageOf("Account deleted", "Your account and your companies are gone. We emailed you what happens to your plan and credit."));
  if (r.partial) return signedOut(pageOf("Deleting", r.error || "Your account is being deleted.", 202));
  // Nothing changed (Stripe didn't answer): the same link works again
  await releaseDeleteLink(env.DB, token, link.user_id);
  return pageOf("Not deleted", r.error || "Nothing was deleted. Try again.", 409);
}
