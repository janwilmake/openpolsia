// Live Stripe money from a connected agent waits for the founder's click
// (decision of 6 December 2026, for the connector directories):
// - stripeRead and stripeWrite over MCP send test mode and live reads at
//   once, but every live write (stripeWrite) becomes a card (stripe_live_request, stripe-tools.ts) and the
//   answer carries a confirm link for the founder.
// - A rule that lets an app send a kind of live request (refunds, coupons,
//   invoices, subscriptions: a stripe_app_rule card, made when the app asked
//   or by stripeRule allow for a kind the founder refused) is approved the
//   same way: otherwise the model could write an app script that asks, allow
//   it, and run the script again.
// - A post card the model can't approve itself (no posting rule covers it:
//   social/post-rule.ts), and the posting rule's own card: the page shows
//   the post as it goes out (social/post-approval.ts), or what the rule
//   allows. A post's page is for the owner or an admin (both decide posts);
//   every other card's, only the owner's.
// Only the link approves these cards (LINK_ONLY_ACTIONS): decideCard over
// MCP can't (mcp-apps.ts gives a fresh link instead, and the company DO's
// MCP path has no such actions: mcpFounderDeps here), because a tool call
// can't tell the founder's tap in the approvals view from the model's own
// call. Rejecting, and revoking a rule, stay direct.
//
// The link: /mcp/approve/<token>, one use, APPROVAL_LINK_TTL_MS (a single
// post's: POST_LINK_TTL_MS). Only the
// token's SHA-256 is stored (stripe_approval_link, migration 0045). GET
// shows the signed-in founder it was made for exactly what is sent (the
// request, amounts with their currency, the Stripe ids, what each
// parameter is) with Confirm and Reject, or for a rule what it permits
// (which app, which kind, live, until revoked); signed out, it goes to sign-in
// first. The POST (same-origin only, worker.ts isCrossSiteWrite) needs the
// same founder's session, that they still own the company, that the
// connection that made the link is still live, and that the card still
// waits; it uses the link first (a second click is refused), then the
// company DO decides the card on the founder's path: the stored request is
// sent once (the card's own idempotency key and stripe_sent_request record
// it), or the rule is stored, and the result is stored on the card. The agent can't use the link:
// it needs the founder's browser session. One exception, off by default:
// "Confirm in the chat" (mcp/confirm-in-chat.ts) runs the same page and
// click for the founder's yes in the chat.
//
// Since 15 December 2026 (confirmations.ts, stepup.ts): every such card
// also waits in the founder's inbox (/approvals: makeApprovalLink indexes
// it, CONFIRM_TTL_MS), approved there by the same page and click
// (approvalPage with a confirmation instead of a link), and Confirm, by
// the link or the inbox, needs a passkey check of the founder's in the last
// STEPUP_MS (an AI driving the browser can't pass the system's prompt).
// Without one, Confirm asks for it right on the page and then sends the
// same form (passkey-client.ts; 24 December 2026): the POST is checked as
// ever, only the check is made first.
// A rule (an app's live one, the posting rule) lasts: its check is made for
// that card alone and used once, not a batch's (OWN_CHECK_ACTIONS).
// The chat's yes (via "chat") is the founder's own opt-in and stays as it
// was, but never turns a rule on (an app's live one, the posting rule): a
// standing permission always takes the passkey.
// Putting something on sale (a new product, price or payment link, and
// nothing given away: stripe-sell.ts) needs only the signed-in click since
// 20 December 2026: the money only comes in, to the founder's own account.
// A single post's link needs no passkey and isn't in the inbox (an admin
// decides it too); the posting rule, which lets the AI post from then on, does.
import { approvalLook } from "../../platform/pages/approval-look";
import { recordAudit } from "../../platform/audit";
import { type Auth } from "../../platform/auth";
import { signInRedirect } from "../../platform/sign-in";
import { reserveDailyLimit } from "../../platform/caps";
import { b64url, sha256Hex } from "../../platform/encode";
import { usableGrant } from "../../platform/claude-org";
import { cardActionOf, markDecidedBy, type Card } from "../../platform/cards";
import { founderCard, type FounderCardAnswer, type FounderCardDeps } from "../../platform/founder-cards";
import { CONSENT_HEADERS, consentPage, deleteMessagePageHTML, liveApprovalPageHTML, appRuleApprovalPageHTML, ownerAccountPageHTML, type LiveApprovalView, type AppRuleApprovalView } from "../../mcp/pages/mcp-consent";
import { adsApprovalPageHTML, adsApprovalView, checkApproval, recordApproval } from "../ads/ads-approval";
import { snapshotLanding } from "../ads/ads-landing";
import { selfFetch } from "../../platform/self-fetch";
import { cardConfirmationId, closeCardConfirmation, inboxLine, indexCard, settleConfirmation } from "../../platform/confirmations";
import { hasStepup, stepupGate, useStepup, verifyHref, withBothSites, withPageScript } from "../../platform/stepup";
import { ADS_CAMPAIGN_ACTION } from "../ads/ads-const";
import { STRIPE_LIVE_REQUEST_ACTION, STRIPE_APP_RULE_ACTION, STRIPE_OWNER_ACCOUNT_ACTION, STRIPE_SHARED_LINK_ACTION, amountShown, refundedId, heldParams, oneLine } from "./stripe-tools";
import { sellsOnly } from "./stripe-sell";
import { POST_RULE_ACTION, ruleText } from "../social/post-rule";
import { withParents } from "../social/post-parent";
import { postApprovalPageHTML, postRejectPageHTML, postApprovalView, postRuleApprovalPageHTML, postSeen, postTargets, timePassed, type postSeenOf } from "../social/post-approval";
import { othersTiktok } from "../social/social";
import { companyWithRole } from "../../platform/members";
import type { Env } from "../../platform/types";
import { companyDo } from "../../platform/company-region";

export const APPROVAL_LINK_PATH = "/mcp/approve/";
export const APPROVAL_LINK_TTL_MS = 15 * 60_000;
/** A single post's link: a day (Jan, 19 Dec 2026). It moves no money, opens only
 *  for the signed-in founder it was made for, works once, and posts only what
 *  its page showed (postSeen). The chat's code for it stays 15 minutes
 *  (confirm-in-chat.ts): a yes must belong to what was just asked. */
export const POST_LINK_TTL_MS = 24 * 3600_000;
/** How long a link works, in words, for the answer that holds it */
export const linkLasts = (minutes: number) => (minutes >= 120 ? `${Math.round(minutes / 60)} hours` : `${minutes} minutes`);
/** Confirm links per connection and day */
export const APPROVAL_LINKS_PER_DAY = 50;
/** Card actions only a confirm link approves, never decideCard over MCP */
export const LINK_ONLY_ACTIONS = [STRIPE_LIVE_REQUEST_ACTION, STRIPE_APP_RULE_ACTION, ADS_CAMPAIGN_ACTION, STRIPE_OWNER_ACCOUNT_ACTION, STRIPE_SHARED_LINK_ACTION, POST_RULE_ACTION];
/** ... of which the founder's yes outlasts a batch's passkey check */
const OWN_CHECK_ACTIONS = [STRIPE_APP_RULE_ACTION, POST_RULE_ACTION];
const TOKEN = /^opap_[A-Za-z0-9_-]{43}$/;
const MINUTES = APPROVAL_LINK_TTL_MS / 60_000;
export const approvalLinkHash = (token: string) => sha256Hex("stripe-approval:" + token);
const hashOf = approvalLinkHash;

/** What deciding a card over MCP gets (decideCard, company-do.ts
 *  mcpFounderCard): the founder's path without the link-only actions, so
 *  approving such a card there can't run it, whoever calls (the model or
 *  the approvals view). */
export function mcpFounderDeps(d: FounderCardDeps): FounderCardDeps {
  return {
    ...d,
    actions: async () => Object.fromEntries(Object.entries(await d.actions()).filter(([name]) => !LINK_ONLY_ACTIONS.includes(name)))
  };
}

/** The founder's click on a confirm link, in the company's object
 *  (company-do.ts mcpLinkCardDecision): only cards of the link-only actions,
 *  and post cards. seen: a post as its page showed it; cards.ts checks it
 *  next to the post's claim. markOnly: none of a post's channels has an
 *  account, so it is marked as posted. */
export async function linkCardDecision(o: { sql: any; deps: FounderCardDeps; id: string; decision: "approve" | "reject"; by?: string; via: string; seen?: string; markOnly?: boolean }): Promise<FounderCardAnswer> {
  const row = [...o.sql.exec("SELECT kind, payload FROM card WHERE id = ?", o.id)][0] as { kind?: string; payload?: string } | undefined;
  const action = cardActionOf(row);
  const post = row?.kind === "post" && !action;
  if (!post && !LINK_ONLY_ACTIONS.includes(action)) return { status: 400, body: { error: "This card isn't approved by a confirm link." } };
  if (post && o.decision === "approve" && typeof o.seen !== "string") return { status: 400, body: { error: "Open the link again: the post goes out only as its page showed it." } };
  // Checked in cards.ts on the very payload it claims: an edit can't slip in between
  const same = async (payload: string) => {
    const now = await postSeen(withParents(o.sql, JSON.parse(payload || "{}")), o.deps.publisher);
    return "seen" in now && now.seen === o.seen ? now.media : null;
  };
  const out = await founderCard(post && o.decision === "approve" ? { ...o.deps, same } : o.deps, o.id, "decide", { action: o.decision === "approve" ? (post && o.markOnly ? "done" : "approve") : "reject" });
  // Who decided it: the founder, on their confirm link or in the chat (cards.ts)
  if (out.status === 200 && typeof o.by === "string") {
    markDecidedBy(o.sql, o.id, o.by, o.via);
    if (out.body.card && out.body.card.status !== "pending") out.body.card = { ...out.body.card, decided_by: o.by.slice(0, 320) };
  }
  return out;
}

/** Who asks for a link: the MCP connection (the worker checked its grant). */
export interface ApprovalLinkOwner {
  grantId: string;
  userId: string;
  origin: string;
}

/** A confirm link for one card, or why none was made. */
export async function makeApprovalLink(
  db: D1Database,
  o: ApprovalLinkOwner & { companyId: string; cardId: string; /** A single post: its inbox entry is the company's object's (post-approval.ts postsWaiting) */ post?: boolean }
): Promise<{ url: string; expiresInMinutes: number; approvals?: { pending: number; inbox: string } } | { error: string }> {
  if (!o.grantId || !o.userId) return { error: "No confirm link from here." };
  if (!(await reserveDailyLimit(db, `stripe_approval_links:${o.grantId}`, APPROVAL_LINKS_PER_DAY))) {
    return { error: `This connection made ${APPROVAL_LINKS_PER_DAY} confirm links today, the most a day (UTC).` };
  }
  const token = "opap_" + b64url(crypto.getRandomValues(new Uint8Array(32)));
  const now = Date.now();
  await db
    .prepare(`INSERT INTO stripe_approval_link (token_hash, grant_id, user_id, company_id, card_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .bind(await hashOf(token), o.grantId, o.userId, o.companyId, o.cardId, new Date(now).toISOString(), now + (o.post ? POST_LINK_TTL_MS : APPROVAL_LINK_TTL_MS))
    .run();
  if (o.post) return { url: o.origin + APPROVAL_LINK_PATH + token, expiresInMinutes: POST_LINK_TTL_MS / 60_000 };
  // It waits in the founder's inbox too (/approvals), for CONFIRM_TTL_MS
  await indexCard(db, { userId: o.userId, companyId: o.companyId, cardId: o.cardId, grantId: o.grantId }, now).catch((e) => console.error("confirmation not indexed", String(e).slice(0, 120)));
  const approvals = await inboxLine(db, o.userId, o.origin, o.grantId).catch(() => undefined);
  return { url: o.origin + APPROVAL_LINK_PATH + token, expiresInMinutes: MINUTES, ...(approvals ? { approvals } : {}) };
}

/** The company DO's methods the link uses (company-do.ts). */
export interface ApprovalLinkStub {
  mcpAppData(company: { id: string; slug: string; name: string }, what: "cards"): Promise<{ cards: Card[] }>;
  mcpLinkCardDecision(company: { id: string; slug: string; name: string }, cardId: string, decision: "approve" | "reject", by?: string, via?: "link" | "chat", seen?: string, markOnly?: boolean, approver?: string): Promise<FounderCardAnswer>;
  mcpPostSeen(company: { id: string; slug: string; name: string }, cardId: string): ReturnType<typeof postSeenOf>;
}

const STRIPE_ID = /\b(?:cus|ch|py|pi|re|in|ii|sub|si|price|prod|plink|cs|promo|seti|pm|src|dp|txn|cn|bps)_[A-Za-z0-9]+\b/g;

/** The page's view of a card's stored request: exactly what is sent. */
export function approvalView(companyName: string, card: Card): LiveApprovalView {
  const p = (card.payload || {}) as Record<string, any>;
  const held = (p._req || {}) as { method?: string; path?: string; query?: string; body?: string };
  // Every parameter that is sent (the query string's too)
  const params = heldParams({ query: String(held.query || ""), body: String(held.body || "") });
  const what = String(p.what || "")
    .split("\n")
    .filter(Boolean)
    .map(oneLine);
  // Amounts from the parameters themselves (never from the text above, which
  // holds what the caller wrote), with the request's currency or the one
  // read from the refunded payment when the card was made
  const currency = (typeof p._currency === "string" && p._currency) || (refundedId(held.path, params) ? "" : params.get("currency")) || "";
  const amounts = [...params].flatMap(([k, v]) => {
    const amount = amountShown(params, k, v, currency);
    return amount ? [oneLine(`${k}: ${amount.text}`)] : [];
  });
  const ids = [...new Set([...`${held.path || ""} ${[...params.values()].join(" ")}`.matchAll(STRIPE_ID)].map((m) => m[0]))];
  return { companyName, request: oneLine(`${held.method || "?"} ${held.path || "?"}${held.query || ""}`), amounts, ids, what: what.length ? what : ["(no parameters)"], sells: sellsOnly(held) };
}

/** The page's view of an app rule's card: what allowing it permits. */
export function appRuleView(companyName: string, card: Card): AppRuleApprovalView {
  const p = (card.payload || {}) as Record<string, any>;
  return {
    companyName,
    app: oneLine(String(p._app || "?")),
    allows: oneLine(String(p.allows || "send this kind of request")),
    kind: oneLine(String(p._kind || "?")),
    example: String(p.example || "")
      .split("\n")
      .filter(Boolean)
      .map(oneLine)
  };
}

const pageOfBase = (title: string, message: string, status = 200, back?: { href: string; label: string }) => new Response(deleteMessagePageHTML(title, message, back), { status, headers: CONSENT_HEADERS });
const pageOf = pageOfBase;
const INBOX_BACK = { href: "/approvals", label: "Approvals" };

/** Where a confirm page's card comes from: a link's hash, or the founder's
 *  inbox entry (approvals.ts) */
export type ApprovalSource = { hash: string } | { confirmation: string };


/** GET /mcp/approve/<token>: the confirm page for the signed-in founder it
 *  was made for. POST decision=approve|reject: the click (one use). */
export const handleApprovalLink = async (request: Request, env: Env, url: URL, auth: Auth, ctx?: ExecutionContext): Promise<Response> => approvalLook(await approvalLink(request, env, url, auth, ctx));
async function approvalLink(request: Request, env: Env, url: URL, auth: Auth, ctx?: ExecutionContext): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") return pageOf("Not here", "Open the link in your browser.", 405);
  const token = url.pathname.slice(APPROVAL_LINK_PATH.length);
  if (!TOKEN.test(token)) return pageOf("Unknown link", "This confirm link doesn't exist. Ask your agent for a new one.", 404);
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    if (request.method === "POST") return pageOf("Signed out", "Sign in, then open the link again.", 401);
    return signInRedirect(request, url.pathname);
  }
  const page = approvalPage(request, env, url, { hash: await hashOf(token) }, { id: session.user.id, email: session.user.email, via: "link" }, ctx);
  // A click goes on when its page is left (as on /approvals)
  if (request.method === "POST") ctx?.waitUntil(page.catch(() => {}));
  return page;
}

/** The page and its click for a link's hash, once it is known who does it:
 *  the signed-in founder (via "link"), or the founder's yes in the chat
 *  (via "chat": confirm-in-chat.ts, the only other caller). */
export async function approvalPage(request: Request, env: Env, url: URL, src: ApprovalSource | string, who: { id: string; email?: string | null; via: "link" | "chat" }, ctx?: ExecutionContext): Promise<Response> {
  const r = await approvalPageOf(request, env, url, src, who, ctx);
  // In the browser, after a check with a passkey from before: the offer to use it on both sites
  return who.via === "link" ? withBothSites(request, env, who.id, url, r) : r;
}

async function approvalPageOf(request: Request, env: Env, url: URL, src: ApprovalSource | string, who: { id: string; email?: string | null; via: "link" | "chat" }, ctx?: ExecutionContext): Promise<Response> {
  const userId = who.id;
  const now = Date.now();
  const source: ApprovalSource = typeof src === "string" ? { hash: src } : src;
  const inbox = "confirmation" in source;
  const pageOf = (title: string, message: string, status = 200) => pageOfBase(title, message, status, inbox ? INBOX_BACK : undefined);
  const why = async () => {
    if ("confirmation" in source) {
      const row = await env.DB.prepare(`SELECT status, expires_at FROM confirmation WHERE id = ? AND (user_id = ? OR kind = 'post')`).bind(source.confirmation, userId).first<{ status: string; expires_at: number }>();
      if (!row) return pageOf("Unknown", "This doesn't wait for you, or it is for another account.", 404);
      if (row.status !== "pending") return pageOf("Already handled", "This isn't waiting any more. Nothing was done now.", 410);
      return pageOf("Expired", "This waited 7 days, the most. Ask your agent again if you still want it.", 410);
    }
    const row = await env.DB.prepare(`SELECT user_id, used_at FROM stripe_approval_link WHERE token_hash = ?`).bind(source.hash).first<{ user_id: string; used_at: number | null }>();
    if (!row || row.user_id !== userId) return pageOf("Unknown link", "This confirm link doesn't exist, or it is for another account.", 404);
    if (row.used_at) return pageOf("Link used", "This confirm link was used already: each works once.", 410);
    return pageOf("Link expired", `This confirm link ran out: they work ${linkLasts(MINUTES)}, a post's ${linkLasts(POST_LINK_TTL_MS / 60_000)}. Ask your agent for a new one, or approve it on ${url.origin}/approvals.`, 410);
  };

  const link =
    "confirmation" in source
      ? await env.DB.prepare(`SELECT kind, grant_id, company_id, card_id FROM confirmation WHERE id = ? AND (kind = 'post' OR (kind = 'card' AND user_id = ?)) AND status = 'pending' AND expires_at > ?`)
          .bind(source.confirmation, userId, now)
          .first<{ kind?: string; grant_id: string; company_id: string; card_id: string }>()
      : await env.DB.prepare(`SELECT grant_id, company_id, card_id FROM stripe_approval_link WHERE token_hash = ? AND user_id = ? AND used_at IS NULL AND expires_at > ?`)
          .bind(source.hash, userId, now)
          .first<{ kind?: string; grant_id: string; company_id: string; card_id: string }>();
  if (!link) return why();
  // A post on /approvals is theirs to decide by their role (below), whichever connection wrote it
  const listedPost = link.kind === "post";
  const grant = listedPost ? null : await usableGrant(env, link.grant_id);
  if (!listedPost && (!grant || grant.user_id !== userId)) return pageOf("Connection revoked", "The agent that made this link was disconnected, so the link no longer works.", 410);
  // The founder still owns the company, now (a post: or is an admin in it)
  const company = await companyWithRole<{ id: string; slug: string; name: string }>(env.DB, link.company_id, userId, "admin", "c.id, c.slug, c.name").catch(() => null);
  if (!company) return pageOf("Not yours", "This company was deleted, or it isn't yours.", 404);
  const ref = { id: company.id, slug: company.slug || "", name: company.name };
  const stub = companyDo(env, company.id) as unknown as ApprovalLinkStub;
  // (not read: that says nothing about the card, so nothing closes)
  const open = await stub.mcpAppData(ref, "cards").then((x) => x.cards, (e) => (console.error("approval card not read", String(e).slice(0, 120)), null));
  if (!open) return pageOf("Not now", "This can't be read right now. Nothing was done: try again in a minute.", 503);
  const card = open.find((c) => c.id === link.card_id && c.status === "pending");
  const action = String((card?.payload as any)?._action || "");
  // A post card (social/post-approval.ts): no action of its own
  const post = !!card && card.kind === "post" && !action;
  if (!card || (!post && (listedPost || !LINK_ONLY_ACTIONS.includes(action)))) {
    await closeCardConfirmation(env.DB, company.id, link.card_id, "done");
    return pageOf("Already handled", "This request isn't waiting any more: it was approved, rejected or sent already. Nothing was done now.", 410);
  }
  if (!post && company.role !== "owner") return pageOf("Not yours", "This company was deleted, or it isn't yours.", 404);
  const postRule = action === POST_RULE_ACTION;
  const rule = action === STRIPE_APP_RULE_ACTION;
  // A standing permission (to post, to move live money): never by a yes in the chat, which the AI could use at once
  if (OWN_CHECK_ACTIONS.includes(action) && who.via === "chat") return pageOf("On the page", "Only the owner turns a rule on, with their passkey: open the link, or your approvals page.", 409);
  // An ad campaign (ads-tools.ts): its card's lines, exactly what is approved
  const ads = action === ADS_CAMPAIGN_ACTION;
  const ipCountry = String((request as any).cf?.country || request.headers.get("cf-ipcountry") || "");
  // In the chat the request is the AI's: where the founder is comes from
  // their account, and without it (or with a region we can't tell) ads stay on the page
  if (ads && who.via === "chat" && ["", "UA"].includes(ipCountry.toUpperCase())) return pageOf("On the page", "We can't tell which country you're in from here: open the link to approve ads.", 409);

  // The founder's own account (stripe-owner.ts): making it. A payment link
  // card of before 17 Dec 2026: gone, live requests go as any other now
  const ownAccount = action === STRIPE_OWNER_ACCOUNT_ACTION;
  if (action === STRIPE_SHARED_LINK_ACTION) {
    // ... closed, so it leaves the approvals list
    await stub.mcpLinkCardDecision(ref, card.id, "reject", who.email || undefined, who.via).catch((e) => console.log("old payment link card not closed", String(e).slice(0, 120)));
    await closeCardConfirmation(env.DB, company.id, card.id, "done");
    return pageOf("Ask again", "This kind of request is gone: ask your agent to send it again. Nothing was done.", 410);
  }
  const payload = (card.payload || {}) as Record<string, any>;

  // Approving needs the founder's passkey check (stepup.ts), except their own
  // yes in the chat, a single post (the rule that covers posts needs it), and
  // putting something on sale (stripe-sell.ts)
  const own = OWN_CHECK_ACTIONS.includes(action);
  const only = own ? ("confirmation" in source ? source.confirmation : await cardConfirmationId(env.DB, userId, company.id, card.id)) : null;
  if (own && !only) return pageOf("Not now", "This can't be checked now. Ask your agent for a new link.", 409);
  const sells = action === STRIPE_LIVE_REQUEST_ACTION && sellsOnly(payload._req);
  const stepped = post || sells || who.via === "chat" || (await hasStepup(request, env, userId, only ? { purpose: only } : {}));
  // Without one the page says what to do first (verify, add one, wait for it, where it is);
  // with a passkey ready here, Confirm asks for it in place, then sends the form (checked below as ever)
  const shown = async (r: Response) => {
    if (stepped) return r;
    const [html, gate] = [await r.text(), await stepupGate(env, userId, url, url.pathname, only)];
    const page = new Response(html.replace("<main>", () => "<main>" + gate.banner), { status: r.status, headers: CONSENT_HEADERS });
    return gate.script ? withPageScript(page, gate.script) : page;
  };
  // A post that can't go out now: why, and Reject (else it could never leave the list)
  const cantApprove = (title: string, why: string) => new Response(postRejectPageHTML(title, why, url.pathname), { status: 409, headers: CONSENT_HEADERS });
  // A post on somebody's own TikTok, and this isn't that person (the company's object checks it too)
  const notTheirs = async () => {
    const t = post ? await othersTiktok(env.DB, company.id, (await postTargets(env, company.id, card)).postsTo, card.proposed_by, userId) : null;
    return t && cantApprove("Not yours to approve", `${t.line} Nothing was posted.`);
  };
  const getPage = async (): Promise<Response> => {
    const no = await notTheirs();
    if (no) return no;
    if (post) {
      // The post and its hash from one read of the card: never an older text with a newer hash
      const now = await stub.mcpPostSeen(ref, card.id);
      if (!now) return pageOf("Already handled", "This post isn't waiting any more. Nothing was done now.", 410);
      if ("error" in now.shown) return cantApprove("Not ready", `This post can't go out as it is: ${now.shown.error}`);
      return new Response(postApprovalPageHTML(await postApprovalView(env, company, now.card, url.origin, now.shown), url.pathname), { headers: CONSENT_HEADERS });
    }
    if (postRule) {
      const p = (card.payload || {}) as Record<string, any>;
      return new Response(postRuleApprovalPageHTML({ companyName: company.name, allows: ruleText({ networks: Array.isArray(p._networks) ? p._networks.map(String) : [], maxPerDay: Number(p._maxPerDay) || null }) }, url.pathname), { headers: CONSENT_HEADERS });
    }
    if (ownAccount) return new Response(ownerAccountPageHTML({ companyName: company.name, seller: String(payload._seller || ""), phone: String(payload._phone || "") }, url.pathname), { headers: CONSENT_HEADERS });
    if (ads) {
      const v = await adsApprovalView(env.DB, company, card);
      if (!v) return pageOf("Already handled", "This campaign isn't waiting any more. Nothing was done now.", 410);
      return new Response(adsApprovalPageHTML(consentPage, v, url.pathname), { headers: CONSENT_HEADERS });
    }
    const html = rule
        ? appRuleApprovalPageHTML(appRuleView(company.name, card), url.pathname)
        : liveApprovalPageHTML(approvalView(company.name, card), url.pathname);
    return new Response(html, { headers: CONSENT_HEADERS });
  };
  if (request.method === "GET") return shown(await getPage());

  const body = await request.text().catch(() => "");
  const form = new URLSearchParams(body.length <= 2000 ? body : "");
  const decision = form.get("decision");
  if (decision !== "approve" && decision !== "reject") return pageOf("Nothing done", "Click Confirm or Reject on the page.", 400);
  // Confirm without a passkey check: to the check first (nothing used up)
  if (decision === "approve" && !stepped) return new Response(null, { status: 303, headers: { Location: verifyHref(url.pathname, only), "Cache-Control": "no-store" } });
  const no = decision === "approve" ? await notTheirs() : null;
  if (no) return no;
  // A post as the founder read it (the link stays unused when it changed since)
  const current = post && decision === "approve" ? await stub.mcpPostSeen(ref, card.id) : null;
  if (current && "error" in current.shown) return pageOf("Nothing done", `This post can't go out as it is: ${current.shown.error} The link still works.`, 409);
  if (post && decision === "approve" && (!current || "error" in current.shown || form.get("seen") !== current.shown.seen)) {
    return pageOf("It changed", "The post changed since you opened this page. Open the link again to read it as it is now (the link still works).", 409);
  }
  // ... and to the accounts it named, or marked only when the page said so
  const targets = current ? await postTargets(env, company.id, current.card) : null;
  if (targets && form.get("to") !== targets.to) {
    return pageOf("It changed", "Since you opened this page, where this post goes changed (an account was connected or disconnected), or it was tried already. Nothing was posted now: open it again and look.", 409);
  }
  // Its planned time passed while the page was open: said without using up the link
  const late = targets && current ? timePassed(current.card.payload, targets.postsTo) : null;
  if (late) return cantApprove("Its time has passed", `${late} Nothing was posted.`);
  // An ad campaign: the boxes ticked, stored with the approval before it is decided (the link stays unused when they aren't)
  const adsApproval = ads && decision === "approve" ? { companyId: company.id, campaignId: String((card.payload as any)?._campaign || ""), hash: String((card.payload as any)?._hash || ""), cardId: card.id, userId, form, ip: request.headers.get("cf-connecting-ip"), ipCountry, ipRegion: String((request as any).cf?.regionCode || ""), userAgent: request.headers.get("user-agent") } : null;
  if (adsApproval) {
    // The boxes first (the link stays unused when they aren't ticked)
    const ok = await checkApproval(env.DB, adsApproval);
    if (!ok.ok) return pageOf("Nothing done", ok.error, 400);
    // The landing page as it is now: what the ad was approved with (a material change while it runs pauses it: ads-landing.ts)
    const camp = await env.DB.prepare(`SELECT json_extract(spec, '$.landingUrl') AS url FROM ad_campaign WHERE id = ? AND company_id = ?`).bind(adsApproval.campaignId, company.id).first<{ url: string | null }>();
    const snap = camp?.url
      ? await snapshotLanding({ ...(env as any), ...(ctx ? { adsPageFetch: selfFetch(env, ctx) } : {}) }, { campaignId: adsApproval.campaignId, companyId: company.id, hash: adsApproval.hash, url: camp.url })
      : { ok: false as const, why: "the campaign has no landing page" };
    if (!snap.ok) return pageOf("Nothing done", `The ad's landing page couldn't be read: ${snap.why}. Fix the page, then open this link again (it is still unused).`, 400);
  }
  if (only && decision === "approve" && !(await useStepup(request, env, userId, only))) return new Response(null, { status: 303, headers: { Location: verifyHref(url.pathname, only), "Cache-Control": "no-store" } });
  // Used at once (one use), only by the founder it was made for: a second
  // click finds it used
  const used =
    "confirmation" in source
      ? await env.DB.prepare(`UPDATE confirmation SET status = ?1, decided_at = ?2 WHERE id = ?3 AND (kind = 'post' OR user_id = ?4) AND status = 'pending' AND expires_at > ?2 RETURNING card_id`)
          .bind(decision === "approve" ? "approved" : "declined", now, source.confirmation, userId)
          .first<{ card_id: string }>()
      : await env.DB.prepare(`UPDATE stripe_approval_link SET used_at = ?1 WHERE token_hash = ?2 AND user_id = ?3 AND used_at IS NULL AND expires_at > ?1 RETURNING card_id`)
          .bind(now, source.hash, userId)
          .first<{ card_id: string }>();
  if (!used) return why();
  // ... stored with the approval once the link is used, then decided
  if (adsApproval) {
    const rec = await recordApproval(env.DB, adsApproval);
    if (!rec.ok) return pageOf("Nothing done", rec.error, 400);
  }
  // A post none of whose channels has an account: marked as posted (as the agent's decideCard would)
  const markOnly = targets?.markOnly;
  // Not decided: the inbox entry waits again (a post decided by another click just now: no).
  // Its decided_at stays: when it was tried (approvals.ts answerJson)
  const reopen = async (unknown: unknown) => {
    if ("confirmation" in source && (!listedPost || (await stub.mcpPostSeen(ref, link.card_id).catch(() => unknown)))) await env.DB.prepare(`UPDATE confirmation SET status = 'pending' WHERE id = ?`).bind(source.confirmation).run();
  };
  let out: Awaited<ReturnType<typeof stub.mcpLinkCardDecision>>;
  try {
    out = await stub.mcpLinkCardDecision(ref, link.card_id, decision, who.email || undefined, who.via, post ? String(form.get("seen") || "") : undefined, markOnly, userId);
  } catch (e) {
    // The company's object stopped halfway: a post still waiting is listed again (its page reads the card itself)
    if (listedPost) await reopen(true);
    throw e;
  }
  // Its inbox entry closes (decided by the link, or by the inbox itself)
  const decided = out.status === 200 && !!out.body.card && out.body.card.status !== "pending";
  if (decided) {
    // (always a result: a decided row without one is still running, confirmations.ts CLAIM_MS)
    const [as, result] = decision === "approve" ? (["approved", String(out.body.card!.result || "Done.")] as const) : (["declined", "declined"] as const);
    await closeCardConfirmation(env.DB, company.id, link.card_id, as, result.slice(0, 300));
    // From the inbox its row is claimed already: only what came of it is new (approvals.ts answerJson waits for that)
    if (inbox) await settleConfirmation(env.DB, source.confirmation, result).catch(() => {});
  }
  // Not decided (Stripe refused, say): it waits in the inbox again, to try once more
  else await reopen(null);
  // The company's activity (audit.ts): the owner's click, done or not
  await recordAudit(env.DB, {
    companyId: company.id,
    kind: "user",
    actorId: userId,
    label: who.email || null,
    via: who.via,
    action: `card.${decision}`,
    detail: JSON.stringify({ card: link.card_id, title: String(card.title).slice(0, 120), kind: post ? "post" : action }),
    ok: out.status === 200 && !!out.body.card
  });
  if (out.status !== 200 || !out.body.card) return pageOf("Not done", String(out.body.error || "That didn't work. Ask your agent for a new link."), 400);
  if (ads) {
    if (decision === "reject") return pageOf("Rejected", "Nothing was reserved or made. Your agent sees it as rejected and can change the campaign.");
    const result = String(out.body.card.result || "Done.");
    return pageOf("Approved", /once we could email you/.test(result) ? result : `${result} We've emailed you a copy of this approval.`);
  }
  if (post) {
    if (decision === "reject") return pageOf("Rejected", "Nothing was posted. Your agent sees it as rejected.");
    return pageOf(out.body.card.status === "scheduled" ? "Scheduled" : markOnly ? "Marked as posted" : "Posted", `${out.body.card.result || "Done."} Your agent sees it on the card.`);
  }
  if (postRule) {
    if (decision === "reject") return pageOf("Refused", "Each post keeps waiting for your own approval.");
    return pageOf("Allowed", String(out.body.card.result || "Done."));
  }
  if (ownAccount) return decision === "reject" ? pageOf("Rejected", "Nothing was changed. Your agent sees it as rejected.") : pageOf("Done", String(out.body.card.result || "Done."));
  if (rule) {
    if (decision === "reject") return pageOf("Refused", "The app can't send this kind of live request, and it isn't asked about again for 7 days.");
    return pageOf("Allowed", `${out.body.card.result || "Done."} Your agent can revoke it with decideApproval stopAllowing.`);
  }
  if (decision === "reject") return pageOf("Rejected", "Nothing was sent to Stripe. Your agent sees it as rejected.");
  return pageOf("Sent to Stripe", `${out.body.card.result || "Done."} Your agent sees the result on the card.`);
}
