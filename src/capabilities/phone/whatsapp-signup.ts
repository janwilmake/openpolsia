// WhatsApp's sign-up on the brand's site (whatsapp.ts), for the company's
// owner, signed in:
//
//   GET  /whatsapp/connect?company=<id|slug>   the one page: the company's
//                                              numbers, a display name and
//                                              Meta's Embedded Signup button
//                                              (signed out, a browser goes to
//                                              the sign-in and back)
//   POST /whatsapp/connect/start               on the button, beside Meta's
//                                              popup: the number and name, a
//                                              state (single use, 60 minutes,
//                                              bound to the founder and the
//                                              company)
//   POST /whatsapp/connect/done                Meta's answer (the WABA id and
//                                              FB.login's code): the state
//                                              taken, the WABA id checked
//                                              with Meta (whatsapp.ts
//                                              wabaProblem), the sender
//                                              registered at Twilio
//
// Who may sign up (whatsapp.ts whatsappOpenFor): the companies of
// WHATSAPP_TEST_COMPANIES, and every company whose link came from
// /mcp/latest: that link carries a proof (?open=, whatsappOpenProof: the
// company, signed, a week), the page hands it to its two calls, and each
// checks it again. A link from /mcp or /claude/mcp has none.
//
// Only a number a text reaches (whatsapp.ts numberTexts: Twilio's
// capabilities, and its texts going to its app): Meta texts its code to it.
//
// One page, no confirm steps (Jan, 14 Dec: the website only where it must
// be; status, templates and turning WhatsApp off are tool answers). Every
// call needs the owner's session (members.ts "owner": the phone's role);
// the POSTs are same-origin only (worker.ts isCrossSiteWrite, and here).
// Meta's SDK runs under a CSP that allows Meta's hosts and nothing else.
// The server calls Meta once per sign-up, to prove the WABA id (whatsapp.ts
// wabaProblem); Twilio's Partner Solution takes it from there.
import type { Env } from "../../platform/types";
import { escapeHtml } from "../../platform/types";
import type { Auth } from "../../platform/auth";
import { companyWithRole } from "../../platform/members";
import { signInRedirect } from "../../platform/sign-in";
import { readCapped } from "../../mcp/mcp-secret";
import { SECRET_PAGE_HEADERS, page, secretStateHTML } from "../../mcp/pages/mcp-secret";
import { META_API_VERSION } from "../social/social-meta";
import { phoneAccount, liveNumbers } from "./phone";
import { WA_OPEN_PARAM, WA_SIGNUP_TTL_MS, WA_UNAVAILABLE, WHATSAPP_PATH, cleanE164, finishSignup, numberTexts, startSignup, waTextsProblem, whatsappAvailable, whatsappOpenedBy, whatsappOpenFor, whatsappSender, type WaEnv } from "./whatsapp";

const html = (body: string, status = 200, headers: Record<string, string> = SECRET_PAGE_HEADERS) => new Response(body, { status, headers });
const state = (title: string, line: string, status: number) => html(secretStateHTML(title, line), status);
/** A number nothing answers: Meta's code would reach nobody */
/** A link from /mcp/latest whose proof no longer opens the page */
const WA_LINK_OLD = "This link expired (a week) or is another company's. Ask your AI for a new one: “the WhatsApp sign-up link” (phoneStatus whatsapp).";
const NO_APP = "Meta texts a code to the number, and no app passes its texts on to you yet. Ask your AI: “put our phone app live, with texts by email”. Then open this link again.";
const json = (o: unknown, status = 200) => Response.json(o, { status, headers: { "Cache-Control": "no-store" } });

/** The second page's headers: Meta's SDK and popup, nothing else */
function signupHeaders(nonce: string): Record<string, string> {
  return {
    ...SECRET_PAGE_HEADERS,
    "Content-Security-Policy": [
      "default-src 'none'",
      `script-src 'nonce-${nonce}' https://connect.facebook.net`,
      "connect-src 'self' https://*.facebook.com https://*.facebook.net",
      "frame-src https://*.facebook.com",
      "img-src 'self' data: https://*.facebook.com https://*.fbcdn.net",
      "style-src 'unsafe-inline'",
      "form-action 'self'",
      "frame-ancestors 'none'",
      "base-uri 'none'"
    ].join("; "),
    // Meta's popup answers this page by postMessage
    "Cross-Origin-Opener-Policy": "same-origin-allow-popups",
    "Referrer-Policy": "origin"
  };
}

/** The company a page's link names (id or slug), or null */
export async function companyOf(db: D1Database, ref: string | null): Promise<string | null> {
  const r = String(ref || "").trim();
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(r)) return null;
  const row = await db.prepare(`SELECT id FROM "company" WHERE id = ?1 OR slug = ?1 LIMIT 1`).bind(r).first<{ id: string }>();
  return row?.id ?? null;
}

/** Sent by our own page (also texting-page.ts) */
export const sameOrigin = (request: Request, url: URL) => {
  const site = request.headers.get("sec-fetch-site");
  if (site) return site === "same-origin";
  const origin = request.headers.get("origin");
  return !origin || origin === url.origin;
};

/** /whatsapp/connect...; null: not ours. */
export async function handleWhatsAppSignup(request: Request, env: Env, url: URL, auth: Auth): Promise<Response | null> {
  if (url.pathname !== WHATSAPP_PATH && !url.pathname.startsWith(WHATSAPP_PATH + "/")) return null;
  const drop = () => request.body?.cancel().catch(() => {});
  const method = request.method;
  const sub = url.pathname.slice(WHATSAPP_PATH.length);
  if (method !== "GET" && method !== "HEAD" && !sameOrigin(request, url)) {
    drop();
    return json({ ok: false, error: "Not allowed." }, 403);
  }
  const wenv = env as unknown as WaEnv;
  const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);

  // The page's calls (JSON)
  if (sub === "/start" || sub === "/done") {
    if (method !== "POST") {
      drop();
      return json({ ok: false, error: "Method not allowed" }, 405);
    }
    const body = await readCapped(request, 4096, 15_000);
    if ("error" in body) return json({ ok: false, error: "Too much, or too slow." }, 400);
    let b: any;
    try {
      b = JSON.parse(body.text);
    } catch {
      return json({ ok: false, error: "Not JSON." }, 400);
    }
    if (!session) return json({ ok: false, error: "Sign in again, then start again from the link." }, 401);
    if (!whatsappAvailable(wenv)) return json({ ok: false, error: WA_UNAVAILABLE }, 503);
    const companyId = await companyOf(env.DB, typeof b?.company === "string" ? b.company : null);
    const co = companyId ? await companyWithRole<{ name: string }>(env.DB, companyId, session.user.id, "owner", "c.name") : null;
    if (!companyId || !co) return json({ ok: false, error: "Only the company's owner connects its WhatsApp." }, 403);
    // The link's proof that /mcp/latest gave it, as the page hands it on
    const open = await whatsappOpenedBy(wenv, companyId, b?.open);
    if (!whatsappOpenFor(wenv, companyId, open)) return json({ ok: false, error: b?.open && whatsappOpenFor(wenv, companyId, true) ? WA_LINK_OLD : WA_UNAVAILABLE }, 503);
    if (sub === "/start") {
      const live = await liveNumbers(env.DB, companyId).catch(() => []);
      const number = cleanE164(b?.number);
      const displayName = String(b?.name ?? "").trim().replace(/\s+/g, " ");
      if (!number || !live.some((n) => n.number === number)) return json({ ok: false, error: "Pick one of the company's numbers." }, 400);
      // (With WhatsApp on already, startSignup says so)
      const on = (await whatsappSender(env.DB, companyId))?.status.startsWith("ONLINE");
      if (!on && !live.some((n) => n.number === number && n.app)) return json({ ok: false, error: NO_APP }, 409);
      if (displayName.length < 3 || displayName.length > 100 || /[<>]/.test(displayName)) return json({ ok: false, error: "The display name: your business's own name, 3 to 100 characters." }, 400);
      const s = await startSignup(wenv, companyId, session.user.id, number, displayName, { open });
      return "error" in s ? json({ ok: false, error: s.error }, 409) : json({ ok: true, state: s.state });
    }
    const st = typeof b?.state === "string" ? b.state : "";
    const r = await finishSignup(wenv, companyId, session.user.id, st, String(b?.waba_id ?? ""), typeof b?.code === "string" ? b.code.slice(0, 2000) : "");
    if (!r.ok) return json({ ok: false, error: r.error }, r.status);
    const ready = r.row.status === "ONLINE";
    return json({
      ok: true,
      status: r.row.status,
      line: ready
        ? `WhatsApp is on for ${co.name}: ${r.row.number}. Messages arrive in your inbox; your AI answers them with your approval.`
        : `${r.row.number} is being registered with WhatsApp (${r.row.status}); it usually takes a few minutes. Ask your AI for the WhatsApp status.`
    });
  }
  if (sub) {
    drop();
    return state("Not found", "No such page.", 404);
  }

  // The page itself: read only
  if (method !== "GET" && method !== "HEAD") {
    drop();
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET" } });
  }
  if (!whatsappAvailable(wenv)) {
    drop();
    return state("Not available yet", WA_UNAVAILABLE, 503);
  }
  if (!session) {
    drop();
    const browser = request.headers.get("sec-fetch-mode") === "navigate";
    if (method === "GET" && browser) return signInRedirect(request, url.pathname + url.search);
    return state("Sign in", "Sign in as the company's owner, then open this link again.", 401);
  }
  const companyId = await companyOf(env.DB, url.searchParams.get("company"));
  const co = companyId ? await companyWithRole<{ name: string }>(env.DB, companyId, session.user.id, "owner", "c.name") : null;
  if (!companyId || !co) {
    drop();
    return state("Not your company", "Only the company's owner connects its WhatsApp. Signed in with another account? Sign out and in again.", 403);
  }
  const proof = url.searchParams.get(WA_OPEN_PARAM);
  const open = await whatsappOpenedBy(wenv, companyId, proof);
  if (!whatsappOpenFor(wenv, companyId, open)) {
    drop();
    // A proof that no longer opens it (a week old, or another company's), where a fresh one would
    if (proof && whatsappOpenFor(wenv, companyId, true)) return state("Link expired", WA_LINK_OLD, 403);
    return state("Not available yet", WA_UNAVAILABLE, 503);
  }
  const name = String(co.name || "");
  const acc = await phoneAccount(env.DB, companyId);
  const all = acc && acc.status === "active" ? await liveNumbers(env.DB, companyId) : [];
  // Only a number with an app on it: Meta's code comes by text, and without one nobody gets it
  const withApp = all.filter((n) => n.app);
  if (!acc || acc.status !== "active") {
    drop();
    return state(`WhatsApp for ${name}`, "WhatsApp runs on the company's phone. Ask your AI: “turn on our phone and buy a number for WhatsApp”. Then open this link again.", 409);
  }
  if (!all.length) {
    drop();
    return state(`WhatsApp for ${name}`, "The company needs a phone number first. Ask your AI: “buy a phone number for WhatsApp”. Then open this link again.", 409);
  }
  const row = await whatsappSender(env.DB, companyId);
  if (row && (row.status === "ONLINE" || row.status === "ONLINE:UPDATING")) {
    drop();
    return state(`WhatsApp for ${name}`, `WhatsApp is on: ${row.number}${row.display_name ? ` (${row.display_name})` : ""}.`, 200);
  }
  // ... where a text reaches someone: the number receives texts and its app
  // takes them (not known now: listed, the start asks again)
  const texts = await Promise.all(withApp.map((n) => numberTexts(wenv, acc, n.sid)));
  const numbers = withApp.filter((_, i) => texts[i] === "ok" || texts[i] === null).map((n) => n.number);
  if (!numbers.length) {
    drop();
    return state(`WhatsApp for ${name}`, withApp.length ? withApp.map((n, i) => waTextsProblem(n.number, texts[i])).join(" ") : NO_APP, 409);
  }
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  return html(
    signupHTML({
      nonce,
      company: name,
      numbers,
      number: row?.number,
      displayName: row?.display_name || name,
      cfg: {
        appId: env.META_WA_APP_ID!,
        configId: env.META_WA_CONFIG_ID!,
        solutionId: env.TWILIO_WA_PARTNER_SOLUTION_ID!,
        version: /^v\d{1,3}\.\d$/.test(env.META_API_VERSION || "") ? env.META_API_VERSION! : META_API_VERSION,
        company: companyId,
        ...(open && proof ? { open: proof } : {}),
        start: `${WHATSAPP_PATH}/start`,
        done: `${WHATSAPP_PATH}/done`,
        ttlMs: WA_SIGNUP_TTL_MS
      }
    }),
    200,
    signupHeaders(nonce)
  );
}

// ---------- The pages ----------

const NOTES = `<ul class="can">
<li>In Meta's window you pick or create your own Meta business and WhatsApp account. An agency that is admin of your Meta business can do it for you.</li>
<li>The display name is your business's own name; Meta checks it.</li>
<li>Meta texts a code to the number: it reaches you like any text to it, by email from the company's phone app. Type it in Meta's window, which allows 60 minutes.</li>
</ul>`;

interface SignupCfg {
  appId: string;
  configId: string;
  solutionId: string;
  version: string;
  company: string;
  /** The link's proof from /mcp/latest (whatsappOpenProof), for the two calls */
  open?: string;
  start: string;
  done: string;
  ttlMs: number;
}

/** JSON inside a <script> element: no "</script>" or "<!--" can close it */
const scriptJson = (o: unknown) => JSON.stringify(o).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");

export function signupHTML(v: { nonce: string; company: string; numbers: string[]; number?: string | null; displayName: string; cfg: SignupCfg }): string {
  const n = escapeHtml(v.nonce);
  const pick = v.number && v.numbers.includes(v.number) ? v.number : v.numbers[0];
  return page(
    `WhatsApp for ${v.company}`,
    `<h1>WhatsApp for ${escapeHtml(v.company)}</h1>
${v.numbers.map((x) => `<label style="display:block;margin:0 0 8px"><input type="radio" name="number" value="${escapeHtml(x)}"${x === pick ? " checked" : ""}> ${escapeHtml(x)}</label>`).join("\n")}
<input type="text" id="wa-name" aria-label="Display name" placeholder="Display name" value="${escapeHtml(v.displayName)}" maxlength="100" required>
<button type="button" id="wa-go" disabled>Continue with Facebook</button>
<p id="wa-out" role="status" aria-live="polite"></p>
${NOTES}
<script type="application/json" id="wa-cfg">${scriptJson(v.cfg)}</script>
<script nonce="${n}">${SIGNUP_JS}</script>
<script nonce="${n}" async defer crossorigin="anonymous" src="https://connect.facebook.net/en_US/sdk.js"></script>`
  );
}

/** Meta's Embedded Signup (developers.facebook.com, WhatsApp, Embedded
 *  Signup; Twilio's Tech Provider guide): FB.login with our configuration
 *  and Twilio's Partner Solution; the WABA id from the popup's message */
const SIGNUP_JS = `(function(){
var cfg=JSON.parse(document.getElementById('wa-cfg').textContent);
var out=document.getElementById('wa-out'),go=document.getElementById('wa-go'),nameIn=document.getElementById('wa-name');
var done=false,state=null,waba=null,authCode=null,called=false;
function say(t){out.textContent=t;}
function post(path,o){return fetch(path,{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify(o)}).then(function(r){return r.json();});}
window.fbAsyncInit=function(){FB.init({appId:cfg.appId,autoLogAppEvents:true,xfbml:false,version:cfg.version});go.disabled=false;};
window.addEventListener('message',function(ev){
var host;try{host=new URL(ev.origin).hostname;}catch(e){return;}
if(!/(^|\\.)facebook\\.com$/.test(host))return;
var d;try{d=typeof ev.data==='string'?JSON.parse(ev.data):ev.data;}catch(e){return;}
if(!d||d.type!=='WA_EMBEDDED_SIGNUP')return;
if(d.event==='FINISH'||d.event==='FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING'){waba=String((d.data&&d.data.waba_id)||'');finish();}
else if(d.event==='CANCEL'){say('Stopped'+(d.data&&d.data.current_step?' at '+d.data.current_step:'')+'. Start again with the button.');}
else if(d.event==='ERROR'){say('Meta: '+((d.data&&d.data.error_message)||'an error')+'.');}
});
function finish(){if(done||!state||!waba||!called)return;done=true;go.disabled=true;say('Registering your number with WhatsApp…');
post(cfg.done,{company:cfg.company,open:cfg.open,state:state,waba_id:waba,code:authCode||''}).then(function(j){say(j.ok?j.line:(j.error||'It stopped.'));}).catch(function(){say('No answer. Ask your AI for the WhatsApp status.');});}
go.addEventListener('click',function(){
var picked=document.querySelector('input[name=number]:checked');var name=nameIn.value.trim();
if(!picked){say('Pick a number.');return;}if(name.length<3){say('The display name: your business\\'s own name.');return;}
say('');done=false;state=null;waba=null;called=false;authCode=null;
// Meta's popup first (the click opens it), our state beside it
FB.login(function(r){called=true;authCode=r&&r.authResponse&&r.authResponse.code||null;finish();},{config_id:cfg.configId,response_type:'code',override_default_response_type:true,extras:{setup:{solutionID:cfg.solutionId},sessionInfoVersion:'3'}});
post(cfg.start,{company:cfg.company,open:cfg.open,number:picked.value,name:name}).then(function(j){if(!j.ok){say(j.error||'It stopped.');return;}state=j.state;finish();}).catch(function(){say('No answer. Try again.');});});
setTimeout(function(){if(!done){go.disabled=true;say('This page expired (60 minutes). Open the link again.');}},cfg.ttlMs);
})();`;
