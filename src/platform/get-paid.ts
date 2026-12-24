// "Get paid" on the dashboard (a founder's idea: "one simple button that
// skips all the menus and walks you straight to Stripe setup"). GET
// /get-paid, signed in, for the owner of a company:
// - Stripe's form started and not finished: straight back into it (the
//   onboarding route makes a fresh link, worker.ts).
// - None yet: straight on to Stripe's form, for where they signed up from
//   or the Netherlands (stripeCountryFor), with "change" for the list; a
//   country Stripe doesn't take is refused once they pick it
//   (stripe-countries.ts). The founder's own click is the yes: no card.
//   Alone in the company and no account for all yet, it becomes that one
//   once verified (makeOwnerAccount, with their passkey); with one, nothing
//   to set up ("Stripe once per founder", stripe-owner.ts).
// - Stripe has the details: "Make something to buy", which opens their AI
//   with the message (routines-button.ts LINKS).
// - In a client's name (setupPayments for): theirs to finish, said so.
// Several companies: which one, first. It is the dashboard's step "get
// paid" (founder-step.ts): the Next line's button and the header's are this
// page, never both at once.
import { connectedClients } from "../mcp/mcp-clients";
import { getAccount, type StripeAccountRow } from "../capabilities/payments/stripe-connect";
import { ownerAccountFor, sharedOn, sharedRoute, type OwnerAccountRow } from "../capabilities/payments/stripe-owner";
import { ONBOARDING_MINUTES } from "../capabilities/payments/stripe-tools";
import { feeTextNow } from "../capabilities/payments/fee";
import { STRIPE_SOURCE, countryName, stripeCountryFor, stripeCountryOptions, stripeCountryRefusal } from "../capabilities/payments/stripe-countries";
import { noStripeIn } from "../capabilities/payments/no-stripe";
export { stripeCountryFor };
import { countryLine } from "./pages/get-paid-button";
export { GET_PAID_CSS, GET_PAID_BUTTON, getPaidLines } from "./pages/get-paid-button";
import { GET_PAID_PATH, STEPS } from "./founder-step";
import { nextLine, ROUTINES_LINE, ROUTINES_SCRIPT, type RoutinesButton } from "./pages/routines-button";
import type { Brand } from "./brand";
import { escapeHtml, type Env } from "./types";
import { companyDo } from "./company-region";
import { PASSKEY_HERE_SCRIPT } from "./passkey-client";

export { GET_PAID_PATH };

interface Owned {
  id: string;
  name: string | null;
  slug: string;
}

/** Only its owner was ever in it (no member, no accepted invite): what
 *  "Stripe once per founder" needs (stripe-owner.ts; unreadable: not alone) */
export async function aloneIn(env: Pick<Env, "DB" | "COMPANY_DO">, companyId: string, now = Date.now()): Promise<boolean> {
  // The MCP's rule (onlyItsOwner: members, accepted invites, an agent's
  // trial, a previous owner), from the company's own object; and nobody
  // invited now (they'd join a company selling through someone's account)
  const stub = companyDo(env, companyId) as unknown as { onlyItsOwner(): Promise<boolean> };
  const [only, open] = await Promise.all([
    stub.onlyItsOwner().catch(() => false),
    env.DB.prepare(`SELECT 1 AS x FROM company_invite WHERE company_id = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ? LIMIT 1`).bind(companyId, now).first().catch(() => ({ x: 1 }))
  ]);
  return only && !open;
}

/** "Stripe once per founder" (stripe-owner.ts): the company sells through
 *  its owner's own Stripe account, or can, with nothing to set up (shared,
 *  only its owner ever in it, no account of its own). Then no second
 *  account by accident: it would take its live payments over. */
export async function sellsThroughOwner(env: Pick<Env, "DB" | "SHARED_STRIPE" | "COMPANY_DO">, companyId: string): Promise<OwnerAccountRow | null> {
  return (await sharedRoute(env, companyId, () => aloneIn(env, companyId)))?.account ?? null;
}
/** The dashboard: Get paid's form would be the founder's Stripe for all
 *  companies they run alone (shared on, no account for all yet, and nobody
 *  else in any company they own: D1 only, no company object asked) */
export async function formIsForAll(env: Pick<Env, "DB" | "SHARED_STRIPE">, userId: string, companyIds: string[]): Promise<boolean> {
  if (!companyIds.length || !companyIds.every((id) => sharedOn(env, id))) return false;
  const r = await env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM stripe_owner_account WHERE user_id = ?1) AS owner, (SELECT COUNT(*) FROM company_member m JOIN "company" c ON c.id = m.company_id WHERE c.user_id = ?1) AS others`
  )
    .bind(userId)
    .first<{ owner: number; others: number }>()
    .catch(() => null);
  return !!r && !r.owner && !r.others;
}
export const OWNER_ACCOUNT_REFUSAL = "This company takes payments through your own Stripe account. For an account of its own, ask your AI (setupPayments with own).";
/** POST {company, seller}: this company's verified account becomes the founder's for all their solo companies (worker.ts) */
export const GET_PAID_OWNER_API = "/api/get-paid/owner";

/** In a client's name (setupPayments for), started or verified */
const forClient = (a: StripeAccountRow | null): string | null => a?.onboarded_by_email || a?.onboarding_for_email || a?.created_for_email || null;

export type GetPaid =
  | { redirect: string }
  | { body: string; scripts: string[] };

/** What /get-paid shows (or where it sends them) */
export async function getPaid(env: Env, o: { userId: string; name?: string | null; url: URL; brand: Brand; routines: RoutinesButton; /** This visit's country (countryOf) */ requestCountry?: string | null }): Promise<GetPaid> {
  const { results } = await env.DB.prepare(`SELECT c.id, c.name, c.slug FROM "company" c WHERE c.user_id = ? ORDER BY c.created_at`).bind(o.userId).all<Owned>();
  const owned = results ?? [];
  const head = `<h1>Get paid</h1>${ROUTINES_LINE}`;
  // No company of their own: that first, in their AI
  if (!owned.length) return { body: `${head}${nextLine(STEPS.company, o.routines, o.brand)}`, scripts: [ROUTINES_SCRIPT] };
  const accounts = new Map(await Promise.all(owned.map(async (c) => [c.id, await getAccount(env.DB, c.id, "live").catch(() => null)] as const)));
  const asked = o.url.searchParams.get("company");
  const unfinished = owned.filter((c) => { const a = accounts.get(c.id); return a && !a.details_submitted && !a.charges_enabled && !forClient(a); });
  const pick = asked ? owned.find((c) => c.id === asked) : owned.length === 1 ? owned[0] : unfinished.length === 1 ? unfinished[0] : undefined;
  if (asked && !pick) return { redirect: GET_PAID_PATH };
  if (!pick) {
    const row = (c: Owned) => {
      const a = accounts.get(c.id) ?? null;
      const state = a?.charges_enabled ? "takes payments" : a?.details_submitted ? "Stripe checks the details" : forClient(a) ? "in your client's name" : a ? "Stripe's form not finished" : "";
      return `<li><a class="name" href="${GET_PAID_PATH}?company=${encodeURIComponent(c.id)}${o.url.searchParams.get("pick") === "1" ? "&pick=1" : ""}">${escapeHtml(c.name || c.slug)}</a><span class="end">${state}</span></li>`;
    };
    return { body: `${head}<p class="muted">Which company?</p><div class="card"><ul class="rows">${owned.map(row).join("")}</ul></div>`, scripts: [] };
  }
  const a = accounts.get(pick.id) ?? null;
  const name = escapeHtml(pick.name || pick.slug);
  const onboard = `/api/company/${encodeURIComponent(pick.id)}/stripe/onboard`;
  const make = nextLine(STEPS.offer, o.routines, o.brand);
  // Through the founder's own Stripe account: nothing to set up, never a second form
  const owner = !a ? await sellsThroughOwner(env, pick.id) : null;
  if (owner) {
    const paused = owner.charges_enabled ? "" : " Stripe paused it: it may need details (connect.stripe.com/express_login).";
    return { body: `${head}<p><b>${name}</b> takes payments through your own Stripe account (sold by ${escapeHtml(owner.seller)}), with nothing to set up.${paused}</p>${make}`, scripts: [ROUTINES_SCRIPT] };
  }
  const client = forClient(a);
  if (client && !a?.charges_enabled) {
    return { body: `${head}<p><b>${name}</b>: payments are being set up in your client's name (${escapeHtml(client)}). Stripe's form is theirs to finish; your AI can send it to them again.</p>`, scripts: [] };
  }
  // Which form this is: the founder's Stripe for every company they run alone, or this company's own
  const shares = sharedOn(env, pick.id);
  const alone = await aloneIn(env, pick.id);
  const hasOwner = shares && alone ? !!(await ownerAccountFor(env.DB, pick.id)) : true;
  const whose = !shares ? "" : alone && !hasOwner ? "This is your Stripe for all companies you run alone." : alone ? `This form is for ${name} only (it has an account of its own).` : `This form is for ${name} only (more people work in it).`;
  if (a?.charges_enabled) {
    // Verified, alone, no account for all yet: it can become that one (makeOwnerAccount)
    const offer = shares && alone && !hasOwner && !client ? ownerOffer(pick.id, o.name ?? null) : "";
    return { body: `${head}<p><b>${name}</b> can take payments.</p>${offer}${make}`, scripts: [ROUTINES_SCRIPT, offer ? OWNER_SCRIPT : ""].filter(Boolean) };
  }
  if (a?.details_submitted) return { body: `${head}<p><b>${name}</b>: Stripe has your details and checks them, usually within minutes. Meanwhile you can make what people buy.</p>${make}`, scripts: [ROUTINES_SCRIPT] };
  // Started, not finished: back into it, unless it just failed to open
  if (a) {
    if (o.url.searchParams.get("payments") !== "error") return { redirect: onboard };
    return { body: `${head}<p><b>${name}</b>: Stripe's form didn't open just now.</p><p><a class="cta" href="${onboard}">Try again</a></p>`, scripts: [] };
  }
  // None yet: straight on to Stripe's form (the page only says "Opening
  // Stripe's form" and sends the click it would have), for the country of
  // stripeCountryFor; "change" (?pick=1), or a guess Stripe doesn't take,
  // shows the list, and only their own pick is refused
  const pc = await stripeCountryFor(env.DB, o.userId, o.requestCountry);
  const picking = o.url.searchParams.get("pick") === "1" || !pc.taken;
  // By itself only for a country of theirs we keep; a guess waits for their click
  const options = stripeCountryOptions();
  const opt = (cc: string, label: string, sel: boolean, no?: string | null) => `<option value="${cc}"${sel ? " selected" : ""}${no ? ` data-no="${escapeHtml(no)}"` : ""}>${escapeHtml(label)}</option>`;
  const other = `Stripe takes businesses only in the countries in this list (${STRIPE_SOURCE}).`;
  const select =
    (pc.taken ? "" : opt("", "Choose…", true, " ") + opt(pc.country, countryName(pc.country), false, stripeCountryRefusal(pc.country))) +
    options.map(([cc, label]) => opt(cc, label, pc.taken && cc === pc.country)).join("") +
    opt("other", "Another country", false, other);
  const fee = feeTextNow(env);
  const pickHref = `${GET_PAID_PATH}?company=${encodeURIComponent(pick.id)}&pick=1`;
  const country = picking
    ? `<label>Where you live, or where your business is registered<select name="country" id="gpc">${select}</select><small>Payouts go to a bank account in that country.</small></label>`
    : `<input type="hidden" name="country" id="gpc" value="${pc.country}">${countryLine(pc, pickHref)}`;
  const go = !picking && pc.source === "stored";
  const body = `${head}<p><b>${name}</b>: Stripe needs a few details once, about ${ONBOARDING_MINUTES} minutes: your name, date of birth, address, phone, bank account and what you sell. Our fee is ${escapeHtml(fee)}; the rest goes to your bank.</p>${whose ? `\n<p class="gpw"><b>${whose}</b></p>` : ""}
<form class="gpf" id="gpf" data-to="${onboard}"${go ? ' data-go="1"' : ""}>${country}
<p class="no" id="gpn" hidden></p><button class="cta" type="submit" id="gpb"${pc.taken ? "" : " disabled"}>${go ? "Opening Stripe's form…" : "Open Stripe's form"}</button></form>`;
  // Stripe takes no businesses where they signed up from: the other way to take orders, under the list
  if (noStripeIn(pc.country)) return { body: `${body}${nextLine(STEPS.order, o.routines, o.brand)}`, scripts: [GET_PAID_SCRIPT, ROUTINES_SCRIPT] };
  return { body, scripts: [GET_PAID_SCRIPT] };
}

/** "Use it for all companies you run alone": the seller's name (what
 *  customers see), then their passkey (worker.ts GET_PAID_OWNER_API) */
function ownerOffer(companyId: string, name: string | null): string {
  return `<form class="gpf" id="gpo" data-company="${escapeHtml(companyId)}"><p><b>Use this Stripe account for all companies you run alone?</b> Then the next ones need no form: they take payments through it, each marked with its own name. Before someone joins one, it gets its own account. With your passkey.</p>
<label>The name customers buy from: yours, or your company's registered name<input name="seller" id="gps" value="${escapeHtml(name || "")}" maxlength="80" required></label>
<p class="no" id="gpe" hidden></p><button class="cta sec" type="submit">Use it for all my companies</button></form>`;
}

// The passkey in place (passkey-client.ts), once; else the verify page as before
const OWNER_SCRIPT = `${PASSKEY_HERE_SCRIPT}
(function () {
  var f = document.getElementById('gpo'), e = document.getElementById('gpe');
  if (!f) return;
  f.addEventListener('submit', function (ev) {
    ev.preventDefault();
    var b = f.querySelector('button'); b.disabled = true;
    var send = function (retried) {
      return fetch('${GET_PAID_OWNER_API}', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ company: f.getAttribute('data-company'), seller: document.getElementById('gps').value }) })
        .then(function (r) { return r.json(); })
        .then(function (j) {
          if (j && j.ok) { location.reload(); return; }
          if (j && j.verify) { if (retried) { location.href = j.verify; return; } return passkeyHere(j.purpose).then(function () { return send(true); }, function () { location.href = j.verify; }); }
          throw new Error(j && j.error || 'Try again.');
        });
    };
    send(false).catch(function (err) { e.textContent = String(err && err.message || err); e.hidden = false; b.disabled = false; });
  });
})();`;

const GET_PAID_SCRIPT = `(function () {
  var f = document.getElementById('gpf'), c = document.getElementById('gpc'), n = document.getElementById('gpn'), b = document.getElementById('gpb');
  if (!f) return;
  function check() {
    var o = c.options[c.selectedIndex], no = o && o.getAttribute('data-no');
    n.textContent = no && no.trim() ? no : ''; n.hidden = !(no && no.trim()); b.disabled = !!no;
  }
  if (c.options) c.addEventListener('change', check);
  function send() {
    b.disabled = true; b.textContent = "Opening Stripe's form…";
    fetch(f.getAttribute('data-to'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ country: c.value }) })
      .then(function (r) { return r.json(); })
      .then(function (j) { if (j && j.url) { location.href = j.url; return; } throw new Error(j && j.error || 'Stripe did not answer'); })
      .catch(function (err) { n.textContent = String(err && err.message || err); n.hidden = false; b.disabled = false; b.textContent = "Open Stripe's form"; });
  }
  f.addEventListener('submit', function (e) { e.preventDefault(); if (!b.disabled) send(); });
  // The country is known: straight on, as their click on Get paid
  if (f.getAttribute('data-go')) send();
})();`;
