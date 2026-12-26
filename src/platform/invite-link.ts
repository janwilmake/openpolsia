// An invite by a link, without an email address: "start something with a
// friend". The same invite as one by email (a company_invite row, the same
// token and address /invite/<token>; mcp-members.ts), but its email is ''
// (LINK_EMAIL): whoever opens it first and joins, signed in with a verified
// address, is in. So it gives less and ends sooner than one by email:
// - one person, always as a member (never admin, owner or paying): the row's
//   one acceptance (members.ts acceptInvite) is atomic, so of two who press
//   Join at once one is in, and a link in a group chat lets in one;
// - INVITE_TTL_MS, a seat of the company while it is open, the limits a day
//   of invites; 32 random bytes, stored only as a hash: it is shown once,
//   when it is made;
// - opening it changes nothing (link previews, mail scanners); only the
//   signed-in person's own click on this site joins (fromHere);
// - it works while who made it is the owner or an admin: a removal, a lower
//   role and a handover also withdraw it (members.ts closeLinks), so it
//   doesn't come back with them;
// - someone who was removed or left (claude-org.ts team_block) doesn't come
//   back by a link, only by an invite to their address;
// - who made it hears at once who joined, with the way to remove them.
// A link that is unknown, used, withdrawn or too old says the same words.
//
// Two pages (pages/invite-pages.ts, in the visitor's language): the link's
// own, and /share under it, for who made it: the phone's share sheet,
// WhatsApp, text, email, copy. We send nothing: the person shares it.
import { ipLimitKey } from "../capabilities/git/repos-host";
import { isSharing } from "../capabilities/payments/stripe-sharing";
import { sendPlatformEmail as sendMail } from "../capabilities/email/mail";
import { recordAudit } from "./audit";
import type { Auth } from "./auth";
import { brandOfHost, companyBrand } from "./brand";
import { capDay, reserveDailyLimit } from "./caps";
import { isBlocked, isMissing } from "./claude-org";
import { companyDo } from "./company-region";
import { companyPath } from "./company-path";
import { b64url, sha256Hex } from "./encode";
import { companyCard, emailVerified, mailName, personName, saveInviteWhy, whyOfInvite, type InviteWhy } from "./invite-why";
import { INVITES_PER_DAY, INVITES_PER_USER_DAY, INVITE_TTL_MS, LINK_EMAIL, acceptInvite, atLeast, insertInvite, roleOf } from "./members";
import { inviteClosedHTML, inviteJoinHTML, inviteSayHTML, inviteShareHTML } from "./pages/invite-pages";
import { signInRedirect } from "./sign-in";
import { isPhone, newNonce, startForMember, startPage } from "./start-flow";
import { langOf, langSwitch } from "./strings";
import type { Env } from "./types";

export const INVITE_PATH = "/invite/";
/** Wrong links one address (an IPv6 one by its /64) may open a day */
export const WRONG_LINKS_PER_IP_DAY = 100;

// ---------- Shared by every invite and transfer (mcp-members.ts) ----------

export const hashOf = (kind: string, s: string) => sha256Hex(`team-${kind}:` + s);
export const randomToken = (prefix: string) => prefix + b64url(crypto.getRandomValues(new Uint8Array(32)));
export const newInviteId = () => "inv_" + b64url(crypto.getRandomValues(new Uint8Array(9)));

/** A line in the company's log, with who did it (best effort). */
export async function teamNote(env: Env, companyId: string, text: string): Promise<void> {
  await (companyDo(env, companyId) as unknown as { teamNote(text: string): Promise<void> })
    .teamNote(text)
    .catch((e) => console.log("team note failed", String(e).slice(0, 120)));
}

/** verified: the address is verified (only then a mail's Reply-To) */
export async function userOf(db: D1Database, id: string): Promise<{ id: string; email: string; name: string | null; verified: boolean } | null> {
  const u = await db.prepare(`SELECT id, email, name FROM "user" WHERE id = ?`).bind(id).first<{ id: string; email: string | null; name: string | null }>();
  return u ? { id: u.id, email: String(u.email ?? ""), name: u.name, verified: await emailVerified(db, u.id) } : null;
}

/** One place of today's invites, for the company and for the person; else why not */
export async function takeInvite(db: D1Database, companyId: string, userId: string): Promise<string | null> {
  if (!(await reserveDailyLimit(db, `team_invite:${companyId}`, INVITES_PER_DAY))) return `Limit: ${INVITES_PER_DAY} invites a day for this company. Try again tomorrow (UTC).`;
  if (!(await reserveDailyLimit(db, `team_invite_user:${userId}`, INVITES_PER_USER_DAY))) return `Limit: ${INVITES_PER_USER_DAY} invites a day. Try again tomorrow (UTC).`;
  return null;
}

// ---------- Making one ----------

export const sharePath = (token: string) => `${INVITE_PATH}${token}/share`;

/** A new link, for the team page and the AI (the caller checked: an admin or
 *  the owner). token: only here, once. waiting: the company's payments run on
 *  its owner's own Stripe account (stripe-sharing.ts), so nobody can join
 *  yet: no link, it is emailed to who made it once they can (sendHeldInvites). */
export async function makeInviteLink(
  env: Env,
  v: { companyId: string; by: { id: string; email: string }; why?: InviteWhy; hold: (id: string) => Promise<void> }
): Promise<{ error: string } | { full: true } | { id: string; waiting: true } | { id: string; token: string; expiresAt: number }> {
  const db = env.DB;
  const limit = await takeInvite(db, v.companyId, v.by.id);
  if (limit) return { error: limit };
  const token = randomToken("opiv_");
  const id = newInviteId();
  const now = Date.now();
  if (!(await insertInvite(db, { id, tokenHash: await hashOf("invite", token), companyId: v.companyId, email: LINK_EMAIL, role: "member", invitedBy: v.by.id }, now))) return { full: true };
  if (v.why) await saveInviteWhy(db, id, v.why);
  if (await isSharing(db, v.companyId)) {
    await v.hold(id);
    return { id, waiting: true };
  }
  await teamNote(env, v.companyId, `${v.by.email} made an invite link for one person, as a member.`);
  return { id, token, expiresAt: now + INVITE_TTL_MS };
}

/** A link that waited (makeInviteLink) works now: its share page, emailed to who made it */
export async function emailReadyLink(env: Env, v: { id: string; companyId: string; company: string; to: string; origin: string; token: string }): Promise<boolean> {
  const url = v.origin + sharePath(v.token);
  return sendMail(
    env.RESEND_API_KEY,
    {
      to: v.to,
      brand: await companyBrand(env.DB, v.companyId),
      textIsData: true,
      subject: `Your invite link for ${v.company} is ready`,
      text: [`${v.company} has its own Stripe account now, so your friend can join.`, "", `Share the link: ${url}`, "", `It is for one person and works ${INVITE_TTL_MS / 86400_000} days.`].join("\n"),
      look: { links: [{ url, button: "Share the link" }] }
    },
    `invite-link-ready:${v.id}`
  ).catch(() => false);
}

// ---------- Its pages ----------

/** An invite as its pages read it (mcp-members.ts invitePage) */
export interface InviteLinkRow {
  id: string;
  company_id: string;
  invited_by: string;
  expires_at: number;
  accepted_at: number | null;
  accepted_by: string | null;
  revoked_at: number | null;
  name: string;
}

const wrongKey = (request: Request) => ipLimitKey(request.headers.get("cf-connecting-ip"), "invite_wrong_ip");

/** Too many wrong links from this address today: no more is looked up */
export async function tooManyWrong(request: Request, env: Env): Promise<boolean> {
  const n = await env.DB.prepare(`SELECT n FROM daily_cap WHERE day = ? AND kind = ?`).bind(capDay(), await wrongKey(request)).first<{ n: number }>().catch(() => null);
  return Number(n?.n) >= WRONG_LINKS_PER_IP_DAY;
}

/** The person's own click on a page of ours: a browser that says so (worker.ts
 *  isCrossSiteWrite lets a post without either header through; Join doesn't) */
const fromHere = (request: Request, url: URL): boolean => {
  const site = request.headers.get("sec-fetch-site");
  return site ? site === "same-origin" : request.headers.get("origin") === url.origin;
};

const see = (to: string) => new Response(null, { status: 303, headers: { Location: to, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });

/** What the pages show: the visitor's language, the host's brand */
const viewOf = (request: Request, url: URL, path: string) => ({ brand: brandOfHost(url.hostname), lang: langOf(request), phone: isPhone(request), nonce: newNonce(), path });

/** Unknown, used, withdrawn, too old: the same page, so it tells nothing */
export const closedLink = (request: Request, url: URL, tries = false): Response => {
  const v = viewOf(request, url, "/");
  return startPage(inviteClosedHTML(v, tries), { nonce: v.nonce, status: tries ? 429 : 410 });
};

/** /invite/<token> and /invite/<token>/share of a link (row: null, there is
 *  none). GET shows, only the POST joins. */
export async function inviteLinkPage(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, url: URL, auth: Auth, row: InviteLinkRow | null, hash: string, token: string, share: boolean): Promise<Response> {
  const db = env.DB;
  const switched = langSwitch(request, url);
  if (switched) return switched;
  if (!row) {
    await reserveDailyLimit(db, await wrongKey(request), WRONG_LINKS_PER_IP_DAY);
    return closedLink(request, url);
  }
  const path = INVITE_PATH + token;
  const view = viewOf(request, url, path);
  const post = request.method === "POST";
  const onward = async (userId: string) => see(await startForMember(env, request, userId, row.company_id, view.brand, { byLink: true }));
  const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
  const user = session ? { id: session.user.id, email: String(session.user.email || "") } : null;
  const mine = user ? await roleOf(db, row.company_id, user.id) : null;
  // Who came in by it opens it again: on where they were
  if (user && mine && row.accepted_by === user.id) return onward(user.id);
  const open = !row.accepted_at && !row.revoked_at && row.expires_at > Date.now() && atLeast(await roleOf(db, row.company_id, row.invited_by), "admin");
  if (!open) return closedLink(request, url);
  const by = await userOf(db, row.invited_by);
  const card = await companyCard(db, row.company_id);
  // Names as in the invite's email: no address in them
  const names = { by: personName(by?.name), company: mailName(row.name, card.hosts) ?? card.slug ?? "a company" };
  if (share) {
    if (post) return closedLink(request, url);
    return startPage(inviteShareHTML(view, { ...names, url: url.origin + path, until: row.expires_at }), { nonce: view.nonce });
  }
  if (!user) return post ? signInRedirect(request, path) : startPage(inviteJoinHTML(view, { ...names, signedIn: null }), { nonce: view.nonce });

  // --- Signed in ---
  // In already: who manages the team shares it, a member goes on
  if (mine) return atLeast(mine, "admin") ? see(sharePath(token)) : onward(user.id);
  if (!(await emailVerified(db, user.id))) return signInRedirect(request, path, { switchAccount: true });
  const say = (what: "blocked" | "full" | "wait", status: number) => startPage(inviteSayHTML(view, what, names), { nonce: view.nonce, status });
  const blocked = await isBlocked(db, row.company_id, user.email).catch((e) => {
    if (isMissing(e)) return false;
    throw e;
  });
  if (blocked) return say("blocked", 403);
  if (!post) {
    const { why } = await whyOfInvite(db, row.id);
    return startPage(inviteJoinHTML(view, { ...names, signedIn: { email: user.email, inviter: by?.email ?? "", why } }), { nonce: view.nonce });
  }
  if (!fromHere(request, url)) return see(path);
  if (await isSharing(db, row.company_id)) return say("wait", 409);
  if (!(await acceptInvite(db, hash, user))) {
    const now = await db.prepare(`SELECT accepted_at, accepted_by, revoked_at FROM company_invite WHERE token_hash = ?`).bind(hash).first<Pick<InviteLinkRow, "accepted_at" | "accepted_by" | "revoked_at">>();
    // Pressed twice: in. Someone else was first, or it was withdrawn just now
    if (now?.accepted_by === user.id) return onward(user.id);
    return !now || now.accepted_at || now.revoked_at ? closedLink(request, url) : say("full", 409);
  }
  ctx.waitUntil(teamNote(env, row.company_id, `${user.email} joined as a member (by ${by?.email || "an admin"}'s invite link).`));
  ctx.waitUntil(recordAudit(db, { companyId: row.company_id, kind: "user", actorId: user.id, label: user.email, via: "link", action: "invite.accept", detail: JSON.stringify({ role: "member", invitedBy: by?.email || null, link: true }) }));
  if (by) ctx.waitUntil(joinedMail(env, url, { id: row.id, companyId: row.company_id, company: names.company, to: by.email, slug: card.slug, who: { email: user.email, name: personName(session!.user.name) } }));
  return onward(user.id);
}

/** Who made the link hears at once who came in, with the way to undo it: the
 *  team on the company's page (the mail's link itself changes nothing) */
async function joinedMail(env: Env, url: URL, v: { id: string; companyId: string; company: string; to: string; slug: string | null; who: { email: string; name: string | null } }): Promise<void> {
  const brand = await companyBrand(env.DB, v.companyId);
  const team = `https://${url.hostname === "localhost" ? url.host : brand.siteDomain}${v.slug ? companyPath({ slug: v.slug }, "#team") : "/dashboard"}`;
  const sent = await sendMail(
    env.RESEND_API_KEY,
    {
      to: v.to,
      brand,
      textIsData: true,
      subject: `${v.who.name ?? v.who.email} joined ${v.company}`,
      text: [
        `${v.who.name ? `${v.who.name} (${v.who.email})` : v.who.email} joined ${v.company} as a member, with your invite link. The link works no more.`,
        "",
        `Not who you meant? Remove them here: ${team}`
      ].join("\n"),
      look: { links: [{ url: team, button: "See the team" }] }
    },
    `invite-link-joined:${v.id}`
  ).catch(() => false);
  if (!sent) console.error("invite link: who joined not emailed", v.id);
}
