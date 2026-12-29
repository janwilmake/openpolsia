// The company page's card "Let your Claude team in automatically"
// (pages/account-pages.ts autoConnectCard): its buttons, plain form posts
// from that page only (worker.ts isCrossSiteWrite). Turning it on makes
// nothing here but an ask that waits on /approvals for the owner's passkey
// (confirmations.ts); turning off and letting someone back in are done at
// once, by the owner or an admin. The same for its switch "Only our
// organisation's AI" (ai-access.ts), whose off works also while auto-connect
// itself is off.
import { askAiAccess, setAiAccess } from "./ai-access";
import type { Auth } from "./auth";
import { autoConnectFor, autoConnectOn, letBackIn, turnOffTrust } from "./claude-org";
import { INBOX_PATH } from "./confirmations";
import { companyWithRole, MEMBERS_MAX, MEMBERS_MAX_PAID } from "./members";
import { companyPath } from "./company-path";
import type { Env } from "./types";
import { askAutoConnect } from "../mcp/mcp-members";
import { CONSENT_HEADERS, deleteMessagePageHTML } from "../mcp/pages/mcp-consent";

const PATH = /^\/api\/company\/([^/]{1,100})\/auto-connect$/;
export const autoConnectPath = (companyId: string) => `/api/company/${encodeURIComponent(companyId)}/auto-connect`;

export async function handleAutoConnectPage(request: Request, env: Env, url: URL, auth: Auth): Promise<Response | null> {
  const m = url.pathname.match(PATH);
  if (!m) return null;
  const to = (href: string) => new Response(null, { status: 303, headers: { Location: href, "Cache-Control": "no-store" } });
  // (by its id until the company is read: that address answers with a 301 to its slug's, company-path.ts)
  const back = { href: `/dashboard/${m[1]}`, label: "Back" };
  const page = (title: string, text: string, status = 400) => new Response(deleteMessagePageHTML(title, text, back), { status, headers: CONSENT_HEADERS });
  if (request.method !== "POST") return page("Not here", "Use the buttons on the company's page.", 405);
  // A browser that says the post is from our own page (a missing header isn't enough here)
  if (request.headers.get("origin") !== url.origin) return page("Try again", "Use the buttons on the company's page.", 403);
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return page("Signed out", "Sign in, then try again.", 401);
  let id = "";
  try {
    id = decodeURIComponent(m[1]);
  } catch {}
  const c = await companyWithRole<{ id: string; name: string; slug: string }>(env.DB, id, session.user.id, "admin", "c.id, c.name, c.slug");
  if (!c) return page("Not yours", "Only the company's owner and admins change this.", 404);
  back.href = companyPath(c);
  const form = new URLSearchParams((await request.text().catch(() => "")).slice(0, 2000));
  const by = { id: session.user.id, email: session.user.email, via: "page", signedIn: "website" as const };
  if (form.get("managed") === "off") {
    const r = await setAiAccess(env, c.id, false, by);
    return r.ok ? to(back.href) : page("Not yet", r.text);
  }
  // (off always works, also while we switched auto-connect off)
  if (form.get("off")) {
    await turnOffTrust(env, c.id, by, { id: form.get("off")! });
    return to(back.href);
  }
  if (!autoConnectOn(env)) return page("Not yet", "This isn't available yet.", 404);
  if (form.get("back")) {
    await letBackIn(env.DB, c.id, form.get("back")!, by);
    return to(back.href);
  }
  if (!autoConnectFor(env, c.id)) return page("Not yet", "This isn't available for this company yet.", 404);
  if (form.get("managed") === "on") {
    if (c.role !== "owner") return page("Only the owner", "Only the company's owner turns this on.", 403);
    const ask = await askAiAccess(env, { userId: session.user.id, companyId: c.id, companyName: c.name });
    return "error" in ask ? page("Not yet", ask.error) : to(`${INBOX_PATH}/${ask.id}`);
  }
  if (c.role !== "owner") return page("Only the owner", "Only the company's owner lets a Claude organisation in.", 403);
  const ask = await askAutoConnect(env, { userId: session.user.id, companyId: c.id, companyName: c.name, issuer: form.get("issuer"), domain: form.get("domain"), askedBy: null, grantId: null, origin: url.origin });
  return "error" in ask ? page("Not yet", ask.error) : to(`${INBOX_PATH}/${ask.id}`);
}

// ---------- The how-to in /docs (public/docs.html), the line in /security ----------

const DOCS_MARK = "<!-- claude-team -->";
const SECURITY_MARK = "<!-- ai-access -->";
/** The steps (docs.html) and the Access row (security.html), only while it
 *  is on for everyone: their marks */
export const pageWithAutoConnect = (html: string, on: boolean): string => html.replace(DOCS_MARK, on ? DOCS_HTML : "").replace(SECURITY_MARK, on ? SECURITY_HTML : "");
const SECURITY_HTML = `<tr><td>Your Claude team</td><td>A company's owner can let the people of its own Claude organisation in, for one domain at a time. It takes the owner's passkey and a new record in that domain's DNS, which we look for about daily: without it nobody comes in. They join as members, and someone you remove stays out</td></tr>
      <tr><td>Which AI</td><td>A company's owner can let in only the AI of the company's own Claude organisation: every other AI connection, also a person's own, gets nothing of that company and doesn't see it in its list</td></tr>`;
const DOCS_HTML = `<h3 id="claude-team">Let your Claude team in automatically</h3>
    <p>On Claude Team or Enterprise, your colleagues join your company here by themselves, without signing in. You need to own the company here, a <a href="/approvals/passkeys">passkey</a> (a new one works after 24 hours), the DNS of the domain your people have their addresses at, and an admin of your Claude organisation.</p>
    <ol>
      <li>In Claude: <strong>Organization settings → Connectors</strong>. Add <code>https://openpolsia.com/mcp</code> for the organisation, exactly like this.</li>
      <li>Open the connector, and click <strong>Set up</strong> next to <strong>Auto-connect</strong>. Under <strong>Identity source</strong>, choose <strong>Claude-issued</strong> and copy the <strong>Issuer URL</strong>. Leave <strong>Tenant ID</strong> empty.</li>
      <li>On your company's page in the <a href="/dashboard">dashboard</a>, open <strong>Let your Claude team in automatically</strong>: paste it and give your domain. Add the one DNS record we show (we do it for you when the domain's DNS is here; with Cloudflare it is one click), then confirm with your passkey.</li>
      <li>Back in Claude: <strong>Test connection</strong>, choose who gets it, and save.</li>
    </ol>
    <p>There is room for ${MEMBERS_MAX} people besides you, and for ${MEMBERS_MAX_PAID} once you have paid. A Claude organisation and a domain go with one company here: turn the same pair on for another company, and it stops for the first.</p>
    <p>Then, on the same card, <strong>Only our organisation's AI</strong> refuses every other AI connection to the company, your own too; you or an admin turn it off there.</p>
    <p>They join as members; you can make someone an admin. Admins, and you, keep an admin's rights through it, so whoever runs your Claude organisation can act here as any of you. Payments, handovers, new admins and taking an admin out still wait for your passkey. Leave the record in your DNS: we look every day, and without it nobody comes in until you turn it on again. Someone you remove from the team stays out until you let them back in. Someone who leaves your Claude organisation loses access within an hour: remove them from the team here too, since they could still sign in themselves.</p>
`;
