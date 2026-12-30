// The founder's passkey step-up for approving what an AI can't approve
// itself (confirmations.ts; decision of 15 December 2026, after a security
// review and prompt-injection research): a live Stripe write (not one
// that only puts something on sale: stripe-sell.ts), an app's live
// rule, ads, a handover or an admin invite, a delete that can't be undone,
// and turning "Confirm in the chat" on (account-routes.ts).
//
// An AI that drives the founder's browser can open the confirm page and
// click Confirm, but it can't pass the operating system's own prompt
// (Touch ID, Windows Hello, a security key, the phone's screen lock):
// WebAuthn with user verification required, on the registration and every
// check. Passkeys only, no emailed link to approve with.
//
// A registration proves nothing about who made it: there is no attestation,
// so a script in the page can make up a key of its own. So:
// - adding one never counts as a check (no cookie);
// - every passkey approves only PASSKEY_WAIT_MS after it was added
//   (ready_at). Its email, accepted by the mailer before the passkey is
//   stored, has a link that removes it (no session needed,
//   PASSKEY_REMOVE_MS), and the dashboard says so while it waits: until then
//   the session is enough to remove it;
// - the user's FIRST one, on whatever host, needs only the session. After a
//   removal by the emailed link it waits PASSKEY_HOLD_MS
//   (account_passkey_hold): else an AI that reads the founder's mail could
//   take their real passkey away and put its own in its place in a day. The
//   next check with a ready passkey ends that;
// - any other one needs a check with a ready one first, counted per user
//   over every host.
//
// One passkey for both sites (WebAuthn Related Origin Requests, 17 December
// 2026): every new passkey is made for firmkit.ai (PASSKEY_RP_ID), on
// firmkit.ai and on openpolsia.com. Each site's /.well-known/webauthn
// (webauthnWellKnown) lists both origins, so a passkey made for either rp_id
// works on both: firmkit.ai's on openpolsia.com, and (24 December 2026) one
// from before, made for the host it was made on (rp_id openpolsia.com), on
// firmkit.ai too (rpIdsOf: every site's rp_id for a check; newRpIdsOf: a new
// one is firmkit.ai's, or the host's own where the browser can't). Each
// ceremony is checked against the origin of the page it came in on (one of
// PASSKEY_HOSTS, never the other one) and the passkey's own rp_id.
// A browser without related origins (Firefox, Chrome before 128, Safari
// before 18) says so (getClientCapabilities) or throws a SecurityError: the
// page asks again for the host's own rp_id (local), so on openpolsia.com it
// makes and uses a passkey of openpolsia.com only, as before. A passkey of
// another site's rp_id it can only use on that site: the page says so when
// the browser says it can't ("Your passkey is on openpolsia.com: approve
// there", PasskeyState away), or under the failed try. A browser
// asks for one rp_id at a time: with passkeys of both kinds, the page offers
// this site's own next to both sites' one ("Use your passkey for
// openpolsia.com only"), so an older one never stops working; and under a
// failed try on openpolsia.com it links to the same page on firmkit.ai (a
// password manager may refuse another site's rp_id without a SecurityError).
//
// Confirm asks right there (24 December 2026; it took Confirm, the verify
// page, the prompt, back and Confirm again): an approval page without a
// check (stepupGate: a passkey ready here) has a script (passkey-client.ts,
// by nonce; connect-src self) that runs the check for the page's purpose on
// Confirm, then sends the same form. The server trusts none of it: the POST
// is checked as before and without a check still goes to the verify page,
// which is also where the page sends the founder when the check fails.
// STEPUP_MS stays 10 minutes: with one tap per Confirm the window rarely
// matters, and it is the time an AI driving the browser can approve alone.
// After a check with a passkey from before, on either site, the approval pages
// offer one for both sites (bothSitesOffer: ?both=1 below, a check for the
// passkeys and then the new one, every rule of adding one kept); the old one
// works until the new one is ready.
//
// - /approvals/verify?next=<path>: the check, or the first passkey (its one
//   script carries a nonce; connect-src self; never framed). ?add=1: one
//   more, after a check. ?both=1: one for both sites, after a check with
//   one from before. A device without a passkey of its own: the
//   browser's own dialog offers a phone (cross-device, a QR code); a browser
//   without WebAuthn: the page says to use a device with a passkey.
// - /approvals/passkey/{register,auth}/{options,verify}: the ceremonies, the
//   signed-in founder only, same-origin POSTs (worker.ts isCrossSiteWrite).
// - /approvals/passkeys: the founder's passkeys; removing one needs a check.
//   /approvals/passkeys/remove/<token>: the email's link, a page with a
//   button (mail scanners open links).
// - A check sets op_stepup (HMAC with the user, the passkey, its end and
//   what it was for; HttpOnly, Secure, SameSite=Strict), STEPUP_MS: a batch
//   of approvals needs one prompt. hasStepup reads the passkey each time: a
//   removed one's checks end at once. What would outlast those minutes needs
//   a check made for it alone (purpose), not a batch's: a handover or an
//   admin (its confirmation, approvals.ts), an app's live Stripe rule and the
//   posting rule (their card's, stripe-approval-link.ts), adding or removing a
//   passkey, and turning "Confirm in the chat" on. Such a check counts for nothing else and once:
//   its id is a row (account_passkey_challenge, kind check), taken in one
//   statement by what uses it (useStepup), so a copied cookie is worth nothing.
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse } from "@simplewebauthn/server";
import { b64url, fromB64url, sha256Hex } from "./encode";
import { escapeHtml, noStoreJson as json, type Env } from "./types";
import { signInRedirect } from "./sign-in";
import { ALL_BRANDS, BRANDS, brandOf, brandOfHost, formerSiteBrandOf } from "./brand";
import { CONFIRM_ID, confirmationOf, pendingCount } from "./confirmations";
import { ACCOUNT_NAV_CSS, accountNav } from "./pages/account-nav";
import { setConfirmInChat } from "./confirm-switch";
import { sendPlatformEmail } from "../capabilities/email/mail";
import { BOTH_SITES_JS, checkInPlaceJs, verifyPageJs } from "./passkey-client";
import { CONSENT_HEADERS, consentPage, deleteMessagePageHTML } from "../mcp/pages/mcp-consent";
import type { Auth } from "./auth";
import { PICTURE_IMG_SRC } from "./picture";
import { hmac } from "./hmac";

/** How long one passkey check lets the founder approve */
export const STEPUP_MS = 10 * 60_000;
/** How long a new passkey waits before it can approve */
export const PASSKEY_WAIT_MS = 24 * 3600_000;
/** ... the next first one after a removal by the emailed link */
export const PASSKEY_HOLD_MS = 7 * 86400_000;
/** How long the email's link removes a passkey */
export const PASSKEY_REMOVE_MS = 7 * 86400_000;
export const STEPUP_COOKIE = "op_stepup";
export const VERIFY_PATH = "/approvals/verify";
export const PASSKEY_API_PATH = "/approvals/passkey/";
export const PASSKEYS_PATH = "/approvals/passkeys";
const REMOVE_PATH = PASSKEYS_PATH + "/remove/";
const REMOVE_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const CHALLENGE_MS = 5 * 60_000;
const enc = new TextEncoder();
const utc = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
const removeHash = (token: string) => sha256Hex("passkey-remove:" + token);

/** The RP ID of every new passkey on our sites: one passkey for both */
export const PASSKEY_RP_ID = BRANDS.firmkit.siteDomain;
/** The hosts whose pages make and use passkeys of PASSKEY_RP_ID, and of
 *  each other's rp_id: each brand's site. Not www (it redirects to the site)
 *  and not a former site (firmkit.cc: its pages open on firmkit.ai, it keeps
 *  no passkeys). */
export const PASSKEY_HOSTS: readonly string[] = ALL_BRANDS.map((b) => b.siteDomain);
export const PASSKEY_ORIGINS: readonly string[] = PASSKEY_HOSTS.map((h) => `https://${h}`);
export const WEBAUTHN_WELL_KNOWN_PATH = "/.well-known/webauthn";

/** /.well-known/webauthn on each of PASSKEY_HOSTS: the origins that may use
 *  passkeys of its rp_id (Related Origin Requests; the browser fetches it
 *  itself, from the rp_id's host) */
export const webauthnWellKnown = (): Response =>
  new Response(JSON.stringify({ origins: PASSKEY_ORIGINS }), { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=3600", "Access-Control-Allow-Origin": "*" } });

const hostOf = (hostname: string) => String(hostname || "").toLowerCase().replace(/\.$/, "");

/** The RP IDs a check on this host can use, the one for new passkeys first,
 *  then the host's own: on our sites every site's (the passkeys from before
 *  were made for the host they were made on; a browser uses another site's
 *  by related origins); anywhere else (wrangler dev) the host's own only. */
export function rpIdsOf(hostname: string): string[] {
  const h = hostOf(hostname);
  return PASSKEY_HOSTS.includes(h) ? [...new Set([PASSKEY_RP_ID, h, ...PASSKEY_HOSTS])] : [h];
}
/** The RP IDs a new passkey made on this host can have: PASSKEY_RP_ID, or
 *  the host's own (a browser without related origins); anywhere else the
 *  host's own only. Never another site's. */
export function newRpIdsOf(hostname: string): string[] {
  const h = hostOf(hostname);
  return PASSKEY_HOSTS.includes(h) ? [...new Set([PASSKEY_RP_ID, h])] : [h];
}
/** Where a passkey works, for the founder: both sites, or its one host */
export const passkeyWhere = (rpId: string) => (rpId === PASSKEY_RP_ID ? PASSKEY_HOSTS.join(" and ") : rpId);

async function mac(secret: string, data: string) {
  return b64url(await hmac(secret, data));
}

/** The cookie's value for a check now with this passkey (the tests make one
 *  the same way). only: the one thing it was made for, and its row's id. */
export async function stepupValue(secret: string, userId: string, passkeyId: string, now = Date.now(), only: { purpose: string; id: string } | null = null): Promise<string> {
  const body = `${userId}.${passkeyId}.${now + STEPUP_MS}.${only ? `${only.purpose}.${only.id}` : "-.-"}`;
  return `${body}.${await mac(secret, `approve-stepup|${body}`)}`;
}

/** The check this browser carries: this user's, in the last STEPUP_MS, with a
 *  passkey that is still theirs and ready, made for purpose (none: for
 *  approving in general). Its row's id ("-": a general one), or null. */
async function checkOf(request: Request, env: Pick<Env, "BETTER_AUTH_SECRET" | "DB">, userId: string, o: { purpose?: string; now?: number } = {}): Promise<string | null> {
  const now = o.now ?? Date.now();
  const c = await cookieOf(request, env, userId, now);
  if (!c || c.purpose !== (o.purpose ?? "-")) return null;
  return (await env.DB.prepare(`SELECT 1 AS x FROM account_passkey WHERE id = ? AND user_id = ? AND ready_at <= ?`).bind(c.kid, userId, now).first().catch(() => null)) ? c.id : null;
}

/** The browser's op_stepup as we signed it, this user's and not run out
 *  (whether it still counts is checkOf's) */
async function cookieOf(request: Request, env: Pick<Env, "BETTER_AUTH_SECRET">, userId: string, now: number): Promise<{ kid: string; purpose: string; id: string } | null> {
  const m = (request.headers.get("cookie") || "").match(new RegExp(`(?:^|;\\s*)${STEPUP_COOKIE}=([^;]+)`));
  if (!m || !env.BETTER_AUTH_SECRET) return null;
  const [uid, kid, exp, purpose, id, sig, more] = m[1].split(".");
  if (!uid || uid !== userId || !kid || !purpose || !id || !sig || more !== undefined || !(Number(exp) > now) || Number(exp) > now + STEPUP_MS + 60_000) return null;
  if (sig !== (await mac(env.BETTER_AUTH_SECRET, `approve-stepup|${uid}.${kid}.${exp}.${purpose}.${id}`))) return null;
  return { kid, purpose, id };
}

/** Whether there is such a check (one for a purpose: not used yet). Unreadable: no. */
export async function hasStepup(request: Request, env: Pick<Env, "BETTER_AUTH_SECRET" | "DB">, userId: string, o: { purpose?: string; now?: number } = {}): Promise<boolean> {
  const id = await checkOf(request, env, userId, o);
  if (!id || !o.purpose) return !!id;
  return !!(await env.DB.prepare(`SELECT 1 AS x FROM account_passkey_challenge WHERE id = ? AND user_id = ? AND kind = 'check' AND purpose = ?`).bind(id, userId, o.purpose).first().catch(() => null));
}

/** Use a check made for this purpose up, for what is done right after: true
 *  for one caller only, whoever else carries the same cookie. */
export async function useStepup(request: Request, env: Pick<Env, "BETTER_AUTH_SECRET" | "DB">, userId: string, purpose: string): Promise<boolean> {
  const id = await checkOf(request, env, userId, { purpose });
  if (!id) return false;
  return !!(await env.DB.prepare(`DELETE FROM account_passkey_challenge WHERE id = ? AND user_id = ? AND kind = 'check' AND purpose = ? AND expires_at > ? RETURNING id`).bind(id, userId, purpose, Date.now()).first());
}

/** Checks for one thing only: the founder's passkeys, the chat switch */
export const FOR_PASSKEYS = "passkeys";
export const FOR_CHAT = "chat";
/** Get paid: one Stripe account for all the companies a founder runs alone (get-paid.ts) */
export const FOR_OWNER_ACCOUNT = "owner-account";
/** AI on a company's phone (phone-ai-page.ts): a check for that company alone */
export const forPhoneAi = (companyId: string) => `phone-ai-${companyId}`;
const FOR_PHONE_AI = /^phone-ai-[A-Za-z0-9_-]{1,80}$/;
/** The block on services outside the EU, off again (outside-eu-switch.ts): a check for that company alone */
export const forOutsideEu = (companyId: string) => `outside-eu-${companyId}`;
const FOR_OUTSIDE_EU = /^outside-eu-[A-Za-z0-9_-]{1,80}$/;
const PURPOSE_TITLE: Record<string, string> = { [FOR_PASSKEYS]: "Add or remove a passkey", [FOR_CHAT]: 'Turn on "Confirm in the chat"', [FOR_OWNER_ACCOUNT]: "Use one Stripe account for all companies you run alone" };
const purposeTitle = (only: string): string => PURPOSE_TITLE[only] ?? (FOR_OUTSIDE_EU.test(only) ? "Stop blocking AI and phone services outside the EU" : "Turn on AI on the phone");
/** The cookie of a used check, out of the browser */
export const STEPUP_CLEAR = `${STEPUP_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;

/** Where the check goes back to: the inbox, a confirm link, the account page */
export function stepupNext(raw: string | null | undefined): string {
  const s = String(raw || "");
  return /^\/(account|approvals(\/[A-Za-z0-9_-]{1,80})?|mcp\/approve\/opap_[A-Za-z0-9_-]{43}|get-paid(\?company=[A-Za-z0-9_-]{1,80})?|phone\/ai\?company=[A-Za-z0-9_-]{1,80}|outside-eu\/[A-Za-z0-9_-]{1,80})$/.test(s) ? s : "/approvals";
}

/** The page's address for a check that goes back to next. only: a check for
 *  this confirmation alone. */
export const verifyHref = (next: string, only?: string | null) => `${VERIFY_PATH}?next=${encodeURIComponent(stepupNext(next))}${only ? `&for=${encodeURIComponent(only)}` : ""}`;

type Key = { id: string; rp_id: string; public_key: string; counter: number; transports: string | null; created_at: string; ready_at: number };

/** The user's passkeys, on every host */
async function keysOf(db: D1Database, userId: string): Promise<Key[]> {
  const { results } = await db.prepare(`SELECT id, rp_id, public_key, counter, transports, created_at, ready_at FROM account_passkey WHERE user_id = ? ORDER BY created_at`).bind(userId).all<Key>();
  return results ?? [];
}

/** The dashboard's line: no passkey yet (none, with how long one waits), or
 *  the ones that still wait, each to remove with the session (unreadable: no line) */
export type PasskeyLine = { none: string } | { waiting: { id: string; added: string }[] } | null;
export async function passkeyLine(db: D1Database, userId: string, owner: boolean, now = Date.now()): Promise<PasskeyLine> {
  try {
    const keys = await keysOf(db, userId);
    if (!keys.length) return owner ? { none: waitWords(await heldFirst(db, userId)) } : null;
    const waiting = keys.filter((k) => k.ready_at > now).map((k) => ({ id: k.id, added: utc(Date.parse(k.created_at)) }));
    return waiting.length ? { waiting } : null;
  } catch {
    return null;
  }
}

/** Was a passkey removed by the emailed link, with no check since: the next first one waits longer */
const heldFirst = async (db: D1Database, userId: string): Promise<boolean> => !!(await db.prepare(`SELECT 1 AS x FROM account_passkey_hold WHERE user_id = ?`).bind(userId).first());
const waitWords = (held: boolean) => (held ? "7 days" : "24 hours");

/** Before the owner turns on what only their passkey turns off: null with one
 *  that works, else when one will ("24 hours" or "7 days" after they add it: none yet) */
export type PasskeyFirst = { none: string } | { from: string } | null;
export async function passkeyFirst(db: D1Database, userId: string, now = Date.now()): Promise<PasskeyFirst> {
  const keys = await keysOf(db, userId);
  if (!keys.length) return { none: waitWords(await heldFirst(db, userId)) };
  return keys.some((k) => k.ready_at <= now) ? null : { from: utc(Math.min(...keys.map((k) => k.ready_at))) };
}

/** What the founder can do here now: check (ready; away: none of this host's
 *  own rp_id, so only by related origins, else on that site), only on another
 *  host (elsewhere), wait for their first one (waiting), or add one (none) */
export type PasskeyState = { is: "ready"; away: string | null } | { is: "elsewhere"; host: string } | { is: "waiting"; at: number } | { is: "none" };
const whyWait = (held: boolean) => `A new one works ${waitWords(held)} after you add it, so nobody else in your browser can add one and approve at once.`;
/** Of these passkeys' rp_ids: both sites' one first, else the first */
const firstRpOf = (keys: Key[]) => (keys.some((k) => k.rp_id === PASSKEY_RP_ID) ? PASSKEY_RP_ID : keys[0].rp_id);
function stateOf(keys: Key[], hostname: string, now: number): PasskeyState {
  const here = rpIdsOf(hostname);
  const ready = keys.filter((k) => k.ready_at <= now);
  const usable = ready.filter((k) => here.includes(k.rp_id));
  if (usable.length) return { is: "ready", away: usable.some((k) => k.rp_id === hostOf(hostname)) ? null : firstRpOf(usable) };
  if (ready.length) return { is: "elsewhere", host: ready[0].rp_id };
  return keys.length ? { is: "waiting", at: Math.min(...keys.map((k) => k.ready_at)) } : { is: "none" };
}
/** Where a browser without related origins sends the founder: the site of their passkey's rp_id */
const awayLine = (host: string, path: string) => `Your passkey is on ${escapeHtml(host)}: <a href="https://${escapeHtml(host)}${escapeHtml(path)}">approve there</a>.`;

/** The line on the approval pages while there is no check: what to do first */
export async function stepupBanner(env: Pick<Env, "DB">, userId: string, url: URL, next: string, only?: string | null, now = Date.now()): Promise<string> {
  return (await stepupGate(env, userId, url, next, only, now)).banner;
}

/** An approval page without a check: its line, and with a passkey ready
 *  here the script that makes Confirm ask for it in place (passkey-client.ts;
 *  the line goes then). marked: only Confirm buttons of forms marked
 *  data-passkey (the inbox) */
export async function stepupGate(env: Pick<Env, "DB">, userId: string, url: URL, next: string, only?: string | null, now = Date.now(), marked = false): Promise<{ banner: string; script: string | null }> {
  const s = stateOf(await keysOf(env.DB, userId), url.hostname, now);
  const text =
    s.is === "ready"
      ? `${only ? "This needs your passkey for it alone" : "Approving needs your passkey"}. <a href="${escapeHtml(verifyHref(next, only))}">Verify it's you</a> first.`
      : s.is === "elsewhere"
        ? awayLine(s.host, stepupNext(next))
        : s.is === "waiting"
          ? `Ready on ${utc(s.at)}: your passkey can approve from then.${FOR_PHONE_AI.test(only || "") ? "" : " Declining works now."}`
          : `Approving needs a passkey. <a href="${escapeHtml(verifyHref(next))}">Add one</a>. ${whyWait(await heldFirst(env.DB, userId))}`;
  if (s.is !== "ready") return { banner: `<div class="box">${text}</div>`, script: null };
  // Only another site's passkey: where the browser says it can't use that here, the script shows where it can
  const away = s.away ? `<div class="box stepup-away" hidden>${awayLine(s.away, stepupNext(next))}</div>` : "";
  return { banner: `<div class="box stepup">${text}</div>${away}`, script: checkInPlaceJs({ purpose: only || null, verify: verifyHref(next, only), marked, away: !!s.away, ...(marked ? { ms: STEPUP_MS - 60_000 } : {}) }) };
}

/** A passkey from before (one site's own rp_id) to make for both sites, on
 *  either site: its rp_id (this host's first), with none for both yet; else null */
const oldRpOf = (keys: Key[], host: string, now = Date.now()): string | null => {
  if (!PASSKEY_HOSTS.includes(host) || keys.some((k) => k.rp_id === PASSKEY_RP_ID)) return null;
  const old = keys.filter((k) => k.rp_id !== PASSKEY_RP_ID && PASSKEY_HOSTS.includes(k.rp_id) && k.ready_at <= now).map((k) => k.rp_id);
  return old.includes(host) ? host : (old[0] ?? null);
};

/** After a check with a passkey from before, on either site: one button that
 *  makes one for both sites (the verify page's both, a check for the passkeys
 *  first: every rule of adding one holds). Else "". */
export async function bothSitesOffer(request: Request, env: Pick<Env, "BETTER_AUTH_SECRET" | "DB">, userId: string, url: URL, now = Date.now()): Promise<string> {
  const host = hostOf(url.hostname);
  if (!PASSKEY_HOSTS.includes(host)) return "";
  const c = await cookieOf(request, env, userId, now);
  if (!c) return "";
  const keys = await keysOf(env.DB, userId).catch(() => [] as Key[]);
  const rp = keys.find((k) => k.id === c.kid)?.rp_id;
  if (!rp || rp === PASSKEY_RP_ID || !PASSKEY_HOSTS.includes(rp) || !oldRpOf(keys, host, now)) return "";
  const e = escapeHtml;
  return `<div class="box both"><form method="get" action="${VERIFY_PATH}"><input type="hidden" name="next" value="${PASSKEYS_PATH}"><input type="hidden" name="both" value="1">Your passkey is for ${e(rp)}. <button type="submit">Use it on both sites</button></form><p class="fine">It keeps working until the new one is ready.</p></div>`;
}

/** One of our script-free pages (CONSENT_HEADERS) with a script of ours: by
 *  the page's nonce, or a new one; fetches to us only */
export async function withPageScript(r: Response, script: string, html?: string): Promise<Response> {
  const text = html ?? (await r.text());
  const headers = new Headers(r.headers);
  let csp = headers.get("content-security-policy") || "";
  const had = csp.match(/'nonce-([A-Za-z0-9_-]+)'/);
  const nonce = had?.[1] ?? b64url(crypto.getRandomValues(new Uint8Array(16)));
  if (!had) csp = csp.replace("default-src 'none';", `default-src 'none'; script-src 'nonce-${nonce}';`);
  if (!/connect-src/.test(csp)) csp = csp.replace("default-src 'none';", "default-src 'none'; connect-src 'self';");
  headers.set("Content-Security-Policy", csp);
  const tag = `<script nonce="${nonce}">${script.replace(/<\//g, "<\\/")}</script>`;
  return new Response(text.includes("</body>") ? text.replace("</body>", () => tag + "</body>") : text + tag, { status: r.status, headers });
}

/** An approval page (200, HTML) with the "both sites" offer at its end, when
 *  it fits (made: read already, next to the page) */
export async function withBothSites(request: Request, env: Pick<Env, "BETTER_AUTH_SECRET" | "DB">, userId: string, url: URL, r: Response, made?: Promise<string>): Promise<Response> {
  if (r.status !== 200 || !/^text\/html/i.test(r.headers.get("content-type") || "")) return r;
  const offer = await (made ?? bothSitesOffer(request, env, userId, url));
  if (!offer) return r;
  const html = await r.text();
  return withPageScript(r, BOTH_SITES_JS, html.includes("</main>") ? html.replace("</main>", () => offer + "</main>") : html + offer);
}

async function saveChallenge(env: Env, userId: string, challenge: string, kind: string, purpose: string | null = null) {
  const id = b64url(crypto.getRandomValues(new Uint8Array(16)));
  await env.DB.prepare(`DELETE FROM account_passkey_challenge WHERE expires_at < ?`).bind(Date.now()).run();
  await env.DB.prepare(`INSERT INTO account_passkey_challenge (id, user_id, challenge, kind, purpose, expires_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .bind(id, userId, challenge, kind, purpose, Date.now() + CHALLENGE_MS)
    .run();
  return id;
}

/** One use: read and deleted */
async function takeChallenge(env: Env, id: unknown, userId: string, kind: string) {
  return env.DB.prepare(`DELETE FROM account_passkey_challenge WHERE id = ? AND user_id = ? AND kind = ? AND expires_at > ? RETURNING challenge, purpose`)
    .bind(String(id || ""), userId, kind, Date.now())
    .first<{ challenge: string; purpose: string | null }>();
}

const transportsOf = (k: Key) => {
  try {
    return k.transports ? (JSON.parse(k.transports) as any[]) : undefined;
  } catch {
    return undefined;
  }
};

const BACK = { href: PASSKEYS_PATH, label: "Passkeys" };
const pageOf = (title: string, message: string, status = 200, back = BACK) => new Response(deleteMessagePageHTML(title, message, back), { status, headers: CONSENT_HEADERS });
const elsewhere = (host: string) => `Your passkey works on ${host}: approve there.`;

/** /approvals/verify, /approvals/passkey/* and /approvals/passkeys*, or null for other paths. */
export async function handleStepup(request: Request, env: Env, url: URL, auth: Auth): Promise<Response | null> {
  const path = url.pathname;
  // The email's link: whoever holds it, also signed out (it only takes a passkey away)
  if (path.startsWith(REMOVE_PATH)) return removeByEmail(request, env, path);
  const list = path === PASSKEYS_PATH;
  if (path !== VERIFY_PATH && !list && !path.startsWith(PASSKEY_API_PATH)) return null;
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    if (request.method === "GET" && (list || path === VERIFY_PATH)) return signInRedirect(request, path + url.search);
    return json({ error: "Sign in first." }, 401);
  }
  const user = { id: session.user.id, email: session.user.email as string, name: session.user.name ?? null, image: session.user.image ?? null };
  const host = url.hostname;
  // Each ceremony is checked against this page's own origin (the POSTs are same-origin only)
  const origin = url.origin;
  const here = rpIdsOf(host);
  // (a new one: never another site's rp_id)
  const made = newRpIdsOf(host);
  const now = Date.now();
  const keys = await keysOf(env.DB, user.id);
  const state = stateOf(keys, host, now);
  if (list) return passkeysPage(request, env, url, user, keys);

  if (path === VERIFY_PATH) {
    if (request.method !== "GET") return json({ error: "GET only" }, 405);
    const next = stepupNext(url.searchParams.get("next"));
    const add = url.searchParams.get("add") === "1" && keys.length > 0 && (await hasStepup(request, env, user.id, { purpose: FOR_PASSKEYS }));
    // Their passkey from before on both sites: a check for the passkeys, then one for both at once (bothSitesOffer)
    const old = oldRpOf(keys, host);
    const both = !add && url.searchParams.get("both") === "1" && state.is === "ready" && !!old;
    // What this check is for: a confirmation of theirs by its title, their passkeys, the chat switch
    const only = both || next === PASSKEYS_PATH ? FOR_PASSKEYS : next === "/account" ? FOR_CHAT : next.startsWith("/get-paid") ? FOR_OWNER_ACCOUNT : next.startsWith("/phone/ai") ? forPhoneAi(next.split("=")[1]) : next.startsWith("/outside-eu/") ? forOutsideEu(next.split("/")[2]) : "";
    const id = url.searchParams.get("for") || "";
    // (never with both: its check is for the passkeys only, whatever ?for= says)
    const row = !both && CONFIRM_ID.test(id) ? await confirmationOf(env.DB, id, user.id) : null;
    // On openpolsia.com: their passkeys of this site only (from before, or a browser without related
    // origins), offered next to both sites' one; and firmkit.ai, where a failed try can go on
    const ready = keys.filter((k) => k.ready_at <= now);
    const other = made.length > 1;
    const shared = other && ready.some((k) => k.rp_id === PASSKEY_RP_ID);
    const alt = {
      // (both: the site of the one from before, which keeps working)
      host: both && old ? old : host,
      own: shared ? ready.filter((k) => k.rp_id === host).map((k) => k.created_at.slice(0, 10)) : [],
      site: other && (shared || add || state.is === "none") ? `https://${PASSKEY_RP_ID}` : null
    };
    return verifyPage({ email: user.email, state, add, both, next: add || both ? PASSKEYS_PATH : next, purpose: row ? { id: row.id, title: row.title || "Only for what you were about to allow" } : only ? { id: only, title: purposeTitle(only) } : null, held: state.is === "none" && (await heldFirst(env.DB, user.id)), alt });
  }
  if (request.method !== "POST") return json({ error: "POST only" }, 405);
  const body = (await request.json<any>().catch(() => null)) || {};
  // A browser without related origins asks for the host's own rp_id
  const local = body.local === true;

  if (path.startsWith(PASSKEY_API_PATH + "register/")) {
    // A site that moved keeps no passkeys: its pages open on the new one
    if (formerSiteBrandOf(host)) return json({ error: "Add it on our new site." }, 409);
    // The user's first passkey with the session; more, on any host, need a check first
    const checked = await hasStepup(request, env, user.id, { purpose: FOR_PASSKEYS });
    if (keys.length && !checked) return json({ error: "Verify with the passkey you have first." }, 403);
    const brand = brandOfHost(host);
    if (path === PASSKEY_API_PATH + "register/options") {
      // For both sites (PASSKEY_RP_ID), or only this one where the browser can't
      const rpID = local ? host : made[0];
      const options = await generateRegistrationOptions({
        rpName: brandOfHost(rpID).name,
        rpID,
        userName: user.email,
        userID: enc.encode(user.id),
        attestationType: "none",
        excludeCredentials: keys.filter((k) => k.rp_id === rpID).map((k) => ({ id: k.id, transports: transportsOf(k) })),
        // No authenticatorAttachment: the browser offers this device and a phone (a QR code)
        authenticatorSelection: { residentKey: "preferred", userVerification: "required" }
      });
      return json({ options, challengeId: await saveChallenge(env, user.id, options.challenge, "register") });
    }
    if (path !== PASSKEY_API_PATH + "register/verify") return json({ error: "Not found" }, 404);
    const asked = await takeChallenge(env, body.challengeId, user.id, "register");
    if (!asked) return json({ error: "That took too long. Try again." }, 400);
    const v = await verifyRegistrationResponse({ response: body.response, expectedChallenge: asked.challenge, expectedOrigin: origin, expectedRPID: made, requireUserVerification: true }).catch(
      () => ({ verified: false }) as any
    );
    const rpID = v.registrationInfo?.rpID;
    if (!v.verified || !v.registrationInfo || !rpID || !made.includes(rpID)) return json({ error: "The passkey couldn't be checked." }, 400);
    const c = v.registrationInfo.credential;
    // One check adds one passkey (the check is used up here, also when the rest fails)
    if (checked && !(await useStepup(request, env, user.id, FOR_PASSKEYS))) return json({ error: "Verify with the passkey you have first." }, 403);
    // (read after the passkeys: a removal by email takes the passkey and leaves this in one batch)
    const readyAt = now + (!checked && (await heldFirst(env.DB, user.id)) ? PASSKEY_HOLD_MS : PASSKEY_WAIT_MS);
    // The founder hears of it before it exists, with the way to undo it: no email, no passkey
    const token = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const told =
      !!env.RESEND_API_KEY &&
      !!user.email &&
      (await sendPlatformEmail(
        env.RESEND_API_KEY,
        {
          to: user.email,
          brand,
          textIsData: true,
          subject: "A passkey was added to your account",
          text: [
            `A passkey was added to your ${brand.name} account on ${utc(now)}. It approves what your AI can't approve itself (payments, handovers, deletes), from ${utc(readyAt)}.`,
            "",
            `Wasn't you? Remove it (this link works ${PASSKEY_REMOVE_MS / 86400_000} days): ${origin}${REMOVE_PATH}${token}`,
            "",
            brand.name
          ].join("\n"),
          look: { links: [{ url: `${origin}${REMOVE_PATH}${token}`, button: "Remove the passkey" }] }
        },
        `passkey-added:${String(body.challengeId)}`
      ).catch(() => false));
    if (!told) return json({ error: "We couldn't email you about it, so it wasn't added. Try again in a minute." }, 503);
    // Decided again in the statement: two first ones at once, or the one checked with removed meanwhile
    const r = await env.DB.prepare(
      `INSERT OR IGNORE INTO account_passkey (id, user_id, rp_id, public_key, counter, transports, created_at, ready_at, remove_hash, remove_until)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10
        WHERE CASE WHEN ?11 = 1 THEN EXISTS (SELECT 1 FROM account_passkey WHERE user_id = ?2 AND ready_at <= ?12) ELSE NOT EXISTS (SELECT 1 FROM account_passkey WHERE user_id = ?2) END`
    )
      .bind(c.id, user.id, rpID, b64url(c.publicKey), c.counter, JSON.stringify(c.transports || []), new Date(now).toISOString(), readyAt, await removeHash(token), now + PASSKEY_REMOVE_MS, checked ? 1 : 0, now)
      .run();
    if (!r.meta.changes) return json({ error: "Your passkeys changed meanwhile, so it wasn't added. Try again." }, 409);
    // Never a check: whoever added it still has to use it, once it is ready
    const done = json({ ok: true, readyAt, ready: utc(readyAt) });
    if (checked) done.headers.append("Set-Cookie", STEPUP_CLEAR);
    return done;
  }

  // A check: only with a ready passkey this host can use (on our sites: of any of them, by related origins)
  const ready = keys.filter((k) => here.includes(k.rp_id) && k.ready_at <= now);
  if (path === PASSKEY_API_PATH + "auth/options") {
    // One rp_id per check: both sites' when they have one, else this host's own, else another site's
    // (one from before, on firmkit.ai); a browser without related origins: this host's own only
    const rpID = (local ? [host] : here).find((r) => ready.some((k) => k.rp_id === r)) ?? host;
    const usable = ready.filter((k) => k.rp_id === rpID);
    if (!usable.length) {
      // ... and it can't: the site where theirs works in any browser
      if (ready.length) return json({ error: `This browser can't use your passkey on ${host}.`, site: `https://${firstRpOf(ready)}` }, 400);
      return json({ error: state.is === "waiting" ? `Your passkey can approve from ${utc(state.at)}.` : state.is === "elsewhere" ? elsewhere(state.host) : "No passkey yet." }, 400);
    }
    const options = await generateAuthenticationOptions({ rpID, allowCredentials: usable.map((k) => ({ id: k.id, transports: transportsOf(k) })), userVerification: "required" });
    const want = String(body.purpose || "");
    // For one thing only: the passkeys, the chat switch, AI on one company's phone, a confirmation of theirs; else a general one
    const purpose = Object.prototype.hasOwnProperty.call(PURPOSE_TITLE, want) || FOR_PHONE_AI.test(want) || FOR_OUTSIDE_EU.test(want) || (CONFIRM_ID.test(want) && (await confirmationOf(env.DB, want, user.id))) ? want : null;
    return json({ options, challengeId: await saveChallenge(env, user.id, options.challenge, "authenticate", purpose) });
  }
  if (path === PASSKEY_API_PATH + "auth/verify") {
    const asked = await takeChallenge(env, body.challengeId, user.id, "authenticate");
    if (!asked) return json({ error: "That took too long. Try again." }, 400);
    const key = ready.find((k) => k.id === body.response?.id);
    if (!key) return json({ error: "This passkey isn't one of yours here, or it can't approve yet." }, 400);
    const v = await verifyAuthenticationResponse({
      response: body.response,
      expectedChallenge: asked.challenge,
      expectedOrigin: origin,
      // The one it was made for: a passkey from before, its own host's
      expectedRPID: key.rp_id,
      credential: { id: key.id, publicKey: fromB64url(key.public_key), counter: key.counter, transports: transportsOf(key) },
      requireUserVerification: true
    }).catch(() => ({ verified: false }) as any);
    if (!v.verified) return json({ error: "The passkey couldn't be checked." }, 400);
    await env.DB.prepare(`UPDATE account_passkey SET counter = ? WHERE id = ?`).bind(v.authenticationInfo.newCounter, key.id).run();
    // They have a passkey that waited and works: what a removal by email held is over
    await env.DB.prepare(`DELETE FROM account_passkey_hold WHERE user_id = ?`).bind(user.id).run();
    const only = asked.purpose ? { purpose: asked.purpose, id: b64url(crypto.getRandomValues(new Uint8Array(16))) } : null;
    if (only) await env.DB.prepare(`INSERT INTO account_passkey_challenge (id, user_id, challenge, kind, purpose, expires_at) VALUES (?, ?, '', 'check', ?, ?)`).bind(only.id, user.id, only.purpose, Date.now() + STEPUP_MS).run();
    const cookie = `${STEPUP_COOKIE}=${await stepupValue(env.BETTER_AUTH_SECRET, user.id, key.id, Date.now(), only)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${STEPUP_MS / 1000}`;
    return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "Set-Cookie": cookie } });
  }
  return json({ error: "Not found" }, 404);
}

/** The site's menu on the approvals inbox (waiting: what it lists) and the
 *  passkeys page */
export async function approvalsMenu(env: Env, url: URL, user: { id: string; email: string; name?: string | null; image?: string | null }, waiting?: number): Promise<string> {
  const approvals = waiting ?? (await pendingCount(env.DB, user.id));
  return `<style>${ACCOUNT_NAV_CSS}</style>${accountNav({ current: "approvals", email: user.email, me: { name: user.name ?? null, image: user.image ?? null }, brand: brandOfHost(url.hostname), approvals })}`;
}

/** The founder's passkeys: each with where and since when; Remove (one that
 *  works) and another one after a check */
async function passkeysPage(request: Request, env: Env, url: URL, user: { id: string; email: string; name?: string | null }, keys: Key[]): Promise<Response> {
  const stepped = await hasStepup(request, env, user.id, { purpose: FOR_PASSKEYS });
  if (request.method === "POST") {
    const body = await request.text().catch(() => "");
    const id = new URLSearchParams(body.length <= 4000 ? body : "").get("remove") || "";
    if (!keys.some((k) => k.id === id)) return pageOf("Not found", "This passkey was removed already.", 404);
    // One that still waits can't approve anything: the session is enough, so
    // the founder is never locked out by one they didn't add
    let gone = await env.DB.prepare(`DELETE FROM account_passkey WHERE id = ? AND user_id = ? AND ready_at > ? RETURNING id`).bind(id, user.id, Date.now()).first();
    if (!gone) {
      if (!(await useStepup(request, env, user.id, FOR_PASSKEYS))) return new Response(null, { status: 303, headers: { Location: verifyHref(PASSKEYS_PATH), "Cache-Control": "no-store" } });
      gone = await env.DB.prepare(`DELETE FROM account_passkey WHERE id = ? AND user_id = ? RETURNING id`).bind(id, user.id).first();
    }
    if (!gone) return pageOf("Not found", "This passkey was removed already.", 404);
    await tellRemoved(env, user.id, id);
    return new Response(null, { status: 303, headers: { Location: PASSKEYS_PATH, "Cache-Control": "no-store", "Set-Cookie": STEPUP_CLEAR } });
  }
  if (request.method !== "GET") return pageOf("Not here", "Open it in your browser.", 405);
  const now = Date.now();
  const e = escapeHtml;
  const rows = keys
    .map(
      (k) =>
        `<li><b>${e(passkeyWhere(k.rp_id))}</b>, added ${e(k.created_at.slice(0, 10))}${k.ready_at > now ? `. Ready on ${utc(k.ready_at)}` : ""}${stepped || k.ready_at > now ? `<form method="post" action="${PASSKEYS_PATH}"><button type="submit" name="remove" value="${e(k.id)}">Remove</button></form>` : ""}</li>`
    )
    .join("");
  const ready = keys.some((k) => k.ready_at <= now);
  const act = !keys.length
    ? `<p class="can"><a href="${verifyHref(PASSKEYS_PATH)}">Add a passkey</a>. ${whyWait(await heldFirst(env.DB, user.id))}</p>`
    : stepped
      ? `<p class="can"><a href="${VERIFY_PATH}?add=1">Add another passkey</a></p>`
      : ready
        ? (await stepupBanner(env, user.id, url, PASSKEYS_PATH, null, now)).replace("Approving needs", "Adding or removing one needs")
        : `<p class="can">Not yours? Remove it.</p>`;
  return new Response(consentPage("Passkeys", `<h1>Passkeys</h1><p class="muted">They approve what your AI can't approve itself.</p>${rows ? `<ul class="gone">${rows}</ul>` : ""}${act}`, await approvalsMenu(env, url, user)), { headers: CONSENT_HEADERS });
}

/** The link in "A passkey was added": GET asks, POST removes it. It also
 *  turns "Confirm in the chat" off: whoever added it may have turned it on. */
async function removeByEmail(request: Request, env: Env, path: string): Promise<Response> {
  const token = path.slice(REMOVE_PATH.length);
  const dash = { href: "/approvals", label: "Approvals" };
  if (request.method !== "GET" && request.method !== "POST") return pageOf("Not here", "Open the link in your browser.", 405, dash);
  const hash = REMOVE_TOKEN.test(token) ? await removeHash(token) : "";
  const row = hash ? await env.DB.prepare(`SELECT rp_id, created_at FROM account_passkey WHERE remove_hash = ? AND remove_until > ?`).bind(hash, Date.now()).first<{ rp_id: string; created_at: string }>() : null;
  if (!row) return pageOf("Link expired", "This passkey was removed already, or the link is too old: sign in and open Approvals, Passkeys.", 410, dash);
  if (request.method === "GET") {
    const body = `<h1>Remove this passkey?</h1><p class="muted">Added ${escapeHtml(row.created_at.slice(0, 16).replace("T", " "))} UTC, for ${escapeHtml(passkeyWhere(row.rp_id))}. It can't approve anything after that. Without another passkey, the next one you add works after 7 days.</p>
<form method="post" action="${escapeHtml(path)}"><div class="actions"><button type="submit" class="primary">Remove it</button></div></form>`;
    return new Response(consentPage("Remove this passkey?", body), { headers: CONSENT_HEADERS });
  }
  // With it, in one batch: the next first passkey waits longer (PASSKEY_HOLD_MS)
  const at = Date.now();
  const [, del] = await env.DB.batch<{ id: string; user_id: string }>([
    env.DB.prepare(`INSERT OR REPLACE INTO account_passkey_hold (user_id, removed_at) SELECT user_id, ?3 FROM account_passkey WHERE remove_hash = ?1 AND remove_until > ?2`).bind(hash, at, new Date(at).toISOString()),
    env.DB.prepare(`DELETE FROM account_passkey WHERE remove_hash = ? AND remove_until > ? RETURNING id, user_id`).bind(hash, at)
  ]);
  const gone = del.results?.[0];
  if (!gone) return pageOf("Link expired", "This passkey was removed already.", 410, dash);
  await setConfirmInChat(env, gone.user_id, false).catch((e) => console.error("passkey removed: chat switch not off", String(e).slice(0, 120)));
  await tellRemoved(env, gone.user_id, gone.id);
  return pageOf("Removed", "This passkey can't approve anything any more. Didn't add it yourself? Someone else may be in your account: log out everywhere you don't know, and disconnect AIs you don't know under Connected agents on your Account page.", 200, dash);
}

async function tellRemoved(env: Env, userId: string, passkeyId: string): Promise<void> {
  const u = await env.DB.prepare(`SELECT email, brand FROM "user" WHERE id = ?`).bind(userId).first<{ email: string | null; brand: string | null }>().catch(() => null);
  if (!u?.email || !env.RESEND_API_KEY) return;
  const brand = brandOf(u.brand);
  await sendPlatformEmail(
    env.RESEND_API_KEY,
    { to: u.email, brand, textIsData: true, subject: "A passkey was removed from your account", text: [`A passkey was removed from your ${brand.name} account on ${utc(Date.now())}.`, "", `Your passkeys: https://${brand.siteDomain}${PASSKEYS_PATH}`, "", brand.name].join("\n"), look: { links: [{ url: `https://${brand.siteDomain}${PASSKEYS_PATH}`, button: "Your passkeys" }] } },
    `passkey-removed:${(await sha256Hex(passkeyId)).slice(0, 32)}`
  ).catch(() => false);
}

/** The page's headers: its one script by nonce, fetches to us only, never framed */
export const stepupHeaders = (nonce: string) => ({
  "Content-Type": "text/html;charset=utf-8",
  "Cache-Control": "no-store",
  "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; style-src 'unsafe-inline'; ${PICTURE_IMG_SRC}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer"
});

/** both: a check for the passkeys, then one for both sites at once (the
 *  offer after a check with a passkey from before: bothSitesOffer) */
function verifyPage(p: { email: string; state: PasskeyState; add: boolean; both: boolean; next: string; purpose: { id: string; title: string } | null; held: boolean; alt: { host: string; own: string[]; site: string | null } }): Response {
  const s = p.state;
  const create = p.add || s.is === "none";
  const go = create || s.is === "ready";
  const title = p.both ? "Use your passkey on both sites" : create ? "Add a passkey" : "Verify it's you";
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const esc = escapeHtml;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow">
<title>${title}</title><link rel="icon" type="image/svg+xml" href="/favicon.svg">
<style>body{font:16px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;max-width:520px;margin:56px auto;padding:0 20px;color:#14130f}
@media (prefers-color-scheme:dark){body{background:#14130f;color:#ecebe5}}h1{font:700 26px Georgia,serif}.muted{color:#6b6a62}button{font:inherit;padding:10px 18px;border-radius:8px;border:0;background:#2f5d46;color:#fff;cursor:pointer}.err{color:#b00020}.ok{color:#2f5d46}button.link{background:none;color:inherit;padding:0;text-decoration:underline}</style></head><body>
<h1>${title}</h1>
${p.purpose && !create && !p.both ? `<p><b>${esc(p.purpose.title)}</b></p>` : ""}<p class="muted">${esc(p.email)}. ${
    p.both
      ? `One passkey for ${esc(PASSKEY_HOSTS.join(" and "))}. Yours for ${esc(p.alt.host)} keeps working until the new one is ready (${waitWords(false)}).`
      : p.add
      ? `Another passkey, for example on your phone. ${whyWait(false)}`
      : s.is === "ready"
        ? p.purpose
          ? "Use your passkey for this."
          : "Use your passkey once; then you can approve for 10 minutes."
        : s.is === "elsewhere"
          ? awayLine(s.host, p.next)
          : s.is === "waiting"
            ? `Ready on ${utc(s.at)}: your passkey can approve from then.`
            : `Approving needs a passkey (Touch ID, Windows Hello, your phone or a security key). ${whyWait(p.held)}`
  }</p>
${s.is === "ready" && s.away && !create && !p.both ? `<p id="away" hidden>${awayLine(s.away, p.next)}</p>\n` : ""}${go ? `<p><button id="go" type="button">${p.both ? "Use it on both sites" : create ? "Create a passkey" : "Verify with passkey"}</button></p>${
      p.both ? "" : `\n<p class="muted" id="hint">No passkey on this device? Your browser can show a QR code: scan it with your phone.</p>`}${
      !create && !p.both && p.alt.own.length ? `\n<p class="muted"><button id="own" type="button" class="link">Use your passkey for ${esc(p.alt.host)} only (added ${esc(p.alt.own.join(", "))})</button></p>` : ""
    }` : ""}
<p id="msg" role="status"></p>
<p><a href="${esc(p.next)}">Back</a></p>
${go ? `<script nonce="${nonce}">${verifyPageJs({ next: p.next, purpose: p.purpose?.id ?? null, site: p.alt.site, mode: p.both ? "both" : create ? "create" : "check", host: p.alt.host })}</script>` : ""}</body></html>`;
  return new Response(html, { headers: stepupHeaders(nonce) });
}
