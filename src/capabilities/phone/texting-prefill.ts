// The texting registration filled in before the founder opens it
// (texting-page.ts): its fields, declared once for the page, the founder's AI
// and its draft (platform/form-prefill.ts); what the company has on record;
// and what the AI is told (setupPhone a2p, campaign).
//
// Who the business is comes from its saved details (company-identity.ts),
// which only the owner reads and changes; what they text about from the
// draft, forms/texting.json, which can also hold the texts for the carriers.
// The owner's AI sees what is filled in and where each answer comes from, so
// it can check them with the founder: never what the founder typed on the page
// (that is kept encrypted), nor what came back from Twilio (the same answers).
import { LEGAL_NAME_MAX, getIdentity, mergedIdentity, saveIdentity, type SavedIdentity } from "../../platform/company-identity";
import { draftOf, draftPath, fieldsForAI, type Answers, type Draft, type FormField, type FormSpec } from "../../platform/form-prefill";
import { wrapUntrusted } from "../../platform/cards";
import { money } from "../payments/wallet";
import { countryName } from "../payments/stripe-countries";
import { activeAccount, phoneAccount, type PhoneEnv } from "./phone";
import { bundleItems, records } from "./phone-compliance";
import { textingRow, textingText, type TextingRow } from "./texting-line";
import { EXTRA_VETTING, INDUSTRIES, KINDS, OPT_INS, ROLES, TEXTS_MAX, USES, VOLUMES, consentWords, draftTexts, factsOf, helpText, pageLink, quoteTexting, readFacts, readTexts, routeFor, type Facts, type Kind, type Texts } from "./texting";
import { websiteOf, type Self, type Website } from "./texting-website";
import { twilio, TwilioError, TWILIO_HOSTS, type TwilioCreds } from "./twilio";

const COUNTRIES = "AD AE AG AL AM AR AT AU AZ BA BB BD BE BG BH BM BN BO BR BS BW BZ CA CH CI CL CM CO CR CY CZ DE DK DO EC EE EG ES FI FJ FR GB GE GH GI GR GT HK HN HR HU ID IE IL IN IS IT JM JO JP KE KH KR KW KY KZ LB LI LK LT LU LV MA MC MD ME MK MN MO MT MU MX MY NA NG NI NL NO NP NZ OM PA PE PH PK PL PR PT PY QA RO RS RW SA SE SG SI SK SN SV TH TN TR TT TW TZ UA UG US UY UZ VN ZA ZM".split(" ");
const words = (s: string) => s.charAt(0) + s.slice(1).toLowerCase().replace(/_/g, " ");
type Name = keyof Facts & string;
type Field = FormField & { name: Name };

const ROLE_HINT = "“Founder” isn't one the carriers know: pick CEO if you run the company, Director if the register lists you as one, else Other.";
/** The page's parts, each with its fields */
export const PARTS: { id: "business" | "texts"; title: string; fields: Field[] }[] = [
  {
    id: "business",
    title: "The business",
    fields: [
      { name: "kind", label: "Legal form", kind: "pick", options: Object.entries(KINDS).map(([k, v]) => [k, v.label]), saved: true },
      { name: "legalName", label: "Legal name", hint: "Letter for letter as on the register's or tax office's document. Just you: your own name.", max: LEGAL_NAME_MAX, saved: true, auto: "organization" },
      { name: "tradeName", label: "Trade name", hint: "Only if customers know you by another name.", max: 120, saved: true, optional: true, half: true },
      { name: "regNumber", label: "Tax or registration number", hint: "US: the EIN. Canada: the Business Number. Elsewhere: VAT or company register number.", means: "The business's tax or registration number (US: EIN; Canada: Business Number; elsewhere: VAT or company register number). Not for a person without one, and never a person's own (SSN)", max: 40, saved: true, half: true },
      { name: "industry", label: "Industry", kind: "pick", options: INDUSTRIES.map((i) => [i, words(i)]), half: true },
      { name: "website", label: "Website", means: "The website: opens for everyone and shows the business's name", max: 200, half: true },
      { name: "street", label: "Registered address", hint: "Street and number", means: "Street and number of the registered address", max: 200, saved: true, auto: "street-address" },
      { name: "city", label: "City", max: 100, saved: true, half: true, auto: "address-level2" },
      { name: "postal", label: "Postal code", max: 20, saved: true, half: true, auto: "postal-code" },
      { name: "region", label: "State or province", means: "State, province or region; US and Canada: two letters, like CA", max: 60, saved: true, half: true, auto: "address-level1" },
      { name: "country", label: "Country", means: "Country, two letters", kind: "pick", options: COUNTRIES.map((c): [string, string] => [c, countryName(c)]).sort((x, y) => x[1].localeCompare(y[1])), saved: true, half: true, auto: "country" },
      { name: "firstName", label: "First name", means: "First name of who represents the business", max: 60, saved: true, half: true, auto: "given-name" },
      { name: "lastName", label: "Last name", means: "Their last name", max: 60, saved: true, half: true, auto: "family-name" },
      { name: "role", label: "Role of who represents it", hint: ROLE_HINT, kind: "pick", options: ROLES.map((r) => [r, r === "GM" ? "General manager" : r === "VP" ? "Vice president" : r]), saved: true },
      { name: "email", label: "Email", hint: "Best at the business's own domain", means: "Their email, best at the business's own domain", type: "email", max: 120, saved: true, half: true, auto: "email" },
      { name: "phone", label: "Phone", hint: "With the country code, like +14155550123", means: "Their phone, with the country code", type: "tel", max: 30, saved: true, half: true, auto: "tel" }
    ]
  },
  {
    id: "texts",
    title: "The texts",
    fields: [
      { name: "uses", label: "What do you text?", kind: "many", options: Object.entries(USES).map(([k, u]) => [k, u.label]) },
      { name: "about", label: "Whom do you text, and about what?", hint: "One or two sentences, in your own words.", means: "Whom they text and about what: one or two sentences, in the founder's own words", kind: "area", max: 600 },
      { name: "volume", label: "Texts a month, about", kind: "pick", options: VOLUMES.map((v) => [v, v]), half: true },
      { name: "optIn", label: "How do people agree?", kind: "pick", options: Object.entries(OPT_INS).map(([k, o]) => [k, o.label]), half: true },
      { name: "optInUrl", label: "Where can the carriers see how people agree?", hint: "The page with the form or the number. In person or on paper: a public link to the words, or a photo of the form.", max: 400 },
      { name: "consent", label: "The words people agree to", hint: "Already on that page? Paste them exactly, links written out: the carriers compare. Not yet: leave it empty, and use ours.", means: "The exact words on their page that people agree to, links written out; leave out when there are none yet", kind: "area", max: 900, optional: true },
      { name: "privacyUrl", label: "Privacy page", means: "The privacy page their form links to", max: 400, half: true },
      { name: "termsUrl", label: "Terms page", means: "The terms page their form links to", max: 400, half: true },
      { name: "number", label: "The number", kind: "radio", means: "Which number; leave it out unless the founder asked for one. auto: a normal US number for a business in the US or Canada with a tax number, a toll-free one for everyone else", options: [["auto", "Pick what fits best"], ["local", "A normal US number"], ["tollfree", "A US toll-free number, like 833"]], optional: true }
    ]
  }
];
export const TEXTING_FORM: FormSpec = { id: "texting", fields: PARTS.flatMap((p) => p.fields) };

/** What the carriers read, as the AI may write it in the draft; without them we write it from the answers (draftTexts). The page shows them, whoever wrote them, before the yes */
const TEXTS = [
  { name: "description", label: "What you text about", means: `What the company texts about and to whom, for the carriers: at least 40 characters, who sends it by its legal name`, kind: "area", max: TEXTS_MAX.description, optional: true },
  { name: "samples", label: "Example texts", means: `Example texts as they really go out, each starting with the business's name, [square brackets] for what changes per person, at least one with "Reply STOP to unsubscribe."; 20 to ${TEXTS_MAX.sample} characters each`, kind: "list", max: TEXTS_MAX.sample, optional: true },
  { name: "confirm", label: "The text that confirms it", means: `The first text someone gets after they agreed: the business's name, how often, "Message and data rates may apply", "Reply HELP for help, STOP to opt out"; at most ${TEXTS_MAX.confirm} characters`, kind: "area", max: TEXTS_MAX.confirm, optional: true }
] as const satisfies readonly (FormField & { name: keyof Texts })[];
const TEXT_NAMES: readonly string[] = TEXTS.map((t) => t.name);
/** What a draft may hold: the form's answers, and those texts */
export const TEXTING_DRAFT: FormSpec = { id: TEXTING_FORM.id, fields: [...TEXTING_FORM.fields, ...TEXTS] };

/** The draft's texts that pass the check typed ones get, and what is wrong with the others */
export function textsOfDraft(draft: Draft): { texts: Partial<Texts>; wrong: string[] } {
  const [get, all] = reader(draft.answers);
  const read = readTexts(get, (k) => (k === "sample" ? all("samples") : []));
  const has = TEXTS.map((t) => t.name).filter((k) => draft.answers[k] !== undefined);
  return { texts: Object.fromEntries(has.filter((k) => !read.wrong[k]).map((k) => [k, read.texts[k]])), wrong: has.filter((k) => read.wrong[k]).map((k) => `${k} (${read.wrong[k]})`) };
}
/** Which texts are the draft's, as the page names them */
export const byDraft = (texts: Texts, draft: Draft): string[] => {
  const own = textsOfDraft(draft).texts;
  return TEXTS.filter(({ name }) => own[name] !== undefined && JSON.stringify(own[name]) === JSON.stringify(texts[name])).map((t) => t.label.toLowerCase());
};

/** Answers as readFacts asks for them */
export const reader = (a: Answers | Partial<Facts>): [(k: string) => string, (k: string) => string[]] => {
  const all = (k: string) => ([] as string[]).concat((a as Answers)[k] ?? []);
  return [(k) => all(k)[0] ?? "", all];
};

// ---------- What is on record ----------

const ENTITY: Name[] = ["legalName", "tradeName", "kind", "regNumber"];
const ADDRESS: Name[] = ["street", "city", "region", "postal", "country"];
const PERSON: Name[] = ["firstName", "lastName", "role", "email", "phone"];
const same = (a: unknown, b: unknown) => String(a ?? "").trim().toLowerCase() === String(b ?? "").trim().toLowerCase();

/** Per answer where it comes from, as the page says it */
type From = Partial<Record<Name, string>>;
interface Known {
  facts: Partial<Facts>;
  from: From;
}

/** `next` over what was known. Another business takes away all of the one
 *  before, its address too; another address or person replaces the whole of it:
 *  no number of one goes with the name of another. */
function over(known: Known, next: Partial<Facts>, source: string): Known {
  const facts: Record<string, unknown> = { ...known.facts };
  const from: From = { ...known.from };
  const n = next as Record<string, unknown>;
  for (const [part, by] of [[[...ENTITY, ...ADDRESS], ["legalName"]], [ADDRESS, ["street"]], [PERSON, ["firstName", "lastName"]]] as [Name[], Name[]][])
    if (by.some((k) => n[k] && facts[k] && !same(n[k], facts[k])))
      for (const k of part) {
        delete facts[k];
        delete from[k];
      }
  for (const [k, v] of Object.entries(n))
    if (v) {
      facts[k] = v;
      from[k as Name] = source;
    }
  return { facts: facts as Partial<Facts>, from };
}

/** The saved details as this form's answers */
function ofIdentity(i: SavedIdentity): Partial<Facts> {
  const [first, ...rest] = (i.name ?? "").split(" ");
  const person = i.legalForm === "person";
  return {
    legalName: person ? i.name : i.organization,
    tradeName: i.tradeName,
    kind: i.legalForm as Kind | undefined,
    regNumber: person ? undefined : i.registrationNumber,
    street: i.street, city: i.city, region: i.state, postal: i.postalCode, country: i.country,
    firstName: first, lastName: rest.join(" "), role: i.role, email: i.email, phone: i.phone
  };
}

/** What the company has on record, for the founder to check. Never a guess:
 *  what isn't known stays empty. The later one counts: the owner's account, the
 *  details they saved for another company of theirs, a profile made at Twilio
 *  before, this company's own saved details. A handover takes the last two away
 *  (handover.ts). Not the ads profile's tax number: that has no name with it
 *  and stays after a handover, so nothing says whose it is. drafted: the draft
 *  names the website, so it isn't looked for. */
export async function knownFacts(env: PhoneEnv, companyId: string, userId: string, self: Self, drafted: boolean): Promise<Known & { sameAs?: string; choice?: Website["choice"] }> {
  const db = env.DB;
  const [u, saved] = await Promise.all([
    db.prepare(`SELECT name, email FROM "user" WHERE id = ?`).bind(userId).first<{ name: string | null; email: string | null }>(),
    getIdentity(db, companyId)
  ]);
  const [first, ...rest] = (u?.name ?? "").trim().split(/\s+/);
  let out = over({ facts: {}, from: {} }, { firstName: first || "", lastName: rest.join(" "), email: u?.email ?? "" }, "your account");
  if (saved?.sameAs) out = over(out, ofIdentity(saved), `the saved details of ${saved.sameAs}`);
  out = over(out, await profileFacts(env, companyId), AT_TWILIO);
  if (saved && !saved.sameAs) out = over(out, ofIdentity(saved), "your saved details");
  const { site, choice } = drafted || out.facts.website ? ({} as Website) : await websiteOf(env, companyId, saved?.sameAs ? [] : [saved?.email], self);
  if (site) out = over(out, { website: site.url }, site.from);
  return { ...out, ...(choice ? { choice } : {}), ...(saved?.sameAs && Object.values(out.from).some((f) => f.endsWith(` of ${saved.sameAs}`)) ? { sameAs: saved.sameAs } : {}) };
}

const AT_TWILIO = "your business profile at Twilio";
/** A profile made earlier (calls with a checked caller ID, or a registration before): its facts */
async function profileFacts(env: PhoneEnv, companyId: string): Promise<Partial<Facts>> {
  const out: Partial<Facts> = {};
  const profile = (await records(env.DB, companyId, "profile")).at(-1);
  const a = profile && (await phoneAccount(env.DB, companyId)) ? await activeAccount(env, companyId) : null;
  if (!a || "error" in a || !profile) return out;
  try {
    for (const i of await bundleItems(a.creds, `${TWILIO_HOSTS.trusthub}/CustomerProfiles/${profile.sid}`)) {
      const v = i.attributes;
      if (i.type === "customer_profile_business_information") Object.assign(out, { legalName: v.business_name, regNumber: v.business_registration_number, industry: v.business_industry, website: v.website_url });
      if (i.type === "authorized_representative_1") Object.assign(out, { firstName: v.first_name, lastName: v.last_name, email: v.email, phone: v.phone_number, role: v.job_position });
      const ad = i.type === "customer_profile_address" ? String(v.address_sids || "") : "";
      if (/^AD[0-9a-f]{32}$/.test(ad)) {
        const x = await twilio(a.creds, "GET", `${TWILIO_HOSTS.api}/Accounts/${a.creds.user}/Addresses/${ad}.json`);
        Object.assign(out, { street: x.street, city: x.city, region: x.region, postal: x.postal_code, country: x.iso_country });
      }
    }
  } catch (e) {
    console.error("texting: known facts not read", companyId, e instanceof TwilioError ? e.status : "error");
  }
  return out;
}

export interface Filled {
  answers: Partial<Facts>;
  draft: Draft;
  /** The founder sent the form before: only what they typed counts */
  typed: boolean;
  /** Where the answers on record come from (not the draft's) */
  from: From;
  sameAs?: string;
  /** The live addresses, when nothing says which one is the website */
  choice?: Website["choice"];
}

/** The form as it opens: what the founder filled in before; else what is on record, with the AI's draft */
export async function filledIn(env: PhoneEnv, companyId: string, userId: string, t: TextingRow | null, self: Self): Promise<Filled> {
  const typed = t?.user_id === userId ? await factsOf(env, t) : null;
  const draft = await draftOf(env, companyId, TEXTING_DRAFT);
  if (typed) return { answers: typed, draft, typed: true, from: {} };
  const known = await knownFacts(env, companyId, userId, self, !!draft.answers.website);
  for (const k of Object.keys(draft.answers) as Name[]) delete known.from[k];
  return { answers: { number: "auto", ...known.facts, ...(Object.fromEntries(Object.entries(draft.answers).filter(([k]) => !TEXT_NAMES.includes(k))) as Partial<Facts>) }, draft, typed: false, from: known.from, ...(known.choice ? { choice: known.choice } : {}), ...(known.sameAs ? { sameAs: known.sameAs } : {}) };
}

/** The fields that still have the draft's answer (as the page's form cleans it) */
export function fromDraft(facts: Partial<Facts>, draft: Draft): Set<string> {
  const names = Object.keys(draft.answers).filter((k) => !TEXT_NAMES.includes(k)) as Name[];
  if (!names.length) return new Set();
  const clean = readFacts(...reader(draft.answers)).facts;
  return new Set(names.filter((k) => JSON.stringify(clean[k]) === JSON.stringify(facts[k])));
}

// ---------- What the founder's AI sees ----------

/** setupPhone a2p `fields`: who the business is, into its saved details, by
 *  the names this form has. Checked and kept as updateCompany identity is. */
async function saveDetails(env: PhoneEnv, companyId: string, f: Record<string, string | string[]>): Promise<{ saved?: string[]; notSaved?: Record<string, string>; error?: string }> {
  const specs = TEXTING_FORM.fields.filter((x) => x.saved && typeof f[x.name] === "string");
  if (!specs.length) return {};
  const long = specs.filter((x) => String(f[x.name]).length > (x.max ?? 200));
  if (long.length) return { error: `Not saved: ${long.map((x) => `${x.name} at most ${x.max ?? 200} characters`).join(", ")}.` };
  const names = specs.map((x) => x.name as Name);
  const v = (k: Name) => (names.includes(k) ? String(f[k]) : undefined);
  if (v("role") && !(ROLES as readonly string[]).includes(v("role")!)) return { error: `role: one of ${ROLES.join(", ")}.` };
  if ((v("firstName") === undefined) !== (v("lastName") === undefined)) return { error: "firstName and lastName: both." };
  const name = v("firstName") === undefined ? undefined : `${v("firstName")} ${v("lastName")}`;
  if (name && name.length > 100) return { error: "Not saved: firstName and lastName at most 100 characters together." };
  const notSaved: Record<string, string> = {};
  // Just a person: the organization on record stays as it is (it can be a domain's holder)
  if (v("kind") === "person") {
    if (v("legalName")) notSaved.legalName = "a person's legal name is firstName and lastName";
    if (v("regNumber")) notSaved.regNumber = "a person without a business has none here";
  }
  // ... but the trade name of a company isn't that person's
  const now = await getIdentity(env.DB, companyId);
  const drops = v("kind") === "person" && v("tradeName") === undefined && now?.legalForm !== "person" && !!now?.tradeName && !now.sameAs;
  if (drops) notSaved.tradeName = "the company's was taken away: give the person's own, if there is one";
  const kept = (k: Name) => (notSaved[k] || (v("kind") === "person" && !v(k)) ? undefined : v(k));
  const patch: Record<string, unknown> = {
    name,
    organization: kept("legalName"),
    legalForm: v("kind"), registrationNumber: kept("regNumber"), tradeName: drops ? "" : v("tradeName"), role: v("role"),
    email: v("email"), phone: v("phone"), street: v("street"), city: v("city"), postalCode: v("postal"), state: v("region"), country: v("country")
  };
  const r = await mergedIdentity(env.DB, companyId, patch);
  if ("error" in r) return { error: `Not saved: ${r.error}` };
  if (!(await saveIdentity(env.DB, companyId, r.identity, "agent")))
    for (const k of ["kind", "regNumber", "role", "tradeName"] as Name[]) if (v(k)) notSaved[k] ??= "can't be saved yet: the founder fills it in on the page";
  return { saved: names.filter((n) => v(n) && !notSaved[n]), ...(Object.keys(notSaved).length ? { notSaved } : {}) };
}

/** Both kinds of number, before anybody opens the page: what each costs from the wallet and how long it takes */
async function routesFor(env: PhoneEnv, companyId: string, creds: TwilioCreds, facts: Facts, known: { kind: boolean; country: boolean }) {
  const hub = !!env.TWILIO_PRIMARY_PROFILE_SID;
  const abroad = known.country && facts.country !== "US" && facts.country !== "CA";
  const about = { local: `A normal US number of the company's own, up to about 6,000 texts a day.${abroad ? ` ${EXTRA_VETTING}` : ""}`, tollfree: "A US toll-free number, like 833: one check, no registration fee, for a business from any country or one person without a tax number." };
  const one = async (route: "local" | "tollfree") => {
    if (routeFor({ ...facts, number: route }, hub) !== route) return "Not possible: a normal US number needs a business with a tax number.";
    const q = await quoteTexting(env, companyId, creds, { ...facts, number: route });
    if ("error" in q) return q.error;
    return { is: about[route], start: `${money(q.totalUsd)} from the wallet, the first month in it${q.fees.length ? "; the carriers keep their part when they say no" : ""}`, then: `${money(q.monthlyUsd)} a month`, waiting: q.waiting, perText: q.perText };
  };
  const [local, tollfree] = await Promise.all([one("local"), one("tollfree")]);
  const same = typeof local === "object" && typeof tollfree === "object" ? local.perText : undefined;
  const less = (r: typeof local) => (same && typeof r === "object" ? { ...r, perText: undefined } : r);
  return {
    ...(known.kind && known.country ? { picked: routeFor(facts, hub) } : { picked: "Depends on the legal form and the country." }),
    local: less(local),
    tollfree: less(tollfree),
    ...(same ? { perText: same } : {})
  };
}

/** The founder's AI asked (setupPhone a2p or campaign): where it stands, the
 *  page, and while it is open what to fill in before they get the link.
 *  owner: with the values that are filled in, not only their names. */
export async function textingHelp(env: PhoneEnv, companyId: string, creds: TwilioCreds, fields: Record<string, string | string[]> | null | undefined, asOwner: boolean, self?: Self) {
  const owner = (await env.DB.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(companyId).first<{ user_id: string }>())?.user_id ?? "";
  const details = fields ? await saveDetails(env, companyId, fields) : {};
  const t = await textingRow(env.DB, companyId);
  const base = { ...details, texting: textingText(t), page: await pageLink(env, companyId) };
  if (t && t.state !== "draft" && t.state !== "fix") return { ...base, note: "Nothing to do: it goes on by itself, and mails the founder when texting is on or something must change." };
  const { answers, draft, typed, sameAs, from, choice } = await filledIn(env, companyId, owner, t, self);
  const { facts, errors } = readFacts(...reader(answers));
  const done = TEXTING_FORM.fields.map((f) => f.name as Name).filter((k) => reader(answers)[1](k).some(Boolean) && !errors[k]);
  const { ignored, error } = draft;
  const own = textsOfDraft(draft);
  const ours = TEXTS.filter((x) => !own.texts[x.name]);
  const wrong = [...ignored.wrong.map((k) => `${k} (not an allowed answer, or too long)`), ...own.wrong];
  const missing = Object.keys(errors).length > 0;
  const show = asOwner && !typed;
  // Per source, what it filled in
  const filled: Record<string, unknown> = {};
  if (show) {
    for (const k of done) if (from[k] && from[k] !== AT_TWILIO) ((filled[from[k]!] ??= {}) as Record<string, unknown>)[k] = facts[k];
    const theirs = done.filter((k) => from[k] === AT_TWILIO);
    if (theirs.length) filled[AT_TWILIO] = `${theirs.join(", ")}: not shown here, the founder checks them on the page`;
    const used = [...done.filter((k) => draft.answers[k] !== undefined).map((k) => [k, facts[k]]), ...Object.entries(own.texts)];
    // Everyone in the team can write that file
    if (used.length) filled["the draft"] = wrapUntrusted(draftPath(TEXTING_FORM), JSON.stringify(Object.fromEntries(used), null, 1));
  }
  // What the page will show, once it is complete; nothing of what is at Twilio
  const texts = show && !missing && !Object.values(from).includes(AT_TWILIO) ? { ...draftTexts(facts), ...own.texts, wordsPeopleAgreeTo: consentWords(facts), ...(routeFor(facts, !!env.TWILIO_PRIMARY_PROFILE_SID) === "tollfree" ? { answerToHelp: helpText(facts) } : {}) } : null;
  return {
    ...base,
    note:
      "Prefill it, then give the founder the page last: signed in as the owner they check everything, see the texts for the carriers, the price and the waiting time, and say yes once; you can't send it for them. After that it goes on by itself and mails them. " +
      "Only what the founder said or what is on record; never guess a legal name, number or address. Receiving texts works without this. Their website's part first: skill add-phone, Texting US numbers.",
    routes: { tellFirst: "Tell the founder the price and the waiting time before you give them the page.", ...(await routesFor(env, companyId, creds, facts, { kind: !errors.kind, country: !errors.country })) },
    form: {
      ...(typed ? { filledInBefore: "The founder filled this in on the page themselves, so what they typed isn't shown here and a draft changes nothing any more. Tell them what to change there." } : {}),
      filledIn: show ? filled : done,
      ...(show && done.length ? { check: `Read the names, role, address, email, phone and number in filledIn to the founder and ask if they are right for this company: what is on record can be old or another person's. The role: ${ROLE_HINT} Wrong: save the right ones (savedDetails), or, when only this registration should have another value, the founder changes it on the page: that leaves the shared details as they are.` } : {}),
      ...(sameAs ? { detailsOf: `The saved details are those of ${sameAs}: ask if this company is the same business.` } : {}),
      missing: errors,
      ...(choice ? { websiteChoice: { ask: "Several addresses, and nothing says which one is the business's website. Don't pick one yourself: ask the founder which one their customers know (it can also be another one), then put it in the draft as website.", addresses: choice } } : {}),
      ...(typed ? {} : missing || wrong.length || ignored.personal.length ? { fields: fieldsForAI(TEXTING_DRAFT) } : ours.length ? { fields: fieldsForAI({ ...TEXTING_DRAFT, fields: ours }), complete: "Every answer is there. These fields are the texts for the carriers that we wrote ourselves: write better ones in the draft if you can." } : { complete: "Every answer and text is there." }),
      ...(texts ? { whatTheCarriersRead: wrapUntrusted("the texts as the page shows them", JSON.stringify(texts, null, 1)) } : {}),
      draft: `The fields that go in the draft: writeFile ${draftPath(TEXTING_FORM)}, one JSON object {"field": "answer", "uses": ["replies"], "samples": ["...", "..."]}. Write description, samples and confirm too, for what this company really texts: they are shown on the page before the yes, and the founder can change them. An answer or a name changes later: change these texts with it. Everyone in the team can read it; it goes to the trash (7 days) after the founder's yes.`,
      savedDetails: `The others (names, address, phone, tax number) never in that file: with the founder's yes to saving them, setupPhone a2p with fields {"field": "answer"}. Before you save or change them, tell the founder that they are shared: the same details are used for domains bought here, for ads and in other forms, and by their other companies that have none of their own (when the email is the one they sign in with). Only the owner sees them; they are kept until the owner deletes them. Never a passport or ID number.`,
      ...(error ? { draftProblem: `${draftPath(TEXTING_FORM)} is ${error}: nothing of it is used.` } : {}),
      ...(ignored.personal.length ? { notFromTheDraft: `${ignored.personal.join(", ")}: not used and not for a file the team can read. Take them out of the draft; save them as said above.` } : {}),
      ...(wrong.length ? { wrongInTheDraft: `Not used: ${wrong.join(", ")}.` } : {}),
      ...(ignored.unknown.length ? { unknownInTheDraft: ignored.unknown } : {}),
      ...(ignored.others ? { otherNamesInTheDraft: ignored.others } : {})
    }
  };
}
