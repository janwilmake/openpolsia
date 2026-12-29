// Where a person gives their word that their AI account is covered by a DPA
// with a company (customer-data.ts), after the sign-in. Signed in, in the
// company; same origin only (worker.ts isCrossSiteWrite). Two ways in:
// - /attest/<company>: their own connections still to confirm, a box each,
//   and for the owner one for everyone who comes in by auto-connect
//   (ai-confirm.ts: from the switch's card, the dashboard, after joining);
// - /attest/<company>?grant=<connection>: the link a refused call gives
//   (attestRefusal), for that connection only.
// A tick lets that connection work on the company for ATTEST_DAYS.
import { ATTEST_NOTE, ATTEST_PATH, attestText, attestationMissing, customerDataSince, recordAttestation } from "../platform/customer-data";
import { companyWithRole } from "../platform/members";
import { signInRedirect } from "../platform/sign-in";
import type { Auth } from "../platform/auth";
import type { Env } from "../platform/types";
import { confirmTrust, usableGrant } from "../platform/claude-org";
import { nextOf, toConfirm } from "../platform/ai-confirm";
import { confirmForm } from "../platform/pages/ai-confirm-parts";
import { companyPath } from "../platform/company-path";
import { CONSENT_HEADERS, attestPageHTML, confirmAiPageHTML, deleteMessagePageHTML } from "./pages/mcp-consent";

const html = (body: string, status = 200) => new Response(body, { status, headers: CONSENT_HEADERS });
const message = (title: string, text: string, status = 400) => html(deleteMessagePageHTML(title, text), status);

export async function handleAttest(request: Request, env: Env, url: URL, auth: Auth): Promise<Response | null> {
  const m = url.pathname.match(new RegExp(`^${ATTEST_PATH}/([^/]{1,100})$`));
  if (!m) return null;
  if (request.method !== "GET" && request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
  const companyId = decodeURIComponent(m[1]);
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return signInRedirect(request, url.pathname + url.search);
  if (!url.searchParams.has("grant")) return confirmAll(request, env, url, companyId, session.user);
  const grantId = url.searchParams.get("grant") || "";
  const grant = grantId ? await usableGrant(env, grantId) : null;
  // Only the connection's own person; another one's looks like none
  if (!grant || grant.user_id !== session.user.id) return message("Not this connection", "This link is for another connection, or the connection was revoked. Sign in as the person whose AI asked, or connect again.");
  const company = await companyWithRole<{ id: string; name: string }>(env.DB, companyId, session.user.id, "member", "c.id, c.name");
  if (!company) return message("Not your company", "You aren't in this company's team.");
  if (!(await customerDataSince(env.DB, company.id))) return message("Nothing to confirm", `${company.name} doesn't ask for this now. Go back to your chat.`, 200);
  const text = attestText(company.name);
  const view = { companyName: company.name, clientName: grant.client_name, email: session.user.email, text, note: ATTEST_NOTE, action: url.pathname + url.search };
  if (request.method === "GET") return html(attestPageHTML({ ...view, done: !(await attestationMissing(env.DB, grant.id, company.id)) }));
  const form = new URLSearchParams((await request.text().catch(() => "")).slice(0, 2000));
  if (form.get("agree") !== "1") return html(attestPageHTML({ ...view, missing: true }), 400);
  await recordAttestation(env.DB, { companyId: company.id, grantId: grant.id, userId: session.user.id, email: session.user.email, clientName: grant.client_name, text, via: "link" });
  return html(attestPageHTML({ ...view, done: true }));
}

/** All of this person's connections still to confirm for the company. Only
 *  what the list has now is taken: theirs, live, and this company's. */
async function confirmAll(request: Request, env: Env, url: URL, companyId: string, user: { id: string; email: string }): Promise<Response> {
  const company = await companyWithRole<{ id: string; name: string; slug: string }>(env.DB, companyId, user.id, "member", "c.id, c.name, c.slug");
  if (!company) return message("Not your company", "You aren't in this company's team.");
  const go = (to: string) => new Response(null, { status: 303, headers: { Location: to, "Cache-Control": "no-store" } });
  const form = request.method === "POST" ? new URLSearchParams((await request.text().catch(() => "")).slice(0, 20_000)) : null;
  const next = nextOf(form ? form.get("next") : url.searchParams.get("next"));
  const back = form?.get("back") === "company" ? companyPath(company, "#customer-data") : null;
  const list = await toConfirm(env, user.id, company.id).catch((e) => (console.error("AI to confirm not read", String(e).slice(0, 120)), null));
  if (!list) return message("Try again", "Your connections couldn't be read just now. Nothing was stored. Try again in a minute.", 503);
  const [open] = list;
  if (!open) return next || back ? go((back || next)!) : message("Nothing to confirm", `No AI of yours waits for this at ${company.name}.`, 200);
  const page = (missing = false) => html(confirmAiPageHTML({ companyName: company.name, email: user.email, form: confirmForm(open, { next, missing, button: "primary" }), next }), missing ? 400 : 200);
  if (!form) return page();
  const grants = new Set(form.getAll("grant"));
  const trusts = new Set(form.getAll("trust"));
  const text = attestText(company.name);
  let done = 0;
  for (const a of open.apps)
    if (grants.has(a.grantId)) {
      await recordAttestation(env.DB, { companyId: company.id, grantId: a.grantId, userId: user.id, email: user.email, clientName: a.client, text, via: "link" });
      done++;
    }
  for (const t of open.trusts) if (trusts.has(t.id) && (await confirmTrust(env.DB, { trustId: t.id, companyId: company.id, companyName: company.name, owner: { id: user.id, email: user.email } }))) done++;
  if (!done) return page(true);
  return back ? go(back) : html(confirmAiPageHTML({ companyName: company.name, email: user.email, form: "", next, done: true }));
}
