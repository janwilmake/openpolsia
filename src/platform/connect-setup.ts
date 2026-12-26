// /connect?company=<slug>: what a company still needs set up, a row each
// with its one button (Jan, 16 Dec 2026: "option B"). The founder's own AI
// says once a chat what is open, with this link (mcp.ts setupLine); the
// list is founder-step.ts setupOpen's, worked out now here (and kept, so
// the next chat's list is this one).
// - Payments: Get paid (get-paid.ts), for this company.
// - Socials: a button per network anyone can connect now (social-link.ts
//   linkConnectable: none still waiting for the network's approval). A click
//   (POST here, same origin) makes connectSocial's one-time link with the
//   founder's own connection used last, and opens it: whose account it is,
//   then the network's sign-in.
// - Daily ideas: the dashboard's button (routines-button.ts), the message
//   to their AI.
// - Voice (a Claude connection only): Always allow (/help#voice) and
//   Confirm in the chat (/account).
// Signed in, the company's owner only; no company named: the one used last.
// With its setup plan read in time (setup-plan.ts planFor): the Setup card
// (setup-card.ts) in place of the rows, each row's controls under its item
// (the networks under socials, Get paid under payments, the daily ideas'
// button, voice's two halves); a row the plan doesn't have stays below it.
// Not read in time: the rows, as before.
import { reserveDailyLimit } from "./caps";
import { usableGrant } from "./claude-org";
import { founderNow, keepStep, setupFactsOf, setupOpen, SETUP_PATH, STEPS } from "./founder-step";
import { ideasStatus } from "./ideas/state";
import { hideItem, planFor } from "./setup-plan";
import { companyPath } from "./company-path";
import { nextLine, ROUTINES_LINE, ROUTINES_SCRIPT, type RoutinesButton } from "./pages/routines-button";
import { connectBody, SETUP_NETWORKS, type Owned } from "./pages/connect-rows";
import type { Brand } from "./brand";
import type { Env } from "./types";
import { CONNECT_LINKS_PER_DAY, createConnectLink, isSocialNetwork, NETWORK_LABEL, usableAccounts } from "../capabilities/social/social";
import { linkConnectable } from "../capabilities/social/social-link";
import { lastGrant, networksFor } from "../mcp/mcp-claude";

export { SETUP_PATH };

/** Their own companies, the one asked for (slug or id) first; none asked: the one used last */
async function ownedCompanies(env: Pick<Env, "DB">, userId: string): Promise<Owned[]> {
  const { results } = await env.DB.prepare(`SELECT id, slug, name FROM "company" WHERE user_id = ? ORDER BY COALESCE(last_used_at, created_at) DESC`).bind(userId).all<Owned>();
  return (results ?? []).filter((c) => !!c.slug);
}

/** How long a page waits for the setup plan (the company page's too: worker.ts) */
export const PLAN_WAIT_MS = 800;

export type ConnectPage = { redirect: string } | { body: string; scripts: string[] };

/** GET /connect: the page (signed in; the caller checks) */
export async function connectPage(
  env: Env,
  o: { userId: string; url: URL; brand: Brand; routines: RoutinesButton; waitUntil?: (p: Promise<unknown>) => void; error?: string | null }
): Promise<ConnectPage> {
  const owned = await ownedCompanies(env, o.userId);
  if (!owned.length) return { body: `<h1>Connect</h1>${ROUTINES_LINE}${nextLine(STEPS.company, o.routines, o.brand)}`, scripts: [ROUTINES_SCRIPT] };
  const asked = o.url.searchParams.get("company");
  const company = asked ? owned.find((c) => c.slug === asked || c.id === asked) : owned[0];
  // Not theirs (or someone else's: a member's has no setup here): their own list
  if (!company) return { redirect: SETUP_PATH };
  // The plan, read meanwhile (its own object too, in a short wait: a slow one leaves the rows)
  const plan = planFor(env, { companyId: company.id, object: true, waitMs: PLAN_WAIT_MS });
  // Worked out now, and kept: the next chat's list is this one
  const f = await founderNow(env, o.userId);
  if (f && o.waitUntil) o.waitUntil(keepStep(env.DB, f).catch((e) => console.error("founder step not kept", String(e).slice(0, 120))));
  const facts = (f && setupFactsOf(f, company.id)) ?? { m: {}, confirmOn: false, ideasStopped: false };
  const voice = o.routines.clients.some((c) => c.ref === "claude");
  // Their own accounts count too: connected once, in every company (social/personal.ts)
  const connected = [...new Set((await usableAccounts(env.DB, company.id)).map((r) => r.network))];
  const ideas = await ideasStatus(env.DB, o.userId).catch(() => null);
  // Made with their connection used last: Claude's opens no page for Bluesky (mcp-claude.ts)
  const claude = !!(await lastGrant(env, o.userId))?.claude;
  const body = connectBody(
    {
      company,
      others: owned.filter((c) => c.id !== company.id),
      open: setupOpen(facts, { voice, pay: true }),
      allowSeen: !!facts.m.allowSeen,
      confirmOn: facts.confirmOn,
      voice,
      networks: networksFor({ claude }, SETUP_NETWORKS.filter(isSocialNetwork)).filter((n) => linkConnectable(env, n)).map((n) => ({ id: n, label: NETWORK_LABEL[n] })),
      connected: connected.map((n) => ({ id: n, label: NETWORK_LABEL[n] })),
      routines: { ...o.routines, ideas },
      error: o.error,
      plan: await plan
    },
    o.brand
  );
  return { body, scripts: [ROUTINES_SCRIPT] };
}

/** POST /connect (company, network): connectSocial's one-time link for
 *  this company and network, opened at once; else the page with why */
export async function connectPost(env: Env, o: { userId: string; fields: URLSearchParams; origin: string | null }): Promise<{ to: string } | { error: string; company: string }> {
  const companyId = String(o.fields.get("company") || "");
  const network = String(o.fields.get("network") || "");
  const company = await env.DB.prepare(`SELECT id, slug FROM "company" WHERE id = ? AND user_id = ?`).bind(companyId, o.userId).first<{ id: string; slug: string }>();
  if (!company) return { error: "Not your company.", company: "" };
  const back = company.slug;
  if (!isSocialNetwork(network) || !linkConnectable(env, network)) return { error: "That network can't be connected yet.", company: back };
  if (!o.origin) return { error: "Open this page on our own site.", company: back };
  const last = await lastGrant(env, o.userId);
  const grant = last && (await usableGrant(env, last.id)) ? last.id : null;
  if (!last || !grant) return { error: "Connect your AI first: the link is made for it.", company: back };
  if (!networksFor(last, [network]).length) return { error: `${NETWORK_LABEL[network]} can't be connected through Claude for now. Another AI app connected to your account can (not ChatGPT).`, company: back };
  if (!(await reserveDailyLimit(env.DB, `social_connect_links:${grant}`, CONNECT_LINKS_PER_DAY))) return { error: `${CONNECT_LINKS_PER_DAY} connect links today is the most. Try again tomorrow.`, company: back };
  const made = await createConnectLink(env.DB, o.origin, { grantId: grant, companyId: company.id, network });
  return { to: made.path };
}

/** POST SETUP_HIDE_PATH (company, item, undo): the Setup card's "Not for
 *  us", or its undo (setup-plan.ts hideItem), by the company's owner only
 *  (signed in and same origin: the caller, worker.ts isCrossSiteWrite).
 *  Back to the page it came from: the company's page or /connect. */
export async function setupHidePost(env: Pick<Env, "DB">, o: { userId: string; fields: URLSearchParams; referer: string | null; origin: string }): Promise<{ to: string } | { error: string; status: number }> {
  const companyId = String(o.fields.get("company") || "");
  const item = String(o.fields.get("item") || "");
  const company = await env.DB.prepare(`SELECT id, slug FROM "company" WHERE id = ? AND user_id = ?`).bind(companyId, o.userId).first<{ id: string; slug: string }>();
  if (!company) return { error: "Not your company.", status: 404 };
  const done = await hideItem(env.DB, company.id, item, !o.fields.get("undo"));
  if ("error" in done) return { error: done.error, status: 400 };
  const from = o.referer && URL.canParse(o.referer) ? new URL(o.referer) : null;
  const back = from?.origin === o.origin && (/^\/dashboard\/[^/]+$/.test(from.pathname) || from.pathname === SETUP_PATH) ? from.pathname + from.search : companyPath(company);
  return { to: back };
}
