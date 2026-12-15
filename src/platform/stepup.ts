// The founder's passkey step-up for approving what an AI can't approve
// itself (confirmations.ts; decision of 15 December 2026, after a security
// review and prompt-injection research): a live Stripe write, an app's live
// rule, ads, a handover or an admin invite, a delete that can't be undone.
//
// An AI that drives the founder's browser can open the confirm page and
// click Confirm, but it can't pass the operating system's own prompt
// (Touch ID, Windows Hello, a security key, the phone's screen lock):
// WebAuthn with user verification required, on both the registration and
// every check. Passkeys only, no emailed link: an AI that reads the
// founder's mail could open one.
// - /approvals/verify?next=<path>: the page (its one script carries a nonce;
//   connect-src self; never framed). A device without a passkey of its own:
//   the browser's own dialog offers a phone (cross-device, a QR code); a
//   browser without WebAuthn: the page says to approve on a device with a
//   passkey (e.g. a phone).
// - /approvals/passkey/{register,auth}/{options,verify}: the ceremonies, the
//   signed-in founder only, same-origin POSTs (worker.ts isCrossSiteWrite).
//   The first passkey on a host needs the session only; more need a check
//   with one already there. Each new passkey is emailed to the founder.
// - A check sets op_stepup (HMAC with the user id and its end, HttpOnly,
//   Secure, SameSite=Strict), STEPUP_MS: a batch of approvals needs one
//   prompt. Passkeys are bound to the host they were made on (rp_id).
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse } from "@simplewebauthn/server";
import { b64url, fromB64url } from "./encode";
import { escapeHtml, noStoreJson as json, type Env } from "./types";
import { signInRedirect } from "./sign-in";
import { brandOfHost } from "./brand";
import { sendPlatformEmail } from "../capabilities/email/mail";
import type { Auth } from "./auth";

/** How long one passkey check lets the founder approve */
export const STEPUP_MS = 10 * 60_000;
export const STEPUP_COOKIE = "op_stepup";
export const VERIFY_PATH = "/approvals/verify";
export const PASSKEY_API_PATH = "/approvals/passkey/";
const CHALLENGE_MS = 5 * 60_000;
const enc = new TextEncoder();

async function hmac(secret: string, data: string) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data))));
}

/** The cookie's value for a check now (the tests make one the same way) */
export async function stepupValue(secret: string, userId: string, now = Date.now()): Promise<string> {
  const exp = now + STEPUP_MS;
  return `${userId}.${exp}.${await hmac(secret, `approve-stepup|${userId}|${exp}`)}`;
}

async function stepupCookie(env: Env, userId: string) {
  return `${STEPUP_COOKIE}=${await stepupValue(env.BETTER_AUTH_SECRET, userId)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${STEPUP_MS / 1000}`;
}

/** Whether this browser passed a passkey check for this user in the last STEPUP_MS. */
export async function hasStepup(request: Request, env: Pick<Env, "BETTER_AUTH_SECRET">, userId: string, now = Date.now()): Promise<boolean> {
  const m = (request.headers.get("cookie") || "").match(new RegExp(`(?:^|;\\s*)${STEPUP_COOKIE}=([^;]+)`));
  if (!m || !env.BETTER_AUTH_SECRET) return false;
  const [uid, exp, sig] = decodeURIComponent(m[1]).split(".");
  if (!uid || uid !== userId || !exp || !(Number(exp) > now) || Number(exp) > now + STEPUP_MS + 60_000) return false;
  return sig === (await hmac(env.BETTER_AUTH_SECRET, `approve-stepup|${uid}|${exp}`));
}

/** Where the check goes back to: the inbox or a confirm link, nothing else */
export function stepupNext(raw: string | null | undefined): string {
  const s = String(raw || "");
  return /^\/(approvals(\/[A-Za-z0-9_-]{1,80})?|mcp\/approve\/opap_[A-Za-z0-9_-]{43})$/.test(s) ? s : "/approvals";
}

/** The page's address for a check that goes back to next */
export const verifyHref = (next: string) => `${VERIFY_PATH}?next=${encodeURIComponent(stepupNext(next))}`;

type Key = { id: string; public_key: string; counter: number; transports: string | null };

async function keysOf(env: Env, userId: string, rpID: string): Promise<Key[]> {
  const { results } = await env.DB.prepare(`SELECT id, public_key, counter, transports FROM account_passkey WHERE user_id = ? AND rp_id = ?`).bind(userId, rpID).all<Key>();
  return results ?? [];
}

async function saveChallenge(env: Env, userId: string, challenge: string, kind: string) {
  const id = b64url(crypto.getRandomValues(new Uint8Array(16)));
  await env.DB.prepare(`DELETE FROM account_passkey_challenge WHERE expires_at < ?`).bind(Date.now()).run();
  await env.DB.prepare(`INSERT INTO account_passkey_challenge (id, user_id, challenge, kind, expires_at) VALUES (?, ?, ?, ?, ?)`)
    .bind(id, userId, challenge, kind, Date.now() + CHALLENGE_MS)
    .run();
  return id;
}

/** One use: read and deleted */
async function takeChallenge(env: Env, id: unknown, userId: string, kind: string) {
  const row = await env.DB.prepare(`DELETE FROM account_passkey_challenge WHERE id = ? AND user_id = ? AND kind = ? AND expires_at > ? RETURNING challenge`)
    .bind(String(id || ""), userId, kind, Date.now())
    .first<{ challenge: string }>();
  return row?.challenge ?? null;
}

const transportsOf = (k: Key) => {
  try {
    return k.transports ? (JSON.parse(k.transports) as any[]) : undefined;
  } catch {
    return undefined;
  }
};

/** /approvals/verify and /approvals/passkey/*, or null for other paths. */
export async function handleStepup(request: Request, env: Env, url: URL, auth: Auth): Promise<Response | null> {
  const path = url.pathname;
  if (path !== VERIFY_PATH && !path.startsWith(PASSKEY_API_PATH)) return null;
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    if (request.method === "GET" && path === VERIFY_PATH) return signInRedirect(request, path + url.search);
    return json({ error: "Sign in first." }, 401);
  }
  const user = { id: session.user.id, email: session.user.email as string };
  const rpID = url.hostname;
  const origin = url.origin;
  const keys = await keysOf(env, user.id, rpID);

  if (path === VERIFY_PATH) {
    if (request.method !== "GET") return json({ error: "GET only" }, 405);
    return verifyPage({ email: user.email, has: keys.length > 0, next: stepupNext(url.searchParams.get("next")) });
  }
  if (request.method !== "POST") return json({ error: "POST only" }, 405);
  const body = (await request.json<any>().catch(() => null)) || {};

  if (path === PASSKEY_API_PATH + "register/options") {
    // The first passkey on this host with the session; more need a check first
    if (keys.length && !(await hasStepup(request, env, user.id))) return json({ error: "Verify with your passkey first." }, 403);
    const brand = brandOfHost(url.hostname);
    const options = await generateRegistrationOptions({
      rpName: brand.name,
      rpID,
      userName: user.email,
      userID: enc.encode(user.id),
      attestationType: "none",
      excludeCredentials: keys.map((k) => ({ id: k.id, transports: transportsOf(k) })),
      // No authenticatorAttachment: the browser offers this device and a phone (a QR code)
      authenticatorSelection: { residentKey: "preferred", userVerification: "required" }
    });
    return json({ options, challengeId: await saveChallenge(env, user.id, options.challenge, "register") });
  }
  if (path === PASSKEY_API_PATH + "register/verify") {
    if (keys.length && !(await hasStepup(request, env, user.id))) return json({ error: "Verify with your passkey first." }, 403);
    const challenge = await takeChallenge(env, body.challengeId, user.id, "register");
    if (!challenge) return json({ error: "That took too long. Try again." }, 400);
    const v = await verifyRegistrationResponse({ response: body.response, expectedChallenge: challenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true }).catch(
      () => ({ verified: false }) as any
    );
    if (!v.verified || !v.registrationInfo) return json({ error: "The passkey couldn't be checked." }, 400);
    const c = v.registrationInfo.credential;
    await env.DB.prepare(`INSERT INTO account_passkey (id, user_id, rp_id, public_key, counter, transports, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .bind(c.id, user.id, rpID, b64url(c.publicKey), c.counter, JSON.stringify(c.transports || []), new Date().toISOString())
      .run();
    // Nothing here proves the founder made it: they hear of every new one
    if (env.RESEND_API_KEY && user.email) {
      const brand = brandOfHost(url.hostname);
      await sendPlatformEmail(
        env.RESEND_API_KEY,
        {
          to: user.email,
          brand,
          subject: "A passkey was added to your account",
          text: [`A passkey was added to your ${brand.name} account on ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC. It approves what your AI can't approve itself (payments, handovers, deletes).`, "", "Wasn't you? Reply to this email at once.", "", brand.name].join("\n")
        },
        `passkey-added:${c.id}`
      ).catch(() => false);
    }
    return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "Set-Cookie": await stepupCookie(env, user.id) } });
  }
  if (path === PASSKEY_API_PATH + "auth/options") {
    if (!keys.length) return json({ error: "No passkey on this site yet." }, 400);
    const options = await generateAuthenticationOptions({ rpID, allowCredentials: keys.map((k) => ({ id: k.id, transports: transportsOf(k) })), userVerification: "required" });
    return json({ options, challengeId: await saveChallenge(env, user.id, options.challenge, "authenticate") });
  }
  if (path === PASSKEY_API_PATH + "auth/verify") {
    const challenge = await takeChallenge(env, body.challengeId, user.id, "authenticate");
    if (!challenge) return json({ error: "That took too long. Try again." }, 400);
    const key = keys.find((k) => k.id === body.response?.id);
    if (!key) return json({ error: "This passkey isn't one of yours on this site." }, 400);
    const v = await verifyAuthenticationResponse({
      response: body.response,
      expectedChallenge: challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      credential: { id: key.id, publicKey: fromB64url(key.public_key), counter: key.counter, transports: transportsOf(key) },
      requireUserVerification: true
    }).catch(() => ({ verified: false }) as any);
    if (!v.verified) return json({ error: "The passkey couldn't be checked." }, 400);
    await env.DB.prepare(`UPDATE account_passkey SET counter = ? WHERE id = ?`).bind(v.authenticationInfo.newCounter, key.id).run();
    return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "Set-Cookie": await stepupCookie(env, user.id) } });
  }
  return json({ error: "Not found" }, 404);
}

/** The page's headers: its one script by nonce, fetches to us only, never framed */
export const stepupHeaders = (nonce: string) => ({
  "Content-Type": "text/html;charset=utf-8",
  "Cache-Control": "no-store",
  "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; style-src 'unsafe-inline'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer"
});

function verifyPage(p: { email: string; has: boolean; next: string }): Response {
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const esc = escapeHtml;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow">
<title>Verify it's you</title><link rel="icon" type="image/svg+xml" href="/favicon.svg">
<style>body{font:16px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;max-width:520px;margin:56px auto;padding:0 20px;color:#14130f}
@media (prefers-color-scheme:dark){body{background:#14130f;color:#ecebe5}}h1{font:700 26px Georgia,serif}.muted{color:#6b6a62}button{font:inherit;padding:10px 18px;border-radius:8px;border:0;background:#2f5d46;color:#fff;cursor:pointer}.err{color:#b00020}.ok{color:#2f5d46}</style></head><body>
<h1>Verify it's you</h1>
<p class="muted">${esc(p.email)}. ${p.has ? "Use your passkey once; then you can approve for 10 minutes." : "Approving needs a passkey (Touch ID, Windows Hello, your phone or a security key). Create one now; you use it for every approval."}</p>
<p><button id="go" type="button">${p.has ? "Verify with passkey" : "Create a passkey"}</button></p>
<p class="muted" id="hint">No passkey on this device? Your browser can show a QR code: scan it with your phone.</p>
<p id="msg" role="status"></p>
<p><a href="${esc(p.next)}">Back</a></p>
<script nonce="${nonce}">
(function(){
var next=${JSON.stringify(p.next).replace(/</g, "\\u003c")},has=${p.has ? "true" : "false"};
var msg=function(t,ok){var m=document.getElementById('msg');m.textContent=t;m.className=ok?'ok':'err'};
if(!window.PublicKeyCredential||!navigator.credentials){document.getElementById('go').remove();document.getElementById('hint').remove();msg('This browser can\\'t use passkeys. Approve on a device with a passkey (e.g. your phone).');return}
var b2u=function(b){return btoa(String.fromCharCode.apply(null,new Uint8Array(b))).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'')};
var u2b=function(s){return Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')+'==='.slice((s.length+3)%4)),function(c){return c.charCodeAt(0)})};
function post(p,b){return fetch('${PASSKEY_API_PATH}'+p,{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify(b||{})}).then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error(j.error||r.status);return j})})}
function cred(c){if(c.toJSON)return c.toJSON();var r=c.response,o={id:c.id,rawId:b2u(c.rawId),type:c.type,clientExtensionResults:c.getClientExtensionResults(),authenticatorAttachment:c.authenticatorAttachment,response:{clientDataJSON:b2u(r.clientDataJSON)}};
if(r.attestationObject){o.response.attestationObject=b2u(r.attestationObject);o.response.transports=r.getTransports?r.getTransports():[]}else{o.response.authenticatorData=b2u(r.authenticatorData);o.response.signature=b2u(r.signature);if(r.userHandle)o.response.userHandle=b2u(r.userHandle)}return o}
function create(){return post('register/options').then(function(x){var o=x.options;var pk=PublicKeyCredential.parseCreationOptionsFromJSON?PublicKeyCredential.parseCreationOptionsFromJSON(o):Object.assign({},o,{challenge:u2b(o.challenge),user:Object.assign({},o.user,{id:u2b(o.user.id)}),excludeCredentials:(o.excludeCredentials||[]).map(function(c){return Object.assign({},c,{id:u2b(c.id)})})});
return navigator.credentials.create({publicKey:pk}).then(function(c){return post('register/verify',{challengeId:x.challengeId,response:cred(c)})})})}
function check(){return post('auth/options').then(function(x){var o=x.options;var pk=PublicKeyCredential.parseRequestOptionsFromJSON?PublicKeyCredential.parseRequestOptionsFromJSON(o):Object.assign({},o,{challenge:u2b(o.challenge),allowCredentials:(o.allowCredentials||[]).map(function(c){return Object.assign({},c,{id:u2b(c.id)})})});
return navigator.credentials.get({publicKey:pk}).then(function(c){return post('auth/verify',{challengeId:x.challengeId,response:cred(c)})})})}
document.getElementById('go').addEventListener('click',function(){msg('');(has?check():create()).then(function(){msg('Verified.',true);setTimeout(function(){location.href=next},400)},function(e){msg((e&&e.name==='NotAllowedError')?'Cancelled, or no passkey was found. Try again, or approve on a device with a passkey (e.g. your phone).':'That didn\\'t work: '+(e&&e.message||e))})});
})();
</script></body></html>`;
  return new Response(html, { headers: stepupHeaders(nonce) });
}
