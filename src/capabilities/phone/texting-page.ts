// The one page to register a company for texting US numbers (texting.ts),
// for its owner, signed in, on the brand's site:
//
//   GET  /texting/register?company=<id|slug>   the form with what is on record,
//                                              or where the registration stands
//   POST ... go=review   the form checked and kept; then what the carriers
//                        will read (ours, to change), the price, the waiting time
//   POST ... go=yes      the one yes: to those texts and that price
//   POST ... go=stop     what stopping means; go=stop-yes ends the registration
//
// Plain forms, no script. What was filled in is read back from where it was
// kept (encrypted), never from the second form.
import { escapeHtml, type Env } from "../../platform/types";
import type { Auth } from "../../platform/auth";
import { companyWithRole } from "../../platform/members";
import { hostBlockReason, readCapped as readBody } from "../../platform/net-guard";
import { isPlatformApex, onSitesDomain } from "../../platform/hosts";
import { selfFetch } from "../../platform/self-fetch";
import { signInRedirect } from "../../platform/sign-in";
import { readCapped } from "../../mcp/mcp-secret";
import { SECRET_PAGE_HEADERS, page, secretStateHTML } from "../../mcp/pages/mcp-secret";
import { landingText } from "../ads/ads-landing";
import { money } from "../payments/wallet";
import { countryName } from "../payments/stripe-countries";
import { activeAccount, phoneConfigured, type PhoneEnv } from "./phone";
import { companyOf, sameOrigin } from "./whatsapp-signup";
import { handedOver, textingRow, textingText, numberOf, type TextingRow } from "./texting-line";
import {
  FACTS_KEEP_DAYS, INDUSTRIES, KINDS, OPT_INS, PRIVACY_WORDS, ROLES, TEXTING_PATH, USES, VOLUMES,
  TEXTING_FEES, advanceTexting, brief, cents, consentLacks, consentWords, draftTexts, factsOf, holdsWords, keepDraft, knownFacts, newOwner, quoteTexting, readFacts, readTexts, startTexting, stopTexting, textsOf,
  type Facts, type Quote, type Texts
} from "./texting";

const html = (body: string, status = 200) => new Response(body, { status, headers: SECRET_PAGE_HEADERS });
const state = (title: string, line: string, status: number) => html(secretStateHTML(title, line), status);

/** /texting/register; null: not ours. */
export async function handleTextingPage(request: Request, env: Env, ctx: ExecutionContext, url: URL, auth: Auth): Promise<Response | null> {
  if (url.pathname !== TEXTING_PATH) return null;
  const drop = () => request.body?.cancel().catch(() => {});
  const get = request.method === "GET" || request.method === "HEAD";
  if (!get && request.method !== "POST") {
    drop();
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
  }
  if (!get && !sameOrigin(request, url)) {
    drop();
    return state("Not allowed", "Open the link again and send the form from there.", 403);
  }
  const penv = env as unknown as PhoneEnv;
  if (!phoneConfigured(penv)) {
    drop();
    return state("Not available", "Phone isn't available here.", 503);
  }
  const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
  if (!session) {
    drop();
    if (get && request.headers.get("sec-fetch-mode") === "navigate") return signInRedirect(request, url.pathname + url.search);
    return state("Sign in", "Sign in as the company's owner, then open this link again.", 401);
  }
  const userId = session.user.id;
  const companyId = await companyOf(env.DB, url.searchParams.get("company"));
  const co = companyId ? await companyWithRole<{ name: string }>(env.DB, companyId, userId, "owner", "c.name") : null;
  if (!companyId || !co) {
    drop();
    return state("Not your company", "Only the company's owner registers it for texting. Signed in with another account? Sign out and in again.", 403);
  }
  const title = `Text US numbers from ${co.name}`;
  const a = await activeAccount(penv, companyId);
  if ("error" in a) {
    drop();
    return state(title, `Texting runs on the company's phone. Ask your AI: “turn on our phone”. Then open this link again. (${a.error})`, 409);
  }
  let t = await textingRow(env.DB, companyId);
  // Never what an owner before filled in
  if (t && (await newOwner(penv, t))) t = await textingRow(env.DB, companyId);
  const running = !!t && (t.state === "working" || t.state === "wallet" || t.state === "live");
  const known = async (): Promise<Partial<Facts>> => (await factsOf(penv, t)) ?? (await knownFacts(penv, companyId, userId));
  if (get) return html(running ? statusHTML(title, t!) : formHTML(title, await known(), {}, t));

  const body = await readCapped(request, 64 * 1024, 15_000);
  if ("error" in body) return state("Too much, or too slow", "Open the link again.", 400);
  const form = new URLSearchParams(body.text);
  const field = (k: string) => form.get(k) ?? "";
  if (field("go") === "stop" && t && t.state !== "draft") return html(stopHTML(t));
  if (field("go") === "stop-yes") {
    const r = await stopTexting(penv, companyId, userId, field("business") === "changed");
    if (!r.ok) return state("Not stopped", r.error, 409);
    const rest = "Your number stays and still gets texts and calls. To register again, open this page again.";
    if (r.gone) return state("Stopped", `The registration for texting US numbers has ended${r.fee ? ", and with it the monthly fee" : ""}. ${rest}`, 200);
    return state("Stopped here, not yet at Twilio", `Twilio hasn't deleted the registration yet${r.fee ? `, so its ${money(cents(TEXTING_FEES.monthly))} a month goes on until it does` : ""}. We keep trying, and mail you when it has ended: you don't have to do anything. ${rest}`, 200);
  }
  if (running) return html(statusHTML(title, t!), 409);
  const fields = (k: string) => form.getAll(k);

  const review = async (facts: Facts, texts: Texts, error: string | null, status = 200): Promise<Response> => {
    const q = await quoteTexting(penv, companyId, a.creds, facts);
    if ("error" in q) return html(formHTML(title, facts, {}, t, q.error), 503);
    const kept = await textingRow(env.DB, companyId);
    return html(reviewHTML(title, facts, texts, q, kept?.updated_at ?? "", await wordsMissing(env, ctx, facts), error), status);
  };

  if (field("go") === "yes") {
    const facts = await factsOf(penv, t);
    if (!facts) return html(formHTML(title, await known(), {}, t, "Please fill this in again."), 409);
    const { texts, error } = readTexts(field, fields);
    if (error) return review(facts, texts, error, 400);
    // The carriers compare it with the page
    if (!texts.flow.replace(/\s+/g, " ").includes(consentWords(facts))) return review(facts, texts, "“How people agree” must have the words people agree to exactly as on your page (above). Other words? Go back and put them under “The words people agree to”.", 400);
    // Changed in another window since this page was made: they look again
    if (field("seen") !== t!.updated_at) return review(facts, texts, "What you filled in changed since this page was opened. Check it again.", 409);
    await keepDraft(penv, companyId, userId, facts, texts);
    const r = await startTexting(penv, companyId, userId, facts, texts, Number(field("cents")) || 0);
    if (!r.ok) return review(facts, texts, r.error, 409);
    ctx.waitUntil(advanceTexting(penv, companyId).catch((e) => console.error("texting: first run failed", companyId, brief(e))));
    return new Response(null, { status: 303, headers: { Location: `${TEXTING_PATH}?company=${encodeURIComponent(companyId)}`, "Cache-Control": "no-store" } });
  }

  const { facts, errors } = readFacts(field, fields);
  // The pages the carriers open must open: a refusal costs days, and maybe the fee again
  await Promise.all(
    (["website", "privacyUrl", "termsUrl", "optInUrl"] as const).map(async (k) => {
      if (errors[k]) return;
      const r = await readPage(env, ctx, facts[k]);
      if ("why" in r) errors[k] = `This page didn't open for us (${r.why}). The carriers must be able to open it without signing in.`;
    })
  );
  if (Object.keys(errors).length) return html(formHTML(title, facts, errors, t), 400);
  // Their own words from before stay, unless what they are about changed
  const old = await factsOf(penv, t);
  const mine = await textsOf(penv, t);
  const texts = mine && old && JSON.stringify(old) === JSON.stringify(facts) ? mine : draftTexts(facts);
  await keepDraft(penv, companyId, userId, facts, texts);
  return review(facts, texts, null);
}

// ---------- The pages the carriers will open ----------

/** Where a page's links go. A bounded piece of a bounded number of tags, so a page can't make it slow. */
function linksOf(html: string, base: URL): string[] {
  const out: string[] = [];
  const tag = /<a\s/gi;
  for (let n = 0; n < 3000 && tag.exec(html); n++) {
    const m = /^[^>]*?[\s"']href\s{0,20}=\s{0,20}["']?([^"'\s>]{1,1000})/i.exec(html.slice(tag.lastIndex - 1, tag.lastIndex + 2000));
    if (m) out.push(sameLink(m[1].replace(/&amp;/g, "&"), base));
  }
  return out;
}

/** A page as anyone gets it, without a cookie, `all` with the text that is hidden at first too (a form in a popup): ours (also our own company's, on the brand's site) served in-process, others over the internet (public hosts only). */
export async function readPage(env: Env, ctx: ExecutionContext, address: string): Promise<{ text: string; all?: string; links?: string[] } | { why: string }> {
  let u = new URL(address);
  const self = selfFetch(env, ctx);
  try {
    for (let hop = 0; hop < 4; hop++) {
      const host = u.hostname.toLowerCase();
      if (u.protocol !== "https:" || u.port) return { why: "no https" };
      const own = onSitesDomain(host) || isPlatformApex(host) || !!(await env.DB.prepare(`SELECT 1 AS x FROM custom_domain WHERE hostname = ? AND verified_at IS NOT NULL LIMIT 1`).bind(host).first().catch(() => null));
      if (!own && hostBlockReason(host)) return { why: "not a public website" };
      if (own && !self) return { text: "" };
      const req = new Request(u.toString(), { headers: { accept: "text/html,*/*" }, redirect: "manual", signal: AbortSignal.timeout(10_000) });
      const res = own ? await self!(req) : await fetch(req);
      const to = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
      if (to) {
        res.body?.cancel().catch(() => {});
        u = new URL(to, u);
        continue;
      }
      if (!res.ok) {
        res.body?.cancel().catch(() => {});
        return { why: `it answers ${res.status}` };
      }
      if (!/^text\//.test(res.headers.get("content-type") || "")) {
        res.body?.cancel().catch(() => {});
        return { text: "" };
      }
      const body = new TextDecoder().decode(await readBody(res, 2_000_000));
      return { text: landingText(body, { max: 400_000 }), all: landingText(body, { all: true, max: 400_000 }), links: linksOf(body, u) };
    }
    return { why: "too many redirects" };
  } catch {
    return { why: "no answer" };
  }
}

/** A link as compared: without its #part and last slash */
const sameLink = (to: string, base?: URL): string => {
  try {
    const u = new URL(to, base);
    return (u.host.replace(/^www\./, "") + u.pathname.replace(/\/+$/, "") + u.search).toLowerCase();
  } catch {
    return "";
  }
};

/** What the carriers look for and we don't see on the pages: said, never a stop (a page can be in another language, or made in the browser). */
async function wordsMissing(env: Env, ctx: ExecutionContext, f: Facts): Promise<{ fix: string[]; check: string[] }> {
  const [privacy, terms, { links, ...agree }] = await Promise.all([f.privacyUrl, f.termsUrl, f.optInUrl].map(async (u) => {
    const r = await readPage(env, ctx, u);
    return "text" in r ? { ...r, all: r.all ?? r.text } : { text: "", all: "", links: undefined };
  }));
  const out: string[] = [];
  const check: string[] = [];
  /** On the page as it opens: fine. Only in a hidden part: to check. Nowhere: say what to do */
  const look = (p: { text: string; all: string }, where: string, holds: (t: string) => boolean, say: string) => {
    if (p.all.length <= 100 || holds(p.text)) return;
    if (holds(p.all)) check.push(`${where}: we see the words only in a part that is hidden at first. Check that they show when someone uses the page.`);
    else out.push(`${where}: ${say}`);
  };
  // n't: no \b before it, it follows a letter ("don't"). landingText leaves &rsquo; as it is
  look(privacy, "Your privacy page", (t) => /(\bnot|\bnever|n(?:['’]|&rsquo;|&#x2019;)t)\b[^.]{0,80}\b(sell|share)/i.test(t), `we don't see that phone numbers aren't sold or shared. Add: “${PRIVACY_WORDS}”`);
  look(terms, "Your terms page", (t) => /\bSTOP\b/.test(t) && /rates may apply/i.test(t), "we don't see the part about texts. Add what you text about, how often, “Message and data rates may apply”, “Reply HELP for help or STOP to opt out”, how to reach you, and “Carriers are not liable for any delayed or undelivered messages”.");
  const lacks = consentLacks(f);
  if (lacks.length) out.push(`The words people agree to: the carriers also want ${lacks.join(", ")}. Change them on your page and here.`);
  // A page of a few words only is likely made in the browser: nothing to compare
  if (links && agree.all.length > 100 && f.optIn !== "text") {
    const where = f.optIn === "web" ? "Your form" : "The page that shows how people agree";
    look(agree, where, (t) => holdsWords(t, consentWords(f)), `we don't see the words below on it. The carriers compare: put exactly these on the page${f.optIn === "web" ? " next to the box, which starts empty and isn't needed to send the form" : ""}, or go back and fill in the words the page has now.`);
    const missing = ([["privacy page", f.privacyUrl], ["terms page", f.termsUrl]] as const).filter(([, to]) => !links.includes(sameLink(to)) && !agree.all.includes(to));
    if (missing.length) out.push(`${where}: we don't see a link to the ${missing.map(([what, to]) => `${what} you gave (${to})`).join(" or the ")}. The carriers want the same links there as here, near the words.`);
  }
  return { fix: out, check };
}

// ---------- The HTML ----------

const STYLE = `<style>
main{max-width:600px}label{display:block;font-size:14px;margin:0 0 12px}label.pick{margin:0 0 6px}fieldset{border:0;padding:0;margin:0 0 16px}legend,h2{font-size:17px;font-weight:600;margin:24px 0 8px;padding:0}
input:not([type=checkbox]):not([type=radio]),select,textarea{display:block;width:100%;font:inherit;font-size:15px;padding:8px 10px;border:1px solid var(--line);border-radius:6px;background:var(--bg);color:inherit;margin:4px 0 0!important}
textarea{min-height:96px}small{color:var(--muted);display:block}.err{color:#c0392b}table{width:100%;border-collapse:collapse;font-size:15px}td{padding:6px 0;border-bottom:1px solid var(--line);vertical-align:top}td:last-child{text-align:right;white-space:nowrap;padding-left:12px}.pre{white-space:pre-line}
</style>`;

const e = escapeHtml;
const COUNTRIES = "AD AE AG AL AM AR AT AU AZ BA BB BD BE BG BH BM BN BO BR BS BW BZ CA CH CI CL CM CO CR CY CZ DE DK DO EC EE EG ES FI FJ FR GB GE GH GI GR GT HK HN HR HU ID IE IL IN IS IT JM JO JP KE KH KR KW KY KZ LB LI LK LT LU LV MA MC MD ME MK MN MO MT MU MX MY NA NG NI NL NO NP NZ OM PA PE PH PK PL PR PT PY QA RO RS RW SA SE SG SI SK SN SV TH TN TR TT TW TZ UA UG US UY UZ VN ZA ZM".split(" ");

function formHTML(title: string, f: Partial<Facts>, errors: Record<string, string>, t: TextingRow | null, top?: string): string {
  const err = (k: string) => (errors[k] ? `<small class="err">${e(errors[k])}</small>` : "");
  const text = (k: keyof Facts, label: string, hint = "", type = "text") =>
    `<label>${e(label)}${hint ? `<small>${e(hint)}</small>` : ""}<input type="${type}" name="${k}" value="${e(String(f[k] ?? ""))}" maxlength="400">${err(k)}</label>`;
  const select = (k: keyof Facts, label: string, options: [string, string][], hint = "") =>
    `<label>${e(label)}${hint ? `<small>${e(hint)}</small>` : ""}<select name="${k}"><option value="">Pick one</option>${options.map(([v, l]) => `<option value="${e(v)}"${f[k] === v ? " selected" : ""}>${e(l)}</option>`).join("")}</select>${err(k)}</label>`;
  const words = (s: string) => s.charAt(0) + s.slice(1).toLowerCase().replace(/_/g, " ");
  const problem = t?.state === "fix" && t.problem ? `<div class="box pre">${e(t.problem)}</div>` : "";
  return page(
    title,
    `${STYLE}<h1>${e(title)}</h1>
<p class="muted">US carriers want to know who texts and why. Fill this in once; we do the rest. The next page shows the price and the waiting time, and nothing is paid or sent before your yes there. Receiving texts works without this. What you fill in is kept encrypted, and forgotten once texting is on or after ${FACTS_KEEP_DAYS} days.</p>
${problem}${top ? `<div class="box">${e(top)}</div>` : ""}${Object.keys(errors).length ? `<div class="box">Some answers need another look.</div>` : ""}
<form method="post">
<h2>The business</h2>
${select("kind", "What is it?", Object.entries(KINDS).map(([k, v]) => [k, v.label]))}
${text("legalName", "Legal name", "Letter for letter as on the register's or the tax office's document. Just you: your own name.")}
${text("regNumber", "Tax or registration number", "US: the EIN. Canada: the Business Number. Elsewhere: the VAT number as the tax office knows it (in the EU: as it shows in VIES), or the number in the company register. The carriers refuse a business without it. Just you: leave it empty.")}
${text("tradeName", "Trade name", "Only if your customers know you by another name than the legal one.")}
${select("industry", "What kind of business?", INDUSTRIES.map((i) => [i, words(i)]))}
${text("website", "Website", "It must open for everyone and show this business's name.")}
<h2>The registered address</h2>
${text("street", "Street and number")}${text("city", "City")}${text("region", "State, province or region", "US and Canada: two letters, like CA.")}${text("postal", "Postal code")}
${select("country", "Country", COUNTRIES.map((c): [string, string] => [c, countryName(c)]).sort((x, y) => x[1].localeCompare(y[1])))}
<h2>Who represents it</h2>
${text("firstName", "First name")}${text("lastName", "Last name")}${select("role", "Role", ROLES.map((r) => [r, r === "GM" ? "General manager" : r === "VP" ? "Vice president" : r]))}
${text("email", "Email", "Best at the business's own domain.")}${text("phone", "Phone", "With the country code, like +14155550123.")}
<h2>The texts</h2>
<fieldset>${err("uses")}${Object.entries(USES).map(([k, u]) => `<label class="pick"><input type="checkbox" name="uses" value="${k}"${f.uses?.includes(k as never) ? " checked" : ""}> ${e(u.label)}</label>`).join("")}</fieldset>
<label>Whom do you text, and about what?<small>In your own words, one or two sentences.</small><textarea name="about" maxlength="600">${e(f.about ?? "")}</textarea>${err("about")}</label>
${select("volume", "About how many texts a month?", VOLUMES.map((v) => [v, v]))}
${select("optIn", "How do people agree to get texts?", Object.entries(OPT_INS).map(([k, o]) => [k, o.label]))}
${text("optInUrl", "Where can the carriers see that?", "The page with the form, or the page that shows the number to text. In person or on paper: a public link to the words you say, or a photo of the form.")}
<label>The words people agree to<small>Does that page show them already? Paste them here exactly, with the links written out: the carriers get this text and compare. Not yet: leave it empty, and the next page gives you the words.</small><textarea name="consent" maxlength="900">${e(f.consent ?? "")}</textarea>${err("consent")}</label>
${text("privacyUrl", "Your privacy page", "The same page your form links to.")}${text("termsUrl", "Your terms page", "The same page your form links to.")}
<p class="can">No such pages yet? Ask your AI: “make our site ready for texting US numbers”.</p>
<h2>The number</h2>
<fieldset>${err("number")}${([["auto", "Pick what fits best (we say which on the next page)"], ["local", "A normal US number"], ["tollfree", "A US toll-free number, like 833"]] as const).map(([v, l]) => `<label class="pick"><input type="radio" name="number" value="${v}"${(f.number ?? "auto") === v ? " checked" : ""}> ${e(l)}</label>`).join("")}</fieldset>
<button type="submit" name="go" value="review">Next: the texts and the price</button>
</form>${t?.state === "fix" ? STOP_FORM : ""}`
  );
}

function reviewHTML(title: string, f: Facts, x: Texts, q: Quote, seen: string, missing: { fix: string[]; check: string[] }, error: string | null): string {
  const rows = (l: Quote["once"], when: string) => l.map((r) => `<tr><td>${e(r.what)}<small>${when}</small></td><td>${money(r.usd)}</td></tr>`).join("");
  const area = (k: string, label: string, v: string, hint = "") => `<label>${e(label)}${hint ? `<small>${e(hint)}</small>` : ""}<textarea name="${k}">${e(v)}</textarea></label>`;
  return page(
    title,
    `${STYLE}<h1>Check and say yes</h1>
${error ? `<div class="box">${e(error)}</div>` : ""}
<p class="muted">${e(f.legalName)}${f.tradeName ? `, known as ${e(f.tradeName)}` : ""}${f.regNumber ? `, ${e(f.regNumber)}` : ""}, ${e(f.street)}, ${e(f.city)}, ${e(countryName(f.country))}. Represented by ${e(f.firstName)} ${e(f.lastName)}.</p>
${missing.fix.length ? `<div class="box"><b>Fix this first, or the carriers will likely say no:</b><ul>${missing.fix.map((m) => `<li>${e(m)}</li>`).join("")}</ul></div>` : ""}
${missing.check.length ? `<div class="box"><b>Check this:</b><ul>${missing.check.map((m) => `<li>${e(m)}</li>`).join("")}</ul></div>` : ""}
<h2>What people agree to</h2>
<p class="can">${f.consent ? "Your own words. Keep them exactly like this" : "Put exactly these words"} ${f.optIn === "web" ? "next to the box in your form" : f.optIn === "paper" ? "on the form" : f.optIn === "text" ? "where you show your number" : "in what you say"}:</p>
<div class="ai">${e(consentWords(f))}</div>
<form method="post">
<input type="hidden" name="seen" value="${e(seen)}"><input type="hidden" name="cents" value="${Math.round(q.totalUsd * 100)}">
<h2>What the carriers read</h2>
<p class="can">We wrote this from your answers. Change what isn't right.</p>
${area("description", "What you text about", x.description)}
${area("flow", "How people agree", x.flow)}
${x.samples.map((s, i) => area("sample", `Example text ${i + 1}`, s, i ? "" : "Square brackets are what changes per person.")).join("")}
${area("confirm", "The text that confirms it", x.confirm)}
<h2>The number and the price</h2>
<p class="can">${e(q.why)}${q.number ? ` The number: ${e(q.number)}.` : " We get a new number for you."}</p>
${q.other ? `<p class="can">${e(q.other)}</p>` : ""}
<table>${rows(q.once, "once")}${rows(q.monthly, "every month")}<tr><td><b>From your wallet for the start</b><small>${q.onceUsd ? `${money(q.onceUsd)} once and ` : ""}${money(q.monthlyUsd)} for the first month</small></td><td><b>${money(q.totalUsd)}</b></td></tr></table>
<p class="can">${e(q.perText)} These are Twilio's prices and the carriers' with our 10%.${q.fees.length ? " The carriers don't give a fee back when they say no." : ""}</p>
<p class="can"><b>Waiting time:</b> ${e(q.waiting)} We mail you when it works, or when something must change.</p>
<p><button type="submit" name="go" value="yes">Yes, register us for ${money(q.totalUsd)}</button></p>
</form>
<p class="can"><a href="">Change my answers</a></p>`
  );
}

function statusHTML(title: string, t: TextingRow): string {
  const line = textingText(t);
  const number = numberOf(t);
  return page(
    title,
    `<h1>${e(title)}</h1><p>${e(line.charAt(0).toUpperCase() + line.slice(1))}.</p>
${t.state === "live" ? "" : `<p class="can">You don't have to do anything: we mail you when texting works, or when something must change.${number ? ` ${e(number)} can already receive texts.` : ""}</p>`}
<p class="can">Text only people who agreed to it. Someone who replies STOP gets no more texts from you: that works by itself.</p>
${handedOver(t) ? `<div class="box">This was registered by the owner before you, in the name of their business. If the business changed, stop it and register your own: the carriers want to know who really sends the texts.</div>` : ""}
<p class="can">To change the texts or the business: stop the registration, then register again.</p>${STOP_FORM}`
  );
}

const STOP_FORM = `<form method="post"><p><button type="submit" name="go" value="stop">Stop texting US numbers ...</button></p></form>`;

function stopHTML(t: TextingRow): string {
  const again = money(cents(TEXTING_FEES.campaign));
  return page(
    "Stop texting US numbers?",
    `${STYLE}<h1>Stop texting US numbers?</h1>
<p>${t.route === "local" ? `The registration with the carriers ends at once, and so does its ${money(cents(TEXTING_FEES.monthly))} a month (a month that has begun is not given back).` : "The carriers' yes to your texts ends at once."} After that US carriers refuse your texts. This can't be undone: registering again ${t.route === "local" ? `costs the check of your texts again (${again})` : "is free"} and takes the waiting time again.</p>
<p class="can">Your numbers stay, with their own monthly price, and still get calls and texts. Fees already paid to the carriers aren't given back.</p>
<form method="post">
${t.route === "local" && !handedOver(t) ? `<label class="pick"><input type="checkbox" name="business" value="changed"> The business itself changed (its name or tax number): register it anew next time too (${money(cents(TEXTING_FEES.brand))})</label>` : ""}
<p><button type="submit" name="go" value="stop-yes">Yes, stop it</button></p>
</form>
<p class="can"><a href="">No, go back</a></p>`
  );
}
