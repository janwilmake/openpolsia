// The link a refused call gives (customer-data.ts attestRefusal):
// /attest/<company>?grant=<connection>. Signed in as the connection's own
// person, in the company: the sentence with one box; ticking it lets that
// connection work on the company for ATTEST_DAYS. Same origin only
// (worker.ts isCrossSiteWrite).
import { ATTEST_NOTE, ATTEST_PATH, attestText, attestationMissing, customerDataSince, recordAttestation } from "../platform/customer-data";
import { companyWithRole } from "../platform/members";
import { signInRedirect } from "../platform/sign-in";
import type { Auth } from "../platform/auth";
import type { Env } from "../platform/types";
import { usableGrant } from "../platform/claude-org";
import { CONSENT_HEADERS, attestPageHTML, deleteMessagePageHTML } from "./pages/mcp-consent";

const html = (body: string, status = 200) => new Response(body, { status, headers: CONSENT_HEADERS });
const message = (title: string, text: string, status = 400) => html(deleteMessagePageHTML(title, text), status);

export async function handleAttest(request: Request, env: Env, url: URL, auth: Auth): Promise<Response | null> {
  const m = url.pathname.match(new RegExp(`^${ATTEST_PATH}/([^/]{1,100})$`));
  if (!m) return null;
  if (request.method !== "GET" && request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
  const companyId = decodeURIComponent(m[1]);
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return signInRedirect(request, url.pathname + url.search);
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
