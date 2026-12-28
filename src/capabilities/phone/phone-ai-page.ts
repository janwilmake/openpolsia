// The page where a company's owner turns AI on the phone on or off
// (phone-ai-optin.ts), on the brand's site:
//
//   GET  /phone/ai?company=<id|slug>   what they agree to and the price, or
//                        that it is on since when
//   POST ... decision=approve, seen    on: with their passkey, for this company
//                        alone, and only to the text that was on the page
//   POST ... decision=off              off, at once
//
// Their AI gives the link (phoneStatus) and can't do it for them: it needs
// the owner's session and passkey, from this page.
import { readCapped } from "../../mcp/mcp-secret";
import { FORM_COLORS, FORM_CSS } from "../../mcp/pages/form-page";
import { SECRET_PAGE_HEADERS, page, secretStateHTML } from "../../mcp/pages/mcp-secret";
import type { Auth } from "../../platform/auth";
import { sha256Hex } from "../../platform/encode";
import { companyWithRole } from "../../platform/members";
import { signInRedirect } from "../../platform/sign-in";
import { forPhoneAi, stepupGate, useStepup, verifyHref, withPageScript } from "../../platform/stepup";
import { escapeHtml, type Env } from "../../platform/types";
import { MICROS } from "../payments/wallet";
import { PHONE_MARKUP_BPS, priceMicros } from "./phone";
import { AI_PRICE } from "./phone-ai";
import { phoneAiYes } from "./phone-ai-gate";
import { PHONE_AI_PATH, phoneAiOffered, setPhoneAi } from "./phone-ai-optin";
import { companyOf, sameOrigin } from "./whatsapp-signup";

const html = (body: string, status = 200) => new Response(body, { status, headers: SECRET_PAGE_HEADERS });
const state = (title: string, line: string, status: number) => html(secretStateHTML(title, line), status);

const minute = `$${(priceMicros(AI_PRICE.voiceMinute) / MICROS).toFixed(3)}`;
/** What they agree to: a heading and its text each. Kept word for word with
 *  the yes. Changed: a yes given to the old text stands (it says what it said) */
export const PHONE_AI_TEXT: readonly (readonly [string, string])[] = [
  ["OpenAI may process this company's calls.", "You agree that we use OpenAI as our sub-processor for this company's phone from now on, without the 30 days' notice in section 5 of our data processing agreement."],
  ["What OpenAI gets.", "The sound of the calls an AI answers or makes, what is said in them, and what your phone app tells the AI. Our contract is with OpenAI Ireland Ltd.; the data is also processed outside the EU, in the US. OpenAI doesn't train its models with it. OpenAI may keep it for a while. Logs to look into abuse it keeps generally up to 30 days, it says, with exceptions, so it can be longer."],
  ["You answer for the calls.", "You make sure that the AI says it is an AI, that your privacy text names OpenAI, that people agreed to a call by an AI and to a recording where the law asks for that, and that calls follow the rules of the country you call: hours, do-not-call lists, sales calls. Don't use it for calls about health or other sensitive data. Do you run this phone for a client? Get the client's permission for OpenAI first. Section 7 of our terms says more."],
  ["What it costs.", `${minute} for each minute an AI is on a call, plus what it uses to look things up and take messages: about 6 cents a minute together. That is OpenAI's price + ${PHONE_MARKUP_BPS / 100}%, from your wallet, on top of the call itself. It counts for the phone's daily cap.`]
];
export const PHONE_AI_AGREED = PHONE_AI_TEXT.map(([h, t]) => `${h} ${t}`).join("\n");

const LINKS: readonly (readonly [string, string])[] = [
  ["section 5 of our data processing agreement", "/dpa"],
  ["Section 7 of our terms", "/terms#phone-ai"]
];
const textHTML = () =>
  PHONE_AI_TEXT.map(([h, t]) => `<p><b>${escapeHtml(h)}</b> ${LINKS.reduce((s, [words, href]) => s.replace(words, `<a href="${href}" target="_blank">${words}</a>`), escapeHtml(t))}</p>`).join("");
const form = (title: string, body: string) => page(title, `<style>${FORM_COLORS}${FORM_CSS}</style><div class="form"><h1>${escapeHtml(title)}</h1>${body}</div>`);

/** /phone/ai; null: not ours. */
export async function handlePhoneAiPage(request: Request, env: Env, url: URL, auth: Auth, now = Date.now()): Promise<Response | null> {
  if (url.pathname !== PHONE_AI_PATH) return null;
  const no = (r: Response) => {
    request.body?.cancel().catch(() => {});
    return r;
  };
  const get = request.method === "GET" || request.method === "HEAD";
  if (!get && request.method !== "POST") return no(new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } }));
  if (!get && !sameOrigin(request, url)) return no(state("Not allowed", "Open the link again and click there.", 403));
  const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
  if (!session) {
    if (get && request.headers.get("sec-fetch-mode") === "navigate") return signInRedirect(request, url.pathname + url.search);
    return no(state("Sign in", "Sign in as the company's owner, then open this link again.", 401));
  }
  const user = session.user;
  const companyId = await companyOf(env.DB, url.searchParams.get("company"));
  const co = companyId ? await companyWithRole<{ name: string }>(env.DB, companyId, user.id, "owner", "c.name") : null;
  if (!companyId || !co) return no(state("Not your company", "Only the company's owner turns this on or off. Signed in with another account? Sign out and in again.", 403));
  const title = `AI on the phone of ${co.name}`;
  const here = `${PHONE_AI_PATH}?company=${encodeURIComponent(companyId)}`;
  const back = (to: string) => new Response(null, { status: 303, headers: { Location: to, "Cache-Control": "no-store" } });
  const seen = await sha256Hex(PHONE_AI_AGREED);
  const only = forPhoneAi(companyId);

  const show = async (top = "", status = 200): Promise<Response> => {
    const note = top ? `<p role="alert"><b>${escapeHtml(top)}</b></p>` : "";
    const yes = await phoneAiYes(env.DB, companyId);
    if (yes) {
      const when = `${yes.at.slice(0, 10)} at ${yes.at.slice(11, 16)} UTC`;
      return html(
        form(
          title,
          `<p class="lead">It is on. You turned it on on ${when}.</p>${note}<section><p>When it answers and what it says, you decide with your AI. Ask it: “let an AI answer our phone”.</p>
<form method="post" action="${here}"><button name="decision" value="off">Turn it off</button></form>
<p class="note after">Off works at once: no new call gets an AI. A call an AI has at that moment goes on to its end. Calls then ring your phone or go to voicemail.</p></section>
<section><h2>What you agreed to</h2>${yes.agreed.split("\n").map((l) => `<p>${escapeHtml(l)}</p>`).join("")}</section>`
        ),
        status
      );
    }
    if (!(await phoneAiOffered(env, now))) return state(title, "This isn't available yet.", 503);
    const gate = await stepupGate(env, user.id, url, here, only, now);
    const r = html(
      form(
        title,
        `<p class="lead">An AI can answer this company's calls, or call someone for you, the way you set it up with your own AI. It is off until you turn it on here.</p>${note}
<section><h2>What you agree to</h2>${textHTML()}</section>
<section>${gate.banner}<form method="post" action="${here}"><input type="hidden" name="seen" value="${seen}"><button name="decision" value="approve">Turn it on</button></form>
<p class="note after">Turning it on accepts the above and our <a href="/terms" target="_blank">terms</a>. We keep who did it, when, and this text. You can turn it off here at any time, without a passkey. If the company gets a new owner, it goes off. Nothing changes for callers until you and your AI have set it up. Set up before? Then it answers again at once, and can call out again within ten minutes.</p></section>`
      ),
      status
    );
    return gate.script ? withPageScript(r, gate.script) : r;
  };
  if (get) return show();

  const body = await readCapped(request, 4 * 1024, 15_000);
  if ("error" in body) return state("Too much, or too slow", "Open the link again.", 400);
  const sent = new URLSearchParams(body.text);
  const who = { userId: user.id, label: user.email || null };
  if (sent.get("decision") === "off") {
    await setPhoneAi(env, companyId, false, who, "", now);
    return back(here);
  }
  if (sent.get("decision") !== "approve") return show("Nothing was changed.", 400);
  if (await phoneAiYes(env.DB, companyId)) return back(here);
  if (sent.get("seen") !== seen) return show("This text changed after you opened the page. Nothing was turned on: read it again.", 409);
  if (!(await phoneAiOffered(env, now))) return show();
  // The check is for this company's yes alone, and used up by it
  if (!(await useStepup(request, env, user.id, only))) return back(verifyHref(here, only));
  const r = await setPhoneAi(env, companyId, true, who, PHONE_AI_AGREED, now);
  return "error" in r ? show(r.error, 409) : back(here);
}
