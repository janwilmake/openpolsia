// The founder's yes to services outside the EU in an EU company
// (outside-eu.ts): /outside-eu/<company id>, linked from every refusal and
// from the company page. Signed in, in the company: what leaves and to
// whom, and one button (a POST, same origin only: worker.ts
// isCrossSiteWrite). Allow: only the owner (the founder). Turn off: the
// owner or an admin. Who and when: the company's row and its activity.
// With "Confirm in the chat" on, the owner's yes in the chat does the same
// (confirm-in-chat.ts, act "outsideEu": setOutsideEu, via "chat").
import type { Auth } from "./auth";
import type { Env } from "./types";
import { recordAudit, type AuditActorKind, type SignIn } from "./audit";
import { companyPath } from "./company-path";
import { companyDo } from "./company-region";
import { companyWithRole } from "./members";
import { signInRedirect } from "./sign-in";
import { OUTSIDE_EU_ACTION, OUTSIDE_EU_LEAVES, OUTSIDE_EU_PATH, forgetOutsideEu, outsideEuState, type OutsideEuState } from "./outside-eu";
import { resumeForEu, suspendPhone } from "../capabilities/phone/phone";
import { CONSENT_HEADERS, deleteMessagePageHTML, outsideEuPageHTML } from "../mcp/pages/mcp-consent";

const noColumn = (e: unknown) => /no such column|has no column/i.test(String((e as Error)?.message ?? e));
export const OUTSIDE_EU_NOT_YET = "This setting isn't available yet. Try again later.";

/** Turn it on (the caller checked: the owner) or off (the owner or an
 *  admin). Only for an EU company; who and when on the row and in the
 *  company's activity. A switch already so: as it is, nothing written. */
export async function setOutsideEu(
  db: D1Database,
  companyId: string,
  on: boolean,
  who: { kind: AuditActorKind; userId: string; label?: string | null; via: string; signedIn: SignIn },
  now = Date.now()
): Promise<{ on: boolean; at: string | null; changed: boolean } | { error: string }> {
  const at = new Date(now).toISOString();
  let changed: number;
  try {
    const r = on
      ? await db.prepare(`UPDATE "company" SET outside_eu_at = ?, outside_eu_by = ? WHERE id = ? AND region = 'eu' AND outside_eu_at IS NULL`).bind(at, who.userId, companyId).run()
      : await db.prepare(`UPDATE "company" SET outside_eu_at = NULL, outside_eu_by = NULL WHERE id = ? AND outside_eu_at IS NOT NULL`).bind(companyId).run();
    changed = Number(r.meta?.changes ?? 0);
  } catch (e) {
    if (noColumn(e)) return { error: OUTSIDE_EU_NOT_YET };
    throw e;
  }
  forgetOutsideEu(companyId);
  if (changed) await recordAudit(db, { companyId, kind: who.kind, actorId: who.userId, label: who.label ?? null, via: who.via, signedIn: who.signedIn, action: OUTSIDE_EU_ACTION, detail: on ? "on" : "off" });
  const s = await outsideEuState(db, companyId, now).catch(() => null);
  if (on && s && !s.eu) return { error: "This company isn't in the EU: nothing to allow." };
  return { on: s ? s.on : on, at: s?.at ?? (on ? at : null), changed: !!changed };
}

/** After a change: the company's object forgets the switch and its copy of
 *  the apps' phone key and builds its apps' env again (apps.ts phoneKey,
 *  company-do.ts /phone/changed). Off: a live phone is suspended at Twilio
 *  (calls running are ended; the numbers stay, phone.ts suspendPhone "eu");
 *  on: one suspended for it runs again. The 15-minute check (phoneTick)
 *  does the same for any change this misses. Waited for: the object
 *  forgets before the answer (the retry right after the yes goes through);
 *  Twilio after it. */
export async function afterOutsideEuChange(env: Env, ctx: ExecutionContext, companyId: string, on: boolean): Promise<void> {
  await Promise.resolve()
    .then(() => companyDo(env, companyId).fetch(new Request("https://do/phone/changed", { method: "POST" })))
    .catch(() => {});
  ctx.waitUntil(
    Promise.resolve()
      .then(() => (on ? resumeForEu(env, companyId) : suspendPhone(env, companyId, "eu")))
      .catch((e) => console.error("outside-eu: phone not changed", companyId, String((e as Error)?.message || e).slice(0, 200)))
  );
}

const html = (body: string, status = 200) => new Response(body, { status, headers: CONSENT_HEADERS });
const message = (title: string, text: string, status = 400) => html(deleteMessagePageHTML(title, text), status);
const LINES = Object.values(OUTSIDE_EU_LEAVES);

export async function handleOutsideEu(request: Request, env: Env, url: URL, auth: Auth, ctx: ExecutionContext): Promise<Response | null> {
  const m = url.pathname.match(new RegExp(`^${OUTSIDE_EU_PATH}/([^/]{1,100})$`));
  if (!m) return null;
  if (request.method !== "GET" && request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return signInRedirect(request, url.pathname);
  let companyId: string;
  try {
    companyId = decodeURIComponent(m[1]);
  } catch {
    return message("Not your company", "You aren't in this company's team.", 404);
  }
  const company = await companyWithRole<{ id: string; name: string; slug: string }>(env.DB, companyId, session.user.id, "member", "c.id, c.name, c.slug");
  if (!company) return message("Not your company", "You aren't in this company's team.", 404);
  let s: OutsideEuState;
  try {
    s = await outsideEuState(env.DB, company.id);
  } catch (e) {
    return message("Try again", String((e as Error)?.message || "This company's settings couldn't be read just now."), 503);
  }
  if (!s.eu) return message("Nothing to allow", `${company.name} isn't an EU company: its services work as they are.`, 200);
  const owner = company.role === "owner";
  const view = async (st: OutsideEuState, done?: "on" | "off") => {
    const byEmail = st.by ? await env.DB.prepare(`SELECT email FROM "user" WHERE id = ?`).bind(st.by).first<string>("email").catch(() => null) : null;
    return outsideEuPageHTML({ companyName: company.name, on: st.on, since: st.at, byEmail, lines: LINES, can: st.on ? owner || company.role === "admin" : owner, action: url.pathname, done, companyPage: companyPath(company) });
  };
  if (request.method === "GET") return html(await view(s));
  const form = new URLSearchParams((await request.text().catch(() => "")).slice(0, 500));
  const on = form.get("on") === "1";
  if (form.get("on") !== "1" && form.get("on") !== "0") return html(await view(s), 400);
  if (on ? !owner : !(owner || company.role === "admin")) return message("Not allowed", on ? "Only the company's owner allows this." : "Only the company's owner or an admin turns this off.", 403);
  const out = await setOutsideEu(env.DB, company.id, on, { kind: "user", userId: session.user.id, label: session.user.email, via: "page", signedIn: "website" });
  if ("error" in out) return message("Not changed", out.error, 400);
  if (out.changed) await afterOutsideEuChange(env, ctx, company.id, out.on);
  return html(await view({ ...s, on: out.on, at: out.at }, out.on ? "on" : "off"));
}
