// "Get paid" on the dashboard (a founder's idea: "one simple button that
// skips all the menus and walks you straight to Stripe setup"). GET
// /get-paid, signed in, for the owner of a company:
// - Stripe's form started and not finished: straight back into it (the
//   onboarding route makes a fresh link, worker.ts).
// - None yet: the country (theirs from sign-in first, stripe-countries.ts),
//   said plainly when Stripe doesn't take it, then Stripe's form at once
//   (the same POST the route had; the founder's own click is the yes, so no
//   card waits in listApprovals).
// - Stripe has the details: "Make something to buy", which opens their AI
//   with the message (routines-button.ts LINKS).
// - In a client's name (setupPayments for): theirs to finish, said so.
// Several companies: which one, first. It is the dashboard's step "get
// paid" (founder-step.ts): the Next line's button and the header's are this
// page, never both at once.
import { connectedClients } from "../mcp/mcp-clients";
import { getAccount, type StripeAccountRow } from "../capabilities/payments/stripe-connect";
import { ONBOARDING_MINUTES } from "../capabilities/payments/stripe-tools";
import { feeTextNow } from "../capabilities/payments/fee";
import { STRIPE_SOURCE, countryName, stripeCountryOptions, stripeCountryRefusal, stripeTakes } from "../capabilities/payments/stripe-countries";
export { GET_PAID_CSS, getPaidButton, notInStripe } from "./pages/get-paid-button";
import { GET_PAID_PATH, STEPS } from "./founder-step";
import { nextLine, ROUTINES_LINE, ROUTINES_SCRIPT, type RoutinesButton } from "./pages/routines-button";
import type { Brand } from "./brand";
import { escapeHtml, type Env } from "./types";

export { GET_PAID_PATH };

interface Owned {
  id: string;
  name: string | null;
  slug: string;
}

/** The founder's country (founder-country.ts), null: not known */
export async function founderCountry(db: D1Database, userId: string): Promise<string | null> {
  const r = await db.prepare(`SELECT country FROM "user" WHERE id = ?`).bind(userId).first<{ country: string | null }>().catch(() => null);
  return r?.country && /^[A-Z]{2}$/.test(r.country) ? r.country : null;
}

/** In a client's name (setupPayments for), started or verified */
const forClient = (a: StripeAccountRow | null): string | null => a?.onboarded_by_email || a?.onboarding_for_email || a?.created_for_email || null;

export type GetPaid =
  | { redirect: string }
  | { body: string; scripts: string[] };

/** What /get-paid shows (or where it sends them) */
export async function getPaid(env: Env, o: { userId: string; url: URL; brand: Brand; routines: RoutinesButton }): Promise<GetPaid> {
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
      return `<li><a class="name" href="${GET_PAID_PATH}?company=${encodeURIComponent(c.id)}">${escapeHtml(c.name || c.slug)}</a><span class="end">${state}</span></li>`;
    };
    return { body: `${head}<p class="muted">Which company?</p><div class="card"><ul class="rows">${owned.map(row).join("")}</ul></div>`, scripts: [] };
  }
  const a = accounts.get(pick.id) ?? null;
  const name = escapeHtml(pick.name || pick.slug);
  const onboard = `/api/company/${encodeURIComponent(pick.id)}/stripe/onboard`;
  const make = nextLine(STEPS.offer, o.routines, o.brand);
  const client = forClient(a);
  if (client && !a?.charges_enabled) {
    return { body: `${head}<p><b>${name}</b>: payments are being set up in your client's name (${escapeHtml(client)}). Stripe's form is theirs to finish; your AI can send it to them again.</p>`, scripts: [] };
  }
  if (a?.charges_enabled) return { body: `${head}<p><b>${name}</b> can take payments.</p>${make}`, scripts: [ROUTINES_SCRIPT] };
  if (a?.details_submitted) return { body: `${head}<p><b>${name}</b>: Stripe has your details and checks them, usually within minutes. Meanwhile you can make what people buy.</p>${make}`, scripts: [ROUTINES_SCRIPT] };
  // Started, not finished: back into it, unless it just failed to open
  if (a) {
    if (o.url.searchParams.get("payments") !== "error") return { redirect: onboard };
    return { body: `${head}<p><b>${name}</b>: Stripe's form didn't open just now.</p><p><a class="cta" href="${onboard}">Try again</a></p>`, scripts: [] };
  }
  // None yet: the country, then Stripe's form
  const mine = await founderCountry(env.DB, o.userId);
  const options = stripeCountryOptions();
  const theirsOff = mine && !stripeTakes(mine) ? mine : null;
  const opt = (code: string, label: string, sel: boolean, no?: string | null) => `<option value="${code}"${sel ? " selected" : ""}${no ? ` data-no="${escapeHtml(no)}"` : ""}>${escapeHtml(label)}</option>`;
  const other = `Stripe takes businesses only in the countries in this list (${STRIPE_SOURCE}).`;
  const select =
    (theirsOff ? opt(theirsOff, countryName(theirsOff), true, stripeCountryRefusal(theirsOff)) : mine ? "" : opt("", "Choose…", true, " ")) +
    options.map(([code, label]) => opt(code, label, code === mine)).join("") +
    opt("other", "Another country", false, other);
  const first = theirsOff ? stripeCountryRefusal(theirsOff) : null;
  const fee = feeTextNow(env);
  const body = `${head}<p><b>${name}</b>: Stripe needs a few details once, about ${ONBOARDING_MINUTES} minutes: your name, date of birth, address, phone, bank account and what you sell. Our fee is ${escapeHtml(fee)}; the rest goes to your bank.</p>
<form class="gpf" id="gpf" data-to="${onboard}"><label>Where the business is (can't change later)<select name="country" id="gpc">${select}</select></label>
<p class="no" id="gpn"${first ? "" : " hidden"}>${escapeHtml(first || "")}</p><button class="cta" type="submit" id="gpb"${first || !mine ? " disabled" : ""}>Open Stripe's form</button></form>`;
  return { body, scripts: [GET_PAID_SCRIPT] };
}

const GET_PAID_SCRIPT = `(function () {
  var f = document.getElementById('gpf'), c = document.getElementById('gpc'), n = document.getElementById('gpn'), b = document.getElementById('gpb');
  if (!f) return;
  function check() {
    var o = c.options[c.selectedIndex], no = o && o.getAttribute('data-no');
    n.textContent = no && no.trim() ? no : ''; n.hidden = !(no && no.trim()); b.disabled = !!no;
  }
  c.addEventListener('change', check);
  f.addEventListener('submit', function (e) {
    e.preventDefault();
    if (b.disabled) return;
    b.disabled = true; b.textContent = 'Opening Stripe…';
    fetch(f.getAttribute('data-to'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ country: c.value }) })
      .then(function (r) { return r.json(); })
      .then(function (j) { if (j && j.url) { location.href = j.url; return; } throw new Error(j && j.error || 'Stripe did not answer'); })
      .catch(function (err) { n.textContent = String(err && err.message || err); n.hidden = false; b.disabled = false; b.textContent = "Open Stripe's form"; });
  });
})();`;
