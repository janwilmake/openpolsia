// The one page to register a company for texting US numbers (texting.ts),
// for its owner, signed in, on the brand's site:
//
//   GET  /texting/register?company=<id|slug>   what is on record and what the
//                        founder's AI filled in (texting-prefill.ts), to check:
//                        complete, with the texts the carriers will read, the
//                        price, the waiting time and one yes; else with what is
//                        still missing first; or where the registration stands
//   POST ... go=review   the form checked and kept, and the same page again
//   POST ... go=yes      the one yes: to those texts and that price
//   POST ... go=stop     what stopping means; go=stop-yes ends the registration
//
// Plain forms, no script. The yes counts only for what the page showed: it
// carries a signature (seen) of our texts and the price made from the answers.
// An answer that changes either gives another signature, and the page comes
// back with the new ones to look at first.
import { escapeHtml, type Env } from "../../platform/types";
import type { Auth } from "../../platform/auth";
import { companyWithRole } from "../../platform/members";
import { sha256Hex } from "../../platform/encode";
import { selfFetch } from "../../platform/self-fetch";
import { signInRedirect } from "../../platform/sign-in";
import { readCapped } from "../../mcp/mcp-secret";
import { FORM_COLORS, FORM_CSS, enterGoes, fieldHTML } from "../../mcp/pages/form-page";
import { SECRET_PAGE_HEADERS, page, secretStateHTML } from "../../mcp/pages/mcp-secret";
import { draftOf, dropDraft, type FormField } from "../../platform/form-prefill";
import { sign } from "../hosting/app-auth";
import { money } from "../payments/wallet";
import { countryName } from "../payments/stripe-countries";
import { activeAccount, phoneConfigured, type PhoneEnv } from "./phone";
import { companyOf, sameOrigin } from "./whatsapp-signup";
import { handedOver, textingRow, textingText, numberOf, type TextingRow } from "./texting-line";
import { PARTS, TEXTING_DRAFT, TEXTING_FORM, byDraft, filledIn, fromDraft, reader, textsOfDraft, type Filled } from "./texting-prefill";
import { UNKNOWN, changedSince, cleaned, hadOf, keepTexts, madeOf, readStale, sayAnswer, type Part, type Stale } from "./texting-keep";
import { readPage, sameLink, websiteOf, type Website } from "./texting-website";
import {
  TEXTS_MAX, FACTS_KEEP_DAYS, KINDS, OPT_INS, PRIVACY_WORDS, TEXTING_PATH, USES, TEXTING_FEES,
  advanceTexting, brief, cents, consentLacks, consentWords, draftTexts, factsOf, helpText, holdsWords, keepDraft, keepWords, newOwner, quoteTexting, readFacts, readTexts, staleOf, startTexting, stopTexting, textsOf,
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
  /** The page to these answers: with what is wrong or missing, or complete, with the texts, the price and the yes */
  const show = async (facts: Facts, errors: Record<string, string>, o: Partial<View> & { texts?: Texts | null; stale?: Stale; status?: number } = {}): Promise<Response> => {
    const draft = o.draft ?? (await draftOf(env, companyId, TEXTING_DRAFT));
    const view: View = { title, t, facts, errors, ai: fromDraft(facts, draft), ...o };
    // Without the texts on it, the page takes along what was sent with the one before
    view.carry ??= [["had", await hadOf(facts, errors)]];
    if (Object.keys(errors).length) {
      // Several addresses are live: they pick
      if (!get && !facts.website) view.choice = (await websiteOf(penv, companyId, [], selfFetch(env, ctx))).choice;
      // Sent: the pages that don't open are named in the same go
      if (!get) view.errors = { ...shutPages(await readPages(env, ctx, facts, (k) => !errors[k])), ...errors };
      return html(formHTML(view), o.status ?? 200);
    }
    const pages = await readPages(env, ctx, facts);
    const shut = shutPages(pages);
    if (Object.keys(shut).length) return html(formHTML({ ...view, errors: shut }), o.status ?? (get ? 200 : 400));
    const q = await quoteTexting(penv, companyId, a.creds, facts);
    if ("error" in q) return html(formHTML({ ...view, top: q.error }), 503);
    const ours = cleaned(draftTexts(facts));
    const texts = o.texts ?? ours;
    return html(formHTML({ ...view, ready: { texts, byAI: byDraft(texts, draft), ours, stale: o.stale ?? {}, quote: q, hidden: [["had", await hadOf(facts, {})], ["made", await madeOf(ours)], ["stale", JSON.stringify(o.stale ?? {})], ["seen", await seal(facts, q)], ["cents", String(Math.round(q.totalUsd * 100))]], missing: wordsMissing(facts, pages) } }), o.status ?? 200);
  };
  /** What the yes is to: our texts from these answers, the pages the carriers open, and the price with its terms */
  const seal = async (f: Facts, q: Quote) => sign(env.BETTER_AUTH_SECRET, `texting-yes|${companyId}|${userId}`, { of: await sha256Hex(JSON.stringify([draftTexts(f), consentWords(f), f.website, f.optInUrl, f.privacyUrl, f.termsUrl, q, q.route === "tollfree" ? helpText(f) : ""])) });
  if (get) {
    if (running) return html(statusHTML(title, t!));
    const { answers, draft, typed, from, choice } = await filledIn(penv, companyId, userId, t, selfFetch(env, ctx));
    const { facts, errors } = readFacts(...reader(answers));
    if (typed) keepWords(facts, answers as Facts);
    return show(facts, errors, { draft, opened: true, from, choice, ...(typed ? { texts: await textsOf(penv, t), stale: await staleOf(penv, t) } : { texts: { ...draftTexts(facts), ...textsOfDraft(draft).texts } }) });
  }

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
  // A page from before 28 Dec 2026 sends its yes without the answers: they look at the new one first
  const before = await factsOf(penv, t);
  const { facts, errors } = before && !form.has("legalName") ? { facts: before, errors: {} } : readFacts(field, fields);
  keepWords(facts, before);
  const carry = [...form].filter(([k]) => CARRIED.includes(k));
  if (Object.keys(errors).length) return show(facts, errors, { status: 400, carry });
  // A text they or their AI wrote stays when an answer changes, and the page says so; ours is made anew (texting-keep.ts)
  const posted = readTexts(field, fields);
  const draft = await draftOf(env, companyId, TEXTING_DRAFT);
  const ours = cleaned(draftTexts(facts));
  const made = await madeOf(ours);
  const kept = form.has("description") ? null : await textsOf(penv, t);
  const old = !form.has("had") && field("made") !== (await sha256Hex(JSON.stringify(draftTexts(facts))));
  const { texts, stale } = await keepTexts(
    !kept && form.has("description")
      ? { texts: posted.texts, made: form.has("had") || old ? field("made") : made, changed: old ? UNKNOWN : await changedSince(field("had"), facts), stale: readStale(field("stale")) }
      : // No texts on the page yet (an answer was missing): the ones kept before, else the AI's. Only to show: the yes is to texts that came with it
        kept && before
        ? { texts: kept, made: await madeOf(cleaned(draftTexts(before))), changed: await changedSince(await hadOf(before, {}), facts), stale: await staleOf(penv, t) }
        : { texts: { ...ours, ...textsOfDraft(draft).texts }, made, changed: await changedSince(field("had"), facts), stale: {} },
    ours,
    fields("ours")
  );
  if (field("go") !== "yes") {
    const res = await show(facts, errors, { texts, stale, draft, carry });
    if (res.status === 200) await keepDraft(penv, companyId, userId, facts, texts, stale);
    return res;
  }
  const again = (top: string, status = 409, openTexts = false) => show(facts, errors, { texts, stale, draft, carry, top, status, openTexts });
  const q = await quoteTexting(penv, companyId, a.creds, facts);
  if ("error" in q) return again(q.error, 503);
  await keepDraft(penv, companyId, userId, facts, texts, stale);
  // Only to the texts that were on the page, all of them, made with these answers
  if (!form.has("description") || field("made") !== made || form.has("ours") || field("seen") !== (await seal(facts, q))) {
    const was = Number(field("cents")) / 100;
    return again(`${was && was !== q.totalUsd ? `The price is ${money(q.totalUsd)} now (it was ${money(was)}).` : form.has("ours") ? "You picked our text." : "An answer changed after this page was made."} Nothing was started. Below are the texts and the price as they are now: check them and say yes again.`);
  }
  if (posted.error) return again(posted.error, 400, true);
  // The carriers compare it with the page
  if (!texts.flow.replace(/\s+/g, " ").includes(consentWords(facts))) return again("“How people agree” must have the words people agree to exactly as on your page. Other words? Put them under “The words people agree to”, in The texts.", 400, true);
  const r = await startTexting(penv, companyId, userId, facts, texts, Math.round(q.totalUsd * 100));
  if (!r.ok) return again(r.error);
  ctx.waitUntil(dropDraft(env, companyId, TEXTING_FORM));
  ctx.waitUntil(advanceTexting(penv, companyId).catch((e) => console.error("texting: first run failed", companyId, brief(e))));
  return new Response(null, { status: 303, headers: { Location: `${TEXTING_PATH}?company=${encodeURIComponent(companyId)}`, "Cache-Control": "no-store" } });
}

// ---------- The pages the carriers will open ----------

const LINKS = ["website", "privacyUrl", "termsUrl", "optInUrl"] as const;
type Pages = Record<(typeof LINKS)[number], Awaited<ReturnType<typeof readPage>>>;
const readPages = async (env: Env, ctx: ExecutionContext, f: Facts, which = (_: (typeof LINKS)[number]) => true): Promise<Pages> =>
  Object.fromEntries(await Promise.all(LINKS.filter(which).map(async (k) => [k, await readPage(env, selfFetch(env, ctx), f[k])]))) as Pages;
/** The pages the carriers open must open: a refusal costs days, and maybe the fee again */
const shutPages = (pages: Pages): Record<string, string> =>
  Object.fromEntries(LINKS.flatMap((k) => (pages[k] && "why" in pages[k] ? [[k, `This page didn't open for us (${pages[k].why}). The carriers must be able to open it without signing in.`]] : [])));

/** "We don't sell or share numbers", as people write it. n't has no \b before it:
 *  it follows a letter ("don't"). An apostrophe can still be written as code
 *  here. "but" and "we" end the promise: "We don't charge you, but we share
 *  phone numbers" isn't one, "is not something we share" is. "No" counts only
 *  with what isn't shared: "no mobile information will be shared". At most 80
 *  characters are looked at per "not", so a long hostile page doesn't make it slow. */
const SOLD = String.raw`(?:(?!\b(?:but|we)\b)[^.]){0,80}\b(?:sell|sold|share|sharing)`;
/** After "no data": "and" starts something else ("no data costs, and numbers may be shared") */
const NONE_SOLD = SOLD.replace("but|we", "but|we|and");
const NOT_SOLD = new RegExp(
  [
    String.raw`(?:\bnot|\bcannot|\bnever|n(?:['’]|&rsquo;|&#x2019;|&#x27;)t)\b${SOLD}`,
    String.raw`\bno\s{1,5}(?:[\w-]{1,30}\s{1,5}){0,4}(?:information|data|details|numbers?)\b${NONE_SOLD}`,
    String.raw`\b(?:not (?:something|anything|information|data)|nothing) (?:that )?we (?:ever |would |will )?(?:sell|share)\b`
  ].join("|"),
  "i"
);
export const saysNotSold = (t: string): boolean => NOT_SOLD.test(t);

/** What the carriers look for and we don't see on the pages: said, never a stop (a page can be in another language, or made in the browser). */
function wordsMissing(f: Facts, pages: Pages): { fix: string[]; check: string[] } {
  const [privacy, terms, { links, ...agree }] = [pages.privacyUrl, pages.termsUrl, pages.optInUrl].map((r) => ("text" in r ? { ...r, all: r.all ?? r.text } : { text: "", all: "", links: undefined }));
  const out: string[] = [];
  const check: string[] = [];
  /** On the page as it opens: fine. Only in a hidden part: to check. Nowhere: say what to do */
  const look = (p: { text: string; all: string }, where: string, holds: (t: string) => boolean, say: string) => {
    if (p.all.length <= 100 || holds(p.text)) return;
    if (holds(p.all)) check.push(`${where}: we see the words only in a part that is hidden at first. Check that they show when someone uses the page.`);
    else out.push(`${where}: ${say}`);
  };
  if ("to" in pages.website && pages.website.to) check.push(`Your website: ${f.website} only sends visitors on to ${pages.website.to}. If that is your real website, give that address.`);
  look(privacy, "Your privacy page", saysNotSold, `we don't see that phone numbers aren't sold or shared. Add: “${PRIVACY_WORDS}”`);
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

const e = escapeHtml;
const listed = (l: string[]) => (l.length > 1 ? `${l.slice(0, -1).join(", ")} and ${l.at(-1)}` : l[0]);
const formPage = (title: string, body: string) => page(title, `<style>${FORM_COLORS}${FORM_CSS}</style><div class="form">${body}</div>`);

export interface View {
  title: string;
  t: TextingRow | null;
  facts: Partial<Facts>;
  errors: Record<string, string>;
  /** The answers the founder's AI filled in */
  ai: Set<string>;
  /** Said above everything */
  top?: string;
  /** Just opened: what is missing isn't a mistake */
  opened?: boolean;
  /** Where what was on record comes from, per answer */
  from?: Filled["from"];
  /** The company's live addresses, when nothing says which one is its website */
  choice?: Website["choice"];
  /** The boxes of our texts open: something in them must change */
  openTexts?: boolean;
  draft?: Parameters<typeof fromDraft>[1];
  /** Hidden fields while the texts aren't shown */
  carry?: [string, string][];
  /** Nothing missing: the texts, the price and the yes */
  ready?: { texts: Texts; /** Those the founder's AI wrote, by name */ byAI: string[]; /** Ours, from these answers */ ours: Texts; stale: Stale; quote: Quote; hidden: [string, string][]; missing: { fix: string[]; check: string[] } };
}
/** What a page without the texts takes along (texting-keep.ts) */
const CARRIED = ["had", "made", "stale", "description", "flow", "sample", "confirm", "ours"];
const hiddenHTML = (l: [string, string][]) => l.map(([k, v]) => `<input type="hidden" name="${k}" value="${e(v)}">`).join("");
/** At most this many missing answers come together on top; with more, the parts open whole */
const FEW = 8;

export function formHTML(v: View): string {
  const { facts: f, errors, ready: x, t } = v;
  const wrong = Object.keys(errors);
  const few = wrong.length > 0 && wrong.length <= FEW;
  const draw = (l: FormField[]) =>
    // A default of readFacts for a list nobody picked from isn't an answer
    `<div class="grid">${l.map((d) => fieldHTML(d.name === "website" && v.choice?.length && !f.website ? { ...d, half: undefined, hint: `Fill in the one your customers know: ${v.choice.map((c) => `${c.url} (${c.what})`).join("; ")}.` } : d, { value: errors[d.name] === "Pick one." ? "" : (f[d.name as keyof Facts] as string | string[] | undefined), error: v.opened && !hasAnswer(f, d.name, errors) ? undefined : errors[d.name], ai: v.ai.has(d.name) && hasAnswer(f, d.name, errors) })).join("")}</div>`;
  const part = (id: "business" | "texts") => {
    const p = PARTS.find((y) => y.id === id)!;
    const shown = p.fields.filter((d) => !(few && errors[d.name]));
    const ai = shown.some((d) => v.ai.has(d.name));
    const known = [...new Set(shown.flatMap((d) => (hasAnswer(f, d.name, errors) && v.from?.[d.name]) || []))];
    const from = [...known, ...(ai ? ["your AI"] : [])];
    const tag = from.length ? `${known.length ? `From ${e(listed(from))}` : "Filled in by your AI"}, please check` : "";
    const top = `<div class="top"><h2 id="${id}">${p.title}</h2>${tag ? `<span class="tag">${tag}</span>` : ""}</div>`;
    return `<section aria-labelledby="${id}">${top}${wrong.length > FEW ? draw(shown) : `${id === "business" ? businessHTML(f, errors) : textsHTML(f, errors)}<details><summary>Change ${id === "business" ? "the business" : "these answers"}</summary>${draw(shown)}</details>`}</section>`;
  };
  const missing = few
    ? `<section aria-labelledby="missing"><div class="top"><h2 id="missing">${v.opened ? "Still needed" : "Please look at this again"}</h2></div>${draw(TEXTING_FORM.fields.filter((d) => errors[d.name]))}</section>`
    : "";
  const next = `<div class="acts"><button type="submit" name="go" value="review">Show the texts and the price</button></div><p class="note">Nothing is paid or sent before you say yes.</p>`;
  return formPage(
    v.title,
    `<h1>${e(v.title)}</h1>
<p class="lead">US carriers want to know who texts and why. ${x ? "Check this page, say yes once, and we do the rest." : "Fill this in once; we do the rest."}${x ? ` It costs ${money(x.quote.totalUsd)} for the start, then ${money(x.quote.monthlyUsd)} a month.` : ""} Receiving texts works without this.</p>
${t?.state === "fix" && t.problem ? `<div class="say pre" role="alert">${e(t.problem)}</div>` : ""}${v.top ? `<div class="say" role="alert">${e(v.top)}</div>` : ""}${wrong.length && !v.opened ? `<div class="say bad" role="alert">Some answers need another look.</div>` : ""}
${x ? fixHTML(x.missing) : ""}
<form method="post" novalidate>${enterGoes("go", "review")}${hiddenHTML(x ? x.hidden : (v.carry ?? []))}
${x ? staleHTML(x) : ""}${missing}${part("business")}${part("texts")}
${x ? readyHTML(f as Facts, x, !!v.openTexts) : next}
<p class="note">What you fill in here is kept encrypted, and forgotten once texting is on or after ${FACTS_KEEP_DAYS} days. Your saved company details stay until you delete them on the domains page.</p>
</form>${t?.state === "fix" ? STOP_FORM : ""}`
  );
}

/** Filled in with something, right or wrong */
const hasAnswer = (f: Partial<Facts>, k: string, errors: Record<string, string>) => errors[k] !== "Pick one." && ([] as string[]).concat((f as Record<string, string | string[]>)[k] ?? []).some(Boolean);

/** Rows of a summary; what is missing is asked elsewhere */
const rows = (l: [string, string | undefined | false][]) => `<dl>${l.filter(([, v]) => v).map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}</dl>`;
const joined = (l: (string | undefined | false)[], by = ", ") => l.filter(Boolean).map((v) => e(String(v))).join(by);

function businessHTML(f: Partial<Facts>, errors: Record<string, string>): string {
  const ok = <T>(k: keyof Facts, v: T) => (errors[k] ? undefined : v);
  return rows([
    ["Business", joined([f.legalName, f.tradeName && `known as ${f.tradeName}`])],
    ["Kind", joined([ok("kind", f.kind && KINDS[f.kind]?.label), ok("industry", f.industry && f.industry.charAt(0) + f.industry.slice(1).toLowerCase().replace(/_/g, " "))], " · ")],
    ["Tax number", joined([f.regNumber])],
    ["Address", joined([f.street, f.city, [f.region, f.postal].filter(Boolean).join(" "), ok("country", f.country && countryName(f.country))])],
    ["Website", joined([f.website])],
    ["Represented by", joined([[f.firstName, f.lastName].filter(Boolean).join(" "), ok("role", f.role)])],
    ["Contact", joined([f.email, f.phone], " · ")]
  ]);
}

function textsHTML(f: Partial<Facts>, errors: Record<string, string>): string {
  const ok = <T>(k: keyof Facts, v: T) => (errors[k] ? undefined : v);
  return rows([
    ["What", joined((f.uses ?? []).map((u) => USES[u]?.label), "<br>")],
    ["To whom", joined([f.about])],
    ["How many", joined([ok("volume", f.volume && `about ${f.volume} a month`)])],
    ["They agree", joined([ok("optIn", f.optIn && OPT_INS[f.optIn]?.label), f.optInUrl], "<br>")],
    ["Privacy, terms", joined([f.privacyUrl, f.termsUrl], "<br>")]
  ]);
}

const fixHTML = (m: { fix: string[]; check: string[] }) =>
  ([["Fix this first, or the carriers will likely say no:", m.fix], ["Check this:", m.check]] as const).map(([say, l]) => (l.length ? `<div class="say"><b>${say}</b><ul>${l.map((y) => `<li>${e(y)}</li>`).join("")}</ul></div>` : "")).join("");

const PART_SAID: Record<Part, string> = { description: "What you text about", flow: "How people agree", samples: "Example texts", confirm: "The text that confirms it" };
/** Texts of theirs that stayed while an answer changed, with ours to take instead */
function staleHTML({ ours, stale }: NonNullable<View["ready"]>): string {
  const parts = Object.keys(stale) as Part[];
  if (!parts.length) return "";
  const why = [...new Set(parts.flatMap((p) => stale[p]!.why))].map(sayAnswer);
  return `<div class="say"><b>Do these texts still match your answers?</b><p>You changed ${listed(why)}. We kept what you or your AI wrote for the carriers. A yes sends it as it is below. Read it again and change it there, or tick ours, made from your answers as they are now, and press “Update the texts and the price”.</p>
${parts.map((p) => `<label class="pick"><input type="checkbox" name="ours" value="${p}"> <span><b>${PART_SAID[p]}: use ours</b>${([] as string[]).concat(ours[p]).map((y) => `<br>${e(y)}`).join("")}</span></label>`).join("")}</div>`;
}

function readyHTML(f: Facts, { texts: x, byAI, quote: q }: NonNullable<View["ready"]>, open: boolean): string {
  const cost = (l: Quote["once"], when: string) => l.map((r) => `<tr><td>${e(r.what)}<small>${when}</small></td><td>${money(r.usd)}</td></tr>`).join("");
  const area = (name: string, label: string, value: string, n = "", max: number = TEXTS_MAX.description) =>
    `<div class="f"><label for="t-${name}${n}">${label}</label><textarea id="t-${name}${n}" name="${name}" maxlength="${max}">${e(value)}</textarea></div>`;
  return `<section aria-labelledby="read"><div class="top"><h2 id="read">What the carriers read</h2></div>
<p class="note">${byAI.length ? `Your AI wrote ${listed(byAI)}; we wrote the rest from your answers.` : "We wrote this from your answers."} Please read all of it.</p>
<h3>The words people agree to</h3>
<blockquote>${e(consentWords(f))}</blockquote>
<p class="note">${f.consent ? "Your own words. Keep them exactly like this" : "Put exactly these words"} ${f.optIn === "web" ? "next to the box in your form" : f.optIn === "paper" ? "on the form" : f.optIn === "text" ? "where you show your number" : "in what you say"}.</p>
${rows([["What you text about", e(x.description)], ["How people agree", e(x.flow)], ...x.samples.map((s, i): [string, string] => [`Example text ${i + 1}`, e(s)]), ["The text that confirms it", e(x.confirm)], ["The answer to HELP", q.route === "tollfree" && e(helpText(f))]])}
<p class="note after">Square brackets are what changes per person.</p>
<details${open ? " open" : ""}><summary>Change these texts</summary><div class="grid">
${area("description", "What you text about", x.description)}
${area("flow", "How people agree", x.flow, "", TEXTS_MAX.flow)}
${x.samples.map((s, i) => area("sample", `Example text ${i + 1}`, s, String(i + 1), TEXTS_MAX.sample)).join("")}
${area("confirm", "The text that confirms it", x.confirm, "", TEXTS_MAX.confirm)}
</div></details></section>
<section aria-labelledby="price"><div class="top"><h2 id="price">The number and the price</h2></div>
<p>${e(q.why)}${q.number ? ` The number: ${e(q.number)}.` : " We get a new number for you."}</p>
${q.other ? `<p class="note">${e(q.other)}</p>` : ""}
<table>${cost(q.once, "once")}${cost(q.monthly, "every month")}<tr><td>From your wallet for the start<small>${q.onceUsd ? `${money(q.onceUsd)} once and ` : ""}${money(q.monthlyUsd)} for the first month</small></td><td>${money(q.totalUsd)}</td></tr></table>
<p class="note">${e(q.perText)} These are Twilio's prices and the carriers' with our 10%.${q.fees.length ? " The carriers don't give a fee back when they say no." : ""}</p>
<p><b>Waiting time:</b> ${e(q.waiting)} We mail you when it works, or when something must change.</p></section>
<div class="acts"><button type="submit" name="go" value="yes">Yes, register us for ${money(q.totalUsd)}</button><button type="submit" class="quiet" name="go" value="review">Update the texts and the price</button></div>
<p class="note">Changed an answer above? Then you see the new texts and price first; nothing starts before your yes to those.</p>`;
}

function statusHTML(title: string, t: TextingRow): string {
  const line = textingText(t);
  const number = numberOf(t);
  return formPage(
    title,
    `<h1>${e(title)}</h1><p>${e(line.charAt(0).toUpperCase() + line.slice(1))}.</p>
${t.state === "live" ? "" : `<p class="note">You don't have to do anything: we mail you when texting works, or when something must change.${number ? ` ${e(number)} can already receive texts.` : ""}</p>`}
<p class="note">Text only people who agreed to it. Someone who replies STOP gets no more texts from you: that works by itself.</p>
${handedOver(t) ? `<div class="say">This was registered by the owner before you, in the name of their business. If the business changed, stop it and register your own: the carriers want to know who really sends the texts.</div>` : ""}
<p class="note">To change the texts or the business: stop the registration, then register again.</p>${STOP_FORM}`
  );
}

const STOP_FORM = `<form method="post"><p><button type="submit" class="quiet" name="go" value="stop">Stop texting US numbers ...</button></p></form>`;

function stopHTML(t: TextingRow): string {
  const again = money(cents(TEXTING_FEES.campaign));
  return formPage(
    "Stop texting US numbers?",
    `<h1>Stop texting US numbers?</h1>
<p>${t.route === "local" ? `The registration with the carriers ends at once, and so does its ${money(cents(TEXTING_FEES.monthly))} a month (a month that has begun is not given back).` : "The carriers' yes to your texts ends at once."} After that US carriers refuse your texts. This can't be undone: registering again ${t.route === "local" ? `costs the check of your texts again (${again})` : "is free"} and takes the waiting time again.</p>
<p class="note">Your numbers stay, with their own monthly price, and still get calls and texts. Fees already paid to the carriers aren't given back.</p>
<form method="post">
${t.route === "local" && !handedOver(t) ? `<label class="pick"><input type="checkbox" name="business" value="changed"> The business itself changed (its name or tax number): register it anew next time too (${money(cents(TEXTING_FEES.brand))})</label>` : ""}
<p><button type="submit" name="go" value="stop-yes">Yes, stop it</button></p>
</form>
<p class="note"><a href="">No, go back</a></p>`
  );
}
