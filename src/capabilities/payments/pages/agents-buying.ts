// AGENTS_BUYING_PATH (agent-mandate.ts): the person's own Agents buying,
// signed in as them. The link of useApp's first 402 (?via=app) and
// /account's "change" / "turn on": the same line as the box at the card
// moment, its monthly most a field in it, and a button; turned on, also
// Turn off. POST (same-origin: worker.ts isCrossSiteWrite covers
// /account/): op on (eur) gives the mandate on the saved card, op off
// turns it off at once. The billing page's look (no script).
import { escapeHtml, type Env } from "../../../platform/types";
import { brandOfHost, type Brand } from "../../../platform/brand";
import { signInRedirect } from "../../../platform/sign-in";
import type { Auth } from "../../../platform/auth";
import { BILLING_PAGE_HEADERS, shell } from "./billing";
import { AGENTS_BUYING_PATH, MANDATE, eurText, grantMandate, mandateMissing, mandateOn, mandateRecord, mandateSpent, mandateText, revokeMandate, type Mandate } from "../agent-mandate";

export interface AgentsBuyingPageView {
  email: string;
  mandate: Mandate | null;
  /** The saved card (label), null: none */
  card: string | null;
  /** Its Stripe id (a mandate for another card pays nothing) */
  cardId?: string | null;
  spent: { name: string; eurCents: number }[];
  /** From useApp's 402 link */
  viaApp: boolean;
  done?: "on" | "off" | null;
  problem?: string | null;
}

export function agentsBuyingPageHTML(v: AgentsBuyingPageView, brand: Brand): string {
  const on = mandateOn(v.mandate);
  // On, and for the saved card: what pays (agent-mandate.ts agentPayer)
  const paying = on && !!v.cardId && v.mandate!.paymentMethod === v.cardId;
  const cents = on ? v.mandate!.monthMaxCents : MANDATE.defaultCents;
  // The line as stored, its amount a field (whole euros)
  const [before, after] = mandateText(brand, cents).split(`€${eurText(cents)}`);
  const field = `€<input aria-label="A month at most (EUR)" name="eur" type="number" min="1" max="${MANDATE.maxCents / 100}" step="1" required value="${Math.round(cents / 100)}" class="eur">`;
  const state = on
    ? `<p class="muted">On since ${escapeHtml(v.mandate!.consentedAt.slice(0, 10))}, up to €${escapeHtml(eurText(v.mandate!.monthMaxCents))} a month${v.mandate!.card ? `, ${escapeHtml(v.mandate!.card)}` : ""}.</p>`
    : v.card
      ? `<p class="muted">Off. Card: ${escapeHtml(v.card)}.</p>`
      : `<p class="muted">Off. It needs a saved card: <a href="/billing">add one on Billing</a> (and tick the box there).</p>`;
  const changedCard = on && !paying ? `<p class="msg warn">${v.card ? `Your saved card changed (${escapeHtml(v.card)}): allow again to use it.` : "No saved card: nothing is bought until you save one on Billing and allow again."}</p>` : "";
  const spent = v.spent.length ? `<table>${v.spent.map((s) => `<tr><td>${escapeHtml(s.name)}</td><td>€${escapeHtml(eurText(s.eurCents))}</td></tr>`).join("")}</table>` : `<p class="muted">Nothing this month.</p>`;
  // (the state as it is now, not as the link says)
  const done = v.done === "on" && paying ? `<p class="msg">Agents buying is on, up to €${escapeHtml(eurText(v.mandate!.monthMaxCents))} a month. Your AI can try again.</p>` : v.done === "off" && !on ? `<p class="msg">Agents buying is off.</p>` : "";
  const problem = v.problem ? `<p class="msg warn">${escapeHtml(v.problem)}</p>` : "";
  const body = `<div class="head"><h1>Agents buying</h1></div>
${done}${problem}${changedCard}
<section class="card">
<form method="post" action="${AGENTS_BUYING_PATH}"><input type="hidden" name="op" value="on"><input type="hidden" name="via" value="${v.viaApp ? "app" : "account"}">
<p>${escapeHtml(before)}${field}${escapeHtml(after ?? "")}</p>
${state}
<div class="row"><button type="submit" class="pri"${v.card ? "" : " disabled"}>${on ? "Save" : "Allow"}</button>${on ? `<button type="submit" name="op" value="off" class="sec" formnovalidate>Turn off</button>` : ""}</div>
</form>
<p class="note">For every company you pay for. Each top-up is about €5, paid to the app's company.</p>
</section>
<section class="card"><h3>This month</h3>${spent}</section>`;
  return shell(`Agents buying — ${brand.name}`, body, brand, `<a href="/account">Account</a>`, v.email);
}

const page = (html: string, status = 200) => new Response(html, { status, headers: BILLING_PAGE_HEADERS });

/** GET the page, POST on or off (signed in, the person's own) */
export async function handleAgentsBuying(request: Request, env: Env, url: URL, auth: Auth, now = Date.now()): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD" && request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    if (request.method === "POST") return page(shell("Signed out", `<h1>Signed out</h1><p class="muted">Sign in, then open the link again.</p>`, null), 401);
    return signInRedirect(request, AGENTS_BUYING_PATH + url.search);
  }
  const db = env.DB;
  const userId = session.user.id;
  const brand = brandOfHost(url.hostname);
  const card = () =>
    db
      .prepare(`SELECT w.payment_method_id AS pm, w.card_label AS label, b.stripe_customer_id AS customer FROM wallet w JOIN user_billing b ON b.user_id = w.user_id WHERE w.user_id = ?`)
      .bind(userId)
      .first<{ pm: string | null; label: string | null; customer: string | null }>();
  const view = async (o: { done?: "on" | "off" | null; problem?: string | null; viaApp: boolean }, status = 200) => {
    const [mandate, c, spent] = await Promise.all([mandateRecord(db, userId), card(), mandateSpent(db, userId, now)]);
    return page(agentsBuyingPageHTML({ email: session.user.email, mandate, card: c?.pm ? c.label || "card" : null, cardId: c?.pm ?? null, spent, ...o }, brand), status);
  };
  if (request.method !== "POST") {
    const done = url.searchParams.get("done");
    return view({ done: done === "on" || done === "off" ? done : null, viaApp: url.searchParams.get("via") === "app" });
  }
  const f = await request.formData().catch(() => null);
  const via = String(f?.get("via") || "") === "app";
  const back = (done: "on" | "off") => new Response(null, { status: 303, headers: { Location: `${AGENTS_BUYING_PATH}?done=${done}${via ? "&via=app" : ""}`, "Cache-Control": "no-store" } });
  const op = String(f?.getAll("op").pop() || "");
  // Before migration 0203: a clear answer, nothing changed
  const notYet = (e: unknown) => {
    if (!mandateMissing(e)) throw e;
    return view({ problem: "Agents buying isn't available yet. Nothing changed.", viaApp: via }, 503);
  };
  if (op === "off") {
    try {
      await revokeMandate(db, userId, now);
    } catch (e) {
      return notYet(e);
    }
    // (/account's "turn off": back there)
    if (f?.get("back") === "account") return new Response(null, { status: 303, headers: { Location: "/account#agents-buying", "Cache-Control": "no-store" } });
    return back("off");
  }
  if (op !== "on") return view({ problem: "Unknown action. Nothing changed.", viaApp: via }, 400);
  const eur = Number(String(f?.get("eur") ?? "").trim());
  if (!Number.isInteger(eur) || eur < 1 || eur * 100 > MANDATE.maxCents) return view({ problem: `A whole amount from €1 to €${MANDATE.maxCents / 100}.`, viaApp: via }, 400);
  const c = await card();
  if (!c?.pm || !c.customer) return view({ problem: "Save a card first on Billing: the top-ups are paid with it.", viaApp: via }, 400);
  let ok: boolean;
  try {
    ok = await grantMandate(db, { userId, cents: eur * 100, text: mandateText(brand, eur * 100), page: via ? "link" : "account", at: now, customer: c.customer, paymentMethod: c.pm, card: c.label });
  } catch (e) {
    return notYet(e);
  }
  if (!ok) return view({ problem: "Not saved: try again in a moment.", viaApp: via }, 409);
  return back("on");
}
