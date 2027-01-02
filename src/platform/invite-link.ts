// An invite by a link, without an email address: "start something with a
// friend". The same invite as one by email (a company_invite row, the same
// token and address /invite/<token>; mcp-members.ts), but its email is ''
// (LINK_EMAIL): whoever opens it first and joins, signed in with a verified
// address, is in. So it gives less and ends sooner than one by email:
// - always as a member (never admin, owner or paying), and for one person,
//   or, when its maker chose so, for a few (FEW_MAX): taking the place is one
//   statement (invite-accept.ts), so of two who press Join at once for the
//   last place one is in;
// - INVITE_TTL_MS, a seat while it is open (for a few: none), the limits a day
//   of invites; 32 random bytes, stored only as a hash: it is shown once,
//   when it is made;
// - opening it changes nothing (link previews, mail scanners): the person's
//   own click on Join on this site does. Signed out, that click is kept
//   through the sign-in (the cookie below), so they press once;
// - it works while who made it is the owner or an admin: a removal, a lower
//   role and a handover also withdraw it (members.ts closeLinksOf), so it
//   doesn't come back with them;
// - an address that was removed or left (claude-org.ts team_block) doesn't
//   come back by a link, only by an invite to it. The same person with
//   another address would: so taking someone out withdraws every open link of
//   the company, and a new one is for whoever its maker gives it to.
//   Someone who left by themselves is only kept out by that address;
// - who made it hears at once who joined, with the way to remove them.
// A link that is unknown, used, withdrawn or too old says the same words.
// No limit on wrong ones: a key of 256 bits isn't guessed, and people share
// an address. On the way through the sign-in the key stays out of the
// database too (key-path.ts).
//
// Pressed Join, then signed in (JOIN_COOKIE): signed, for this link only,
// JOIN_MS, one use, set only by a same-origin POST. It joins only when
// - the session is newer than the press (this sign-in was for it);
// - Google or Microsoft made that session (their state is bound to this
//   browser), or a link emailed to the address this browser asked for after
//   the press (boundTo): so a sign-in link someone else sent can't put their
//   account in the company;
// - the account has no social accounts of its own: the company could use
//   those, so its owner reads that page signed in, and presses there.
// Else, and in another browser: the page with the button.
//
// Two pages (pages/invite-pages.ts, in the visitor's language): the link's
// own, and /share under it, for who made it: the phone's share sheet,
// WhatsApp, text, email, copy. We send nothing: the person shares it.
import { keepShares } from "../capabilities/social/inbox-share";
import { personalSocials } from "../capabilities/social/account-socials";
import { isSharing } from "../capabilities/payments/stripe-sharing";
import { sendPlatformEmail as sendMail } from "../capabilities/email/mail";
import { recordAudit } from "./audit";
import type { Auth } from "./auth";
import { brandOfHost, companyBrand } from "./brand";
import { reserveDailyLimit } from "./caps";
import { isBlocked, isMissing } from "./team-block";
import { companyDo } from "./company-region";
import { companyPath } from "./company-path";
import { b64url, sha256Hex, timingSafeEqual } from "./encode";
import { hmac } from "./hmac";
import { askAfterJoin } from "./ai-confirm";
import { FEW_MAX, acceptInvite, fewId, isFew, joinedBy, joinedByFew, placesLeft, takeJoinNews } from "./invite-accept";
import { hostCookie, keyPath, readHostCookie } from "./key-path";
import { companyCard, companyName, emailVerified, personName, posesAsUs, saveInviteWhy, whyOfInvite, type InviteWhy } from "./invite-why";
import { INVITES_PER_DAY, INVITES_PER_USER_DAY, INVITE_TTL_MS, LINK_EMAIL, atLeast, insertInvite, roleOf } from "./members";
import { inviteClosedHTML, inviteJoinHTML, inviteSayHTML, inviteShareHTML } from "./pages/invite-pages";
import { signInRedirect } from "./sign-in";
import { isPhone, newNonce, startForMember, startPage } from "./start-flow";
import { langOf, langSwitch } from "./strings";
import type { Env } from "./types";

export const INVITE_PATH = "/invite/";

// ---------- Shared by every invite and transfer (mcp-members.ts) ----------

export const hashOf = (kind: string, s: string) => sha256Hex(`team-${kind}:` + s);
export const randomToken = (prefix: string) => prefix + b64url(crypto.getRandomValues(new Uint8Array(32)));
/** An address as someone else may see it: b***@example.com */
export const mask = (email: string) => email.replace(/^(.)[^@]*(@.*)$/, "$1***$2");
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
  v: { companyId: string; by: { id: string; email: string }; /** For a few friends, not one */ few?: boolean; why?: InviteWhy; hold: (id: string) => Promise<void> }
): Promise<{ error: string } | { full: true } | { id: string; waiting: true } | { id: string; token: string; expiresAt: number }> {
  const db = env.DB;
  const limit = await takeInvite(db, v.companyId, v.by.id);
  if (limit) return { error: limit };
  const token = randomToken("opiv_");
  const id = v.few ? fewId(newInviteId()) : newInviteId();
  const now = Date.now();
  if (!(await insertInvite(db, { id, tokenHash: await hashOf("invite", token), companyId: v.companyId, email: LINK_EMAIL, role: "member", invitedBy: v.by.id }, now))) return { full: true };
  if (v.why) await saveInviteWhy(db, id, v.why);
  if (await isSharing(db, v.companyId)) {
    await v.hold(id);
    return { id, waiting: true };
  }
  await teamNote(env, v.companyId, `${v.by.email} made an invite link for ${v.few ? `up to ${FEW_MAX} people, as members` : "one person, as a member"}.`);
  return { id, token, expiresAt: now + INVITE_TTL_MS };
}

/** A link that waited (makeInviteLink) works now: its share page, emailed to who made it */
export async function emailReadyLink(env: Env, v: { id: string; companyId: string; company: string; to: string; origin: string; token: string }): Promise<boolean> {
  const url = v.origin + sharePath(v.token);
  const few = isFew(v.id);
  // (not counted: the most it can be)
  const n = few ? await placesLeft(env.DB, v.companyId, v.id).catch(() => FEW_MAX) : 1;
  return sendMail(
    env.RESEND_API_KEY,
    {
      to: v.to,
      brand: await companyBrand(env.DB, v.companyId),
      textIsData: true,
      subject: `Your invite link for ${v.company} is ready`,
      text: [`${v.company} has its own Stripe account now, so your friend${few ? "s" : ""} can join.`, "", `Share the link: ${url}`, "", `${n ? `It is for ${n > 1 ? `up to ${n} people` : "one person"} and works` : "The team is full now: they can join once there is a seat. It works"} ${INVITE_TTL_MS / 86400_000} days.`].join("\n"),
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
export const closedLink = (request: Request, url: URL): Response => {
  const v = viewOf(request, url, "/");
  return startPage(inviteClosedHTML(v), { nonce: v.nonce, status: 410 });
};

/** Still for someone: not used or withdrawn, in time, its maker still an admin or the owner */
const isOpen = async (db: D1Database, row: InviteLinkRow): Promise<boolean> =>
  !row.accepted_at && !row.revoked_at && row.expires_at > Date.now() && atLeast(await roleOf(db, row.company_id, row.invited_by), "admin");

/** Names as in the invite's email: no address in them, none that could pass
 *  for us. A company without one ("Firmkit Security"): the team of who invites */
async function namesOf(db: D1Database, row: InviteLinkRow) {
  const by = await userOf(db, row.invited_by);
  const card = await companyCard(db, row.company_id);
  const name = personName(by?.name);
  return { by, slug: card.slug, names: { by: name, company: companyName(row.name, card) ?? (name ? `Team ${name}` : "Team") } };
}

/** The company of an open link, for the sign-in page on the way to it
 *  (sign-in.ts). null: any other page, or a link that doesn't work */
export async function linkCompany(db: D1Database, next: string): Promise<string | null> {
  const path = keyPath(next);
  if (!path?.startsWith(INVITE_PATH)) return null;
  try {
    const row = await db
      .prepare(`SELECT i.id, i.company_id, i.invited_by, i.expires_at, i.accepted_at, i.accepted_by, i.revoked_at, c.name FROM company_invite i JOIN "company" c ON c.id = i.company_id WHERE i.token_hash = ? AND i.email = ''`)
      .bind(await hashOf("invite", path.slice(INVITE_PATH.length)))
      .first<InviteLinkRow>();
    return row && (await isOpen(db, row)) ? (await namesOf(db, row)).names.company : null;
  } catch {
    return null;
  }
}

// ---------- Join, pressed before the sign-in ----------

const JOIN_COOKIE = "op_join";
export const JOIN_MS = 10 * 60_000;
interface Press {
  /** The link's hash */
  hash: string;
  at: number;
  once: string;
  /** The address a sign-in link was asked for after it, hashed; "" none */
  to: string;
}
const pressMac = async (env: Env, body: string) => b64url(await hmac(env.BETTER_AUTH_SECRET, "invite-join|" + body));
const addressKey = (email: string) => sha256Hex("invite-join-to:" + email.trim().toLowerCase());
async function pressCookie(env: Env, url: URL, p: Press): Promise<string> {
  const body = [p.hash, p.at, p.once, p.to].join(".");
  return hostCookie(url, JOIN_COOKIE, `${body}.${await pressMac(env, body)}`, Math.max(1, Math.ceil((p.at + JOIN_MS - Date.now()) / 1000)));
}
async function pressOf(request: Request, env: Env): Promise<Press | null> {
  const v = readHostCookie(request, JOIN_COOKIE) ?? "";
  const i = v.lastIndexOf(".");
  if (i < 0 || !timingSafeEqual(v.slice(i + 1), await pressMac(env, v.slice(0, i)))) return null;
  const [hash, at, once, to] = v.slice(0, i).split(".");
  const age = Date.now() - Number(at);
  return age >= 0 && age <= JOIN_MS ? { hash, at: Number(at), once, to } : null;
}

/** A sign-in link was asked for in this browser (sign-in.ts): the press goes
 *  with that address only. null: nothing pressed here */
export async function boundTo(request: Request, env: Env, url: URL, email: string): Promise<string | null> {
  const p = await pressOf(request, env);
  return p && pressCookie(env, url, { ...p, to: await addressKey(email) });
}

/** This visit finishes the press (the rules at the top); it is used up by asking */
async function finishesPress(request: Request, env: Env, hash: string, session: { id: string; createdAt: Date | string }, user: { id: string; email: string }): Promise<boolean> {
  const p = request.method === "GET" ? await pressOf(request, env) : null;
  if (!p || p.hash !== hash || !(new Date(session.createdAt).getTime() >= p.at)) return false;
  try {
    const how = (await env.DB.prepare(`SELECT sign_in FROM "session" WHERE id = ?`).bind(session.id).first<{ sign_in: string | null }>())?.sign_in;
    const mine = p.to === (await addressKey(user.email));
    if (p.to ? !mine : how !== "google" && how !== "microsoft") return false;
    if ((await personalSocials(env, user.id)).some((n) => n.accounts.length)) return false;
    // (by the day of the press, so midnight doesn't give a second use)
    return !!(await env.DB.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES (?, ?, 1) ON CONFLICT(day, kind) DO NOTHING RETURNING n`).bind(new Date(p.at).toISOString().slice(0, 10), `invite_join:${p.once}`).first());
  } catch (e) {
    console.error("invite link: the press not read", String(e).slice(0, 120));
    return false;
  }
}

/** /invite/<token> and /invite/<token>/share of a link (row: null, there is
 *  none). Any answer to someone signed in ends the press in their cookie. */
export async function inviteLinkPage(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, url: URL, auth: Auth, row: InviteLinkRow | null, hash: string, token: string, share: boolean): Promise<Response> {
  const switched = langSwitch(request, url);
  if (switched) return switched;
  const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
  const res = await answerLink(request, env, ctx, url, session, row, hash, token, share);
  if (session && readHostCookie(request, JOIN_COOKIE) !== null) res.headers.append("Set-Cookie", hostCookie(url, JOIN_COOKIE, "", 0));
  return res;
}

type Session = Awaited<ReturnType<Auth["api"]["getSession"]>>;
/** GET shows, and joins only to finish a press; the POST joins */
async function answerLink(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, url: URL, session: Session, row: InviteLinkRow | null, hash: string, token: string, share: boolean): Promise<Response> {
  const db = env.DB;
  if (!row) return closedLink(request, url);
  const path = INVITE_PATH + token;
  const view = viewOf(request, url, path);
  const post = request.method === "POST";
  const onward = async (userId: string) => see(await askAfterJoin(env, userId, row.company_id, await startForMember(env, request, userId, row.company_id, view.brand, { aiFirst: true })));
  const user = session ? { id: session.user.id, email: String(session.user.email || ""), name: session.user.name } : null;
  const joined = (u: NonNullable<typeof user>) => {
    ctx.waitUntil(tellJoined(env, url, row, u));
    return onward(u.id);
  };
  const mine = user ? await roleOf(db, row.company_id, user.id) : null;
  // Who came in by it opens it again: on where they were
  const cameBy = async (id: string) => row.accepted_by === id || (await joinedBy(db, row.id, id));
  if (user && mine && (await cameBy(user.id))) return joined(user);
  if (!(await isOpen(db, row))) return closedLink(request, url);
  const { by, names } = await namesOf(db, row);
  if (share) {
    if (post) return closedLink(request, url);
    // How full the team is: only for who manages it, not for anyone with the link
    const left = isFew(row.id) ? (atLeast(mine, "admin") ? await placesLeft(db, row.company_id, row.id) : FEW_MAX) : null;
    return startPage(inviteShareHTML(view, { ...names, url: url.origin + path, until: row.expires_at, few: left }), { nonce: view.nonce });
  }
  const page = async (signedInAs: string | null) => {
    const { why } = await whyOfInvite(db, row.id);
    const inviter = by?.email ?? "";
    // (their own words, before anyone signed in: not when they could pass for us)
    const said = signedInAs || !why || !posesAsUs(why) ? why : null;
    return startPage(inviteJoinHTML(view, { ...names, why: said, inviter: signedInAs ? inviter : mask(inviter), signedInAs }), { nonce: view.nonce });
  };
  if (!user) {
    if (!post) return page(null);
    const res = signInRedirect(request, path);
    if (fromHere(request, url)) res.headers.append("Set-Cookie", await pressCookie(env, url, { hash, at: Date.now(), once: b64url(crypto.getRandomValues(new Uint8Array(12))), to: "" }));
    return res;
  }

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
  if (post && !fromHere(request, url)) return see(path);
  if (!post && !(await finishesPress(request, env, hash, session!.session, user))) return page(user.email);
  if (await isSharing(db, row.company_id)) return say("wait", 409);
  // The answer of the database can get lost after the join went through: look
  let lost: unknown = null;
  await keepShares(env, row.company_id);
  const took = await acceptInvite(db, hash, user).catch((e) => {
    lost = e;
    return false;
  });
  if (!took) {
    const now = await db.prepare(`SELECT accepted_at, accepted_by, revoked_at FROM company_invite WHERE token_hash = ?`).bind(hash).first<Pick<InviteLinkRow, "accepted_at" | "accepted_by" | "revoked_at">>();
    // Pressed twice (or two links at once): in. Someone else was first, or it was withdrawn just now;
    // or they were in by it before and aren't any more: once each
    const before = await joinedBy(db, row.id, user.id);
    if (now?.accepted_by === user.id || (await roleOf(db, row.company_id, user.id))) return joined(user);
    if (lost) throw lost;
    return !now || now.accepted_at || now.revoked_at || before ? closedLink(request, url) : say("full", 409);
  }
  return joined(user);
}

/** Someone is in by this link: a line in the company's log and audit, an email
 *  to who made it. Once (takeJoinNews); never in the way of who joined. */
async function tellJoined(env: Env, url: URL, row: InviteLinkRow, user: { id: string; email: string; name: string | null }): Promise<void> {
  const db = env.DB;
  try {
    if (!(await takeJoinNews(db, row.id, user.id))) return;
    const { by, slug, names } = await namesOf(db, row);
    await Promise.all([
      teamNote(env, row.company_id, `${user.email} joined as a member (by ${by?.email || "an admin"}'s invite link).`),
      recordAudit(db, { companyId: row.company_id, kind: "user", actorId: user.id, label: user.email, via: "link", signedIn: "website", action: "invite.accept", detail: JSON.stringify({ role: "member", invitedBy: by?.email || null, link: true }) }),
      by && joinedMail(env, url, { id: row.id, userId: user.id, companyId: row.company_id, company: names.company, to: by.email, slug, who: { email: user.email, name: personName(user.name) } })
    ]);
  } catch (e) {
    console.error("invite link: who joined not told", row.id, String(e).slice(0, 120));
  }
}

/** Who made the link hears at once who came in, with the way to undo it: the
 *  team on the company's page (the mail's link itself changes nothing) */
async function joinedMail(env: Env, url: URL, v: { id: string; userId: string; companyId: string; company: string; to: string; slug: string | null; who: { email: string; name: string | null } }): Promise<void> {
  const brand = await companyBrand(env.DB, v.companyId);
  // By a link for a few: how many now (not known: without the number)
  const few = isFew(v.id);
  const n = few ? await joinedByFew(env.DB, v.companyId).then((m) => m.get(v.id) ?? 0, () => 0) : 0;
  const team = `https://${url.hostname === "localhost" ? url.host : brand.siteDomain}${v.slug ? companyPath({ slug: v.slug }, "#team") : "/dashboard"}`;
  const sent = await sendMail(
    env.RESEND_API_KEY,
    {
      to: v.to,
      brand,
      textIsData: true,
      subject: `${v.who.name ?? v.who.email} joined ${v.company}`,
      text: [
        `${v.who.name ? `${v.who.name} (${v.who.email})` : v.who.email} joined ${v.company} as a member, with your invite link${n ? ` (${n} of ${FEW_MAX} joined)` : ""}.${few && n < FEW_MAX ? "" : " The link works no more."}`,
        "",
        `Not who you meant? Remove them here: ${team}`
      ].join("\n"),
      look: { links: [{ url: team, button: "See the team" }] }
    },
    `invite-link-joined:${v.id}${few ? `:${v.userId}` : ""}`
  ).catch(() => false);
  if (!sent) console.error("invite link: who joined not emailed", v.id);
}
