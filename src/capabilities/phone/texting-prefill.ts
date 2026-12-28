// The texting registration filled in before the founder opens it
// (texting-page.ts): its fields, declared once for the page, the founder's AI
// and its draft (platform/form-prefill.ts); what the company has on record;
// and what the AI is told (setupPhone a2p, campaign).
//
// Who the business is comes from its saved details (company-identity.ts),
// which only the owner reads and changes; what they text about from the
// draft, forms/texting.json. The AI is told which fields are filled in, never
// what the founder typed on the page (that is kept encrypted).
import { LEGAL_NAME_MAX, getIdentity, mergedIdentity, saveIdentity, type SavedIdentity } from "../../platform/company-identity";
import { draftOf, draftPath, fieldsForAI, type Answers, type Draft, type FormField, type FormSpec } from "../../platform/form-prefill";
import { countryName } from "../payments/stripe-countries";
import { activeAccount, phoneAccount, type PhoneEnv } from "./phone";
import { bundleItems, records } from "./phone-compliance";
import { textingRow, textingText, type TextingRow } from "./texting-line";
import { INDUSTRIES, KINDS, OPT_INS, ROLES, USES, VOLUMES, factsOf, pageLink, readFacts, type Facts, type Kind } from "./texting";
import { twilio, TwilioError, TWILIO_HOSTS } from "./twilio";

const COUNTRIES = "AD AE AG AL AM AR AT AU AZ BA BB BD BE BG BH BM BN BO BR BS BW BZ CA CH CI CL CM CO CR CY CZ DE DK DO EC EE EG ES FI FJ FR GB GE GH GI GR GT HK HN HR HU ID IE IL IN IS IT JM JO JP KE KH KR KW KY KZ LB LI LK LT LU LV MA MC MD ME MK MN MO MT MU MX MY NA NG NI NL NO NP NZ OM PA PE PH PK PL PR PT PY QA RO RS RW SA SE SG SI SK SN SV TH TN TR TT TW TZ UA UG US UY UZ VN ZA ZM".split(" ");
const words = (s: string) => s.charAt(0) + s.slice(1).toLowerCase().replace(/_/g, " ");
type Name = keyof Facts & string;
type Field = FormField & { name: Name };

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
      { name: "role", label: "Role of who represents it", kind: "pick", options: ROLES.map((r) => [r, r === "GM" ? "General manager" : r === "VP" ? "Vice president" : r]), saved: true },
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
      { name: "number", label: "The number", kind: "radio", means: "Which number; leave it out unless the founder asked for one", options: [["auto", "Pick what fits best"], ["local", "A normal US number"], ["tollfree", "A US toll-free number, like 833"]], optional: true }
    ]
  }
];
export const TEXTING_FORM: FormSpec = { id: "texting", fields: PARTS.flatMap((p) => p.fields) };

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
 *  what isn't known stays empty. The later one counts: the owner's account and
 *  ads profile, the details they saved for another company of theirs, a
 *  profile made at Twilio before, this company's own saved details. The ads
 *  profile has a number without a name, so it is left out when the name can
 *  only come from another company. */
export async function knownFacts(env: PhoneEnv, companyId: string, userId: string): Promise<Known & { sameAs?: string }> {
  const db = env.DB;
  const [u, ads, site, saved] = await Promise.all([
    db.prepare(`SELECT name, email FROM "user" WHERE id = ?`).bind(userId).first<{ name: string | null; email: string | null }>(),
    db.prepare(`SELECT registration_number, vat_number FROM ad_profile WHERE company_id = ?`).bind(companyId).first<{ registration_number: string | null; vat_number: string | null }>().catch(() => null),
    db.prepare(`SELECT hostname FROM custom_domain WHERE company_id = ? AND env = 'production' AND active_at IS NOT NULL AND added_by IS NULL ORDER BY length(hostname) LIMIT 1`).bind(companyId).first<{ hostname: string }>().catch(() => null),
    getIdentity(db, companyId)
  ]);
  const [first, ...rest] = (u?.name ?? "").trim().split(/\s+/);
  let out = over({ facts: {}, from: {} }, { firstName: first || "", lastName: rest.join(" "), email: u?.email ?? "" }, "your account");
  if (site) out = over(out, { website: `https://${site.hostname}/` }, "your domain");
  if (saved?.sameAs) out = over(out, ofIdentity(saved), `the saved details of ${saved.sameAs}`);
  else out = over(out, { regNumber: ads?.vat_number || ads?.registration_number || "" }, "your ads profile");
  out = over(out, await profileFacts(env, companyId), "your business profile at Twilio");
  if (saved && !saved.sameAs) out = over(out, ofIdentity(saved), "your saved details");
  return { ...out, ...(saved?.sameAs && Object.values(out.from).some((f) => f.endsWith(` of ${saved.sameAs}`)) ? { sameAs: saved.sameAs } : {}) };
}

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
}

/** The form as it opens: what the founder filled in before; else what is on record, with the AI's draft */
export async function filledIn(env: PhoneEnv, companyId: string, userId: string, t: TextingRow | null): Promise<Filled> {
  const typed = t?.user_id === userId ? await factsOf(env, t) : null;
  const draft = await draftOf(env, companyId, TEXTING_FORM);
  if (typed) return { answers: typed, draft, typed: true, from: {} };
  const known = await knownFacts(env, companyId, userId);
  for (const k of Object.keys(draft.answers) as Name[]) delete known.from[k];
  return { answers: { number: "auto", ...known.facts, ...(draft.answers as Partial<Facts>) }, draft, typed: false, from: known.from, ...(known.sameAs ? { sameAs: known.sameAs } : {}) };
}

/** The fields that still have the draft's answer (as the page's form cleans it) */
export function fromDraft(facts: Partial<Facts>, draft: Draft): Set<string> {
  const names = Object.keys(draft.answers) as Name[];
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

/** The founder's AI asked (setupPhone a2p or campaign): where it stands, the
 *  page, and while it is open what to fill in before they get the link. */
export async function textingHelp(env: PhoneEnv, companyId: string, fields?: Record<string, string | string[]> | null) {
  const owner = (await env.DB.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(companyId).first<{ user_id: string }>())?.user_id ?? "";
  const details = fields ? await saveDetails(env, companyId, fields) : {};
  const t = await textingRow(env.DB, companyId);
  const base = { ...details, texting: textingText(t), page: await pageLink(env, companyId) };
  if (t && t.state !== "draft" && t.state !== "fix") return { ...base, note: "Nothing to do: it goes on by itself, and mails the founder when texting is on or something must change." };
  const { answers, draft, typed, sameAs } = await filledIn(env, companyId, owner, t);
  const { errors } = readFacts(...reader(answers));
  const has = (k: string) => reader(answers)[1](k).some(Boolean);
  const { ignored, error } = draft;
  return {
    ...base,
    note:
      "Prefill it, then give the founder the page last: signed in as the owner they check everything, see the texts for the carriers, the price and the waiting time, and say yes once; you can't send it for them. After that it goes on by itself and mails them. " +
      "Only what the founder said or what is on record; never guess a legal name, number or address, and tell them what to check. Receiving texts works without this. Their website's part first: skill add-phone, Texting US numbers.",
    form: {
      ...(typed ? { filledInBefore: "The founder filled this in on the page themselves: a draft changes nothing any more. Tell them what to change there." } : {}),
      filledIn: TEXTING_FORM.fields.map((f) => f.name).filter((k) => has(k) && !errors[k]),
      ...(sameAs ? { detailsOf: `The saved details are those of ${sameAs}: ask if this company is the same business.` } : {}),
      missing: errors,
      fields: fieldsForAI(TEXTING_FORM),
      draft: `The fields that go in the draft: writeFile ${draftPath(TEXTING_FORM)}, one JSON object {"field": "answer", "uses": ["replies"]}. Everyone in the team can read it; it goes to the trash (7 days) after the founder's yes.`,
      savedDetails: `The others (names, address, phone, tax number) never in that file: with the founder's yes to saving them, setupPhone a2p with fields {"field": "answer"}. Only the owner sees them; they are kept for later forms until the owner deletes them. Never a passport or ID number.`,
      ...(error ? { draftProblem: `${draftPath(TEXTING_FORM)} is ${error}: nothing of it is used.` } : {}),
      ...(ignored.personal.length ? { notFromTheDraft: `${ignored.personal.join(", ")}: not used and not for a file the team can read. Take them out of the draft; save them as said above.` } : {}),
      ...(ignored.wrong.length ? { wrongInTheDraft: `${ignored.wrong.join(", ")}: not an allowed answer, or too long.` } : {}),
      ...(ignored.unknown.length ? { unknownInTheDraft: ignored.unknown } : {}),
      ...(ignored.others ? { otherNamesInTheDraft: ignored.others } : {})
    }
  };
}
