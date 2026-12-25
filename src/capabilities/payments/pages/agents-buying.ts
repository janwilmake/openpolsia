// AGENTS_BUYING_PATH (agent-mandate.ts): the person's own Agents buying,
// signed in as them. GET, the link of useApp's first 402 (?via=app): on to
// its card on /account (account-pages.ts agentsBuyingCard). POST, from that
// card (same-origin: worker.ts isCrossSiteWrite covers /account/): op on
// (eur) gives the mandate on the saved card; op change (eur, the slider let
// go) changes the most of one that is on for that card, never for a card
// saved since; op off turns it off at once. Then back to the card with a
// fixed code (AGENTS_SAYS), or that as JSON for the card's own script.
import type { Env } from "../../../platform/types";
import { brandOfHost } from "../../../platform/brand";
import { AGENTS_SAYS } from "../../../platform/pages/account-pages";
import { signInRedirect } from "../../../platform/sign-in";
import type { Auth } from "../../../platform/auth";
import { buyingCard, covers } from "../agent-payer";
import { AGENTS_BUYING_PATH, MANDATE, grantMandate, mandateMissing, mandateRecord, mandateText, revokeMandate } from "../agent-mandate";

type Code = keyof typeof AGENTS_SAYS;
const STATUS: Partial<Record<Code, number>> = { card: 400, changed: 409, amount: 400, retry: 409, soon: 503, unknown: 400 };

export async function handleAgentsBuying(request: Request, env: Env, url: URL, auth: Auth, now = Date.now()): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD" && request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const asJson = (request.headers.get("accept") || "").includes("application/json");
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    if (asJson) return Response.json({ error: "You are signed out: load this page again." }, { status: 401, headers: { "Cache-Control": "no-store" } });
    return signInRedirect(request, AGENTS_BUYING_PATH + (request.method === "POST" ? "" : url.search));
  }
  const f = request.method === "POST" ? await request.formData().catch(() => null) : null;
  const app = (request.method === "POST" ? f?.get("via") : url.searchParams.get("via")) === "app";
  const back = (code: Code | null) => {
    if (asJson && code) return Response.json(STATUS[code] ? { error: AGENTS_SAYS[code] } : { ok: true }, { status: STATUS[code] ?? 200, headers: { "Cache-Control": "no-store" } });
    const q = new URLSearchParams({ ...(code ? { agents: code } : {}), ...(app ? { via: "app" } : {}) }).toString();
    return new Response(null, { status: 303, headers: { Location: `/account${q ? "?" + q : ""}#agents-buying`, "Cache-Control": "no-store" } });
  };
  if (request.method !== "POST") return back(null);
  const db = env.DB;
  const userId = session.user.id;
  const op = String(f?.get("op") || "");
  try {
    if (op === "off") {
      await revokeMandate(db, userId, now);
      return back("off");
    }
    if (op !== "on" && op !== "change") return back("unknown");
    const eur = Number(String(f?.get("eur") ?? "").trim() || NaN);
    if (!Number.isInteger(eur) || eur * 100 < MANDATE.minCents || eur * 100 > MANDATE.maxCents) return back("amount");
    const card = await buyingCard(db, userId);
    if (!card) return back("card");
    if (op === "change" && !covers(await mandateRecord(db, userId), card)) return back("changed");
    const ok = await grantMandate(db, { userId, cents: eur * 100, text: mandateText(brandOfHost(url.hostname), eur * 100), page: app ? "link" : "account", at: now, customer: card.customer, paymentMethod: card.pm, card: card.label });
    return back(ok ? "on" : "retry");
  } catch (e) {
    // Before migration 0203: a clear answer, nothing changed
    if (mandateMissing(e)) return back("soon");
    throw e;
  }
}
