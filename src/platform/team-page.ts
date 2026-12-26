// The Team card on a company's page (pages/account-pages.ts teamCard), for
// the owner and admins: who is in, who came by a link, the open invites. Its
// buttons, plain form posts from that page only: make an invite link, for one
// person or a few (on to its share page), withdraw an open one, take someone out. And for who just
// came in by a link, from the steps after it: leave. The same
// functions and rules as the members tool (mcp-members.ts); roles, invites
// by email and handovers stay there. Who pays is payer-routes.ts's (/pay).
import type { Auth } from "./auth";
import type { TeamCardView } from "./pages/account-pages";
import { companyPath } from "./company-path";
import { LINK_EMAIL, atLeast, companyMembersMax, companyPeople, companyWithRole, openInvites, type Role } from "./members";
import { FEW_MAX, cameByLink, isFew, joinedByFew, joinedByLink } from "./invite-accept";
import { sharePath } from "./invite-link";
import { brandOfHost } from "./brand";
import { inviteLeftHTML } from "./pages/invite-pages";
import { isPhone, newNonce, startPage } from "./start-flow";
import { langOf } from "./strings";
import type { Env } from "./types";
import { newLink, takeOut, withdrawLink } from "../mcp/mcp-members";
import { CONSENT_HEADERS, deleteMessagePageHTML } from "../mcp/pages/mcp-consent";

const PATH = /^\/api\/company\/([^/]{1,100})\/team$/;

/** May this role take that one out? As the tool's remove: an admin a member, the owner anyone but themselves */
const mayRemove = (mine: Role, theirs: Role) => theirs !== "owner" && (mine === "owner" || (mine === "admin" && theirs === "member"));

/** The card's rows, without who pays (worker.ts adds it for the owner) */
export async function teamView(db: D1Database, companyId: string, mine: Role): Promise<Pick<TeamCardView, "people" | "invites">> {
  const [people, invites, links, joined] = await Promise.all([companyPeople(db, companyId), openInvites(db, companyId), cameByLink(db, companyId), joinedByFew(db, companyId)]);
  const emailOf = (id: string) => people.find((p) => p.user_id === id)?.email ?? "someone who left";
  return {
    people: people.map((p) => ({
      id: p.user_id,
      email: p.email,
      name: p.name,
      role: p.role,
      byLinkFrom: p.role !== "owner" && links.has(p.user_id) ? emailOf(links.get(p.user_id)!) : null,
      remove: mayRemove(mine, p.role)
    })),
    invites: invites.map((i) => ({ id: i.id, email: i.email, link: i.email === LINK_EMAIL, joined: isFew(i.id) ? `${joined.get(i.id) ?? 0} of ${FEW_MAX} joined` : null, by: emailOf(i.invited_by), until: i.expires_at }))
  };
}

export async function handleTeamPage(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, url: URL, auth: Auth): Promise<Response | null> {
  const m = url.pathname.match(PATH);
  if (!m) return null;
  const back = { href: `/dashboard/${m[1]}`, label: "Back" };
  const to = (href: string) => new Response(null, { status: 303, headers: { Location: href, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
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
  const form = new URLSearchParams((await request.text().catch(() => "")).slice(0, 2000));
  const waitUntil = (p: Promise<unknown>) => ctx.waitUntil(p);
  const me = { id: session.user.id, email: session.user.email };
  const op = form.get("op");
  // Out again, right after joining by a link as the wrong account (start-pages.ts joinedAs)
  if (op === "leave") {
    const mine = await companyWithRole<{ id: string; name: string }>(env.DB, id, me.id, "member", "c.id, c.name");
    if (!mine || mine.role === "owner") return page("Not yours", "You aren't a member of this company.", 404);
    await takeOut(env, waitUntil, { companyId: mine.id, person: { ...me, role: mine.role }, by: null });
    const v = { brand: brandOfHost(url.hostname), lang: langOf(request), phone: isPhone(request), nonce: newNonce(), path: "/" };
    return startPage(inviteLeftHTML(v, mine.name, !!(await joinedByLink(env.DB, mine.id, me.id))?.open), { nonce: v.nonce });
  }
  const c = await companyWithRole<{ id: string; name: string; slug: string }>(env.DB, id, session.user.id, "admin", "c.id, c.name, c.slug");
  if (!c) return page("Not yours", "Only the company's owner and admins change this.", 404);
  back.href = companyPath(c, "#team");
  if (op === "link") {
    const made = await newLink(env, { companyId: c.id, by: me, origin: url.origin, few: form.get("for") === "few" });
    if ("error" in made) return page("Not today", made.error, 429);
    if ("full" in made) return page("The team is full", `${await companyMembersMax(env.DB, c.id)} people besides the owner is the most now, open invites too. Withdraw one or remove someone first.`, 409);
    if ("waiting" in made)
      return page(
        "Your link comes by email",
        `${c.name} takes payments through its owner's own Stripe account. Before a friend can join, it needs its own, so nobody else sees the owner's sales. Ask your AI: "Give ${c.name} its own Stripe account" (about 5 minutes). Then we email you the link.`,
        200
      );
    return to(sharePath(made.token));
  }
  if (op === "withdraw") {
    await withdrawLink(env, waitUntil, { companyId: c.id, id: form.get("id") ?? "", by: me.email });
    return to(back.href);
  }
  if (op === "remove") {
    const person = (await companyPeople(env.DB, c.id)).find((p) => p.user_id === form.get("user"));
    if (!person) return to(back.href);
    if (person.user_id === me.id || !atLeast(c.role, "admin") || !mayRemove(c.role, person.role)) return page("Not yours", "Only the owner removes an admin.", 403);
    await takeOut(env, waitUntil, { companyId: c.id, person: { id: person.user_id, email: person.email, role: person.role }, by: me.email });
    return to(back.href);
  }
  return to(back.href);
}
