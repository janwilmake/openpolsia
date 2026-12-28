// Texting US numbers from the company's number, registered in one go
// (research/phone.md "Texting US numbers"). The carriers want to know who
// texts and why. The founder fills in one page (texting-page.ts), sees the
// texts we wrote for the carriers and the whole price, and says yes once;
// textingTick (every 15 minutes) then does each step as the one before is
// approved, and mails only when they must change something or texting is on.
//
// Two routes, chosen for the founder (routeFor):
// - local: the company's own US number, A2P 10DLC. Always as a Low-Volume
//   Standard brand (BrandType STANDARD, SkipAutomaticSecVet) with a
//   LOW_VOLUME campaign: up to about 6,000 text segments a day. Trust Hub
//   profile and A2P profile (phone-compliance.ts) -> brand -> campaign on a
//   messaging service that has the numbers.
// - tollfree: a US toll-free number, one free verification. For a business
//   outside the US and Canada (Twilio: it may need extra vetting and then can't
//   be low-volume) and for one person without a business tax number (Twilio's
//   Sole Proprietor brand is US and Canada only, one number, with a code by text).
//
// Money. The fees come with the subaccount's usage (phone.ts chargeDay), so
// nothing is charged here; what is guarded here is the call at Twilio that
// makes a fee (pay): only as many as the founder said yes to, noted before
// it is sent, and after an answer that never came Twilio's own list is read
// first. The subaccount is the company's alone, so what is in that list is ours.
// Two runs at once: a lease on the row, asked for again by every write.
import { LEGAL_NAME_MAX, SSN_REFUSED, looksLikeSsn } from "../../platform/company-identity";
import { visible } from "../../platform/visible-text";
import { requireDpa } from "../../platform/subprocessors";
import { outsideEuRefusal } from "../../platform/outside-eu";
import { alertOwner } from "../../platform/owner-alert";
import { open, seal } from "../../platform/secrets";
import { escapeHtml } from "../../platform/types";
import { companyCap, money, MICROS } from "../payments/wallet";
import { activeAccount, availableUsd, buyNumber, emailOwner, liveNumbers, monthCharged, numberPrice, phoneAccount, searchNumbers, withMarkup, type PhoneAccountRow, type PhoneEnv, type PhoneNumberRow } from "./phone";
import { bundleItems, campaignKey, detailOf, putA2pProfile, putProfile, records, refresh, save, tollfreeDetail, twilioMailTo, type Rec } from "./phone-compliance";
import { phoneHookBase, phoneOrigin } from "./phone-keys";
import type { PhoneAppSettings } from "./phone-settings";
import { handedOver, NO_WORDS, NEW_OWNER_SQL, retireSql, TEXTING_FACTS_NAME, textingRow, textingText, type TextingRoute, type TextingRow, type TextingStep } from "./texting-line";
import type { Stale } from "./texting-keep";
import { twilio, twilioList, TwilioError, TWILIO_HOSTS, type TwilioCreds } from "./twilio";

export const TEXTING_PATH = "/texting/register";

/** Twilio's prices in USD, before our mark-up. Read 27 Dec 2026:
 *  support.twilio.com/hc/en-us/articles/1260803965530 (brand, vetting, month)
 *  and twilio.com/en-us/sms/pricing/us (a text, with the carriers' part) */
export const TEXTING_FEES = { brand: 4.5, campaign: 15, monthly: 1.5, text: 0.0083, carrierMax: 0.005, carrierInMax: 0.0035 } as const;

const MIN = 60_000;
const LEASE_MS = 10 * MIN;
/** A paid call without an answer: Twilio's list read again until this long after it */
const UNSURE_MS = 30 * MIN;
const PER_TICK = 40;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** What the founder filled in and didn't send, or has to change: forgotten after this long untouched (/privacy says so) */
export const FACTS_KEEP_DAYS = 90;
const nowIso = (now: number) => new Date(now).toISOString();

// ---------- What the founder says ----------

export const USES = {
  replies: { label: "Answers to people who write to us", category: "CUSTOMER_CARE", what: "answers to questions", sample: (b: string) => `${b}: Hi [first name], thanks for your message. [Our answer]. Reply STOP to unsubscribe.`, second: (b: string) => `${b}: Hi [first name], we looked into your question: [our answer]. Anything else? Just reply. Reply HELP for help, STOP to unsubscribe.` },
  reminders: { label: "Reminders of appointments and bookings", category: "ACCOUNT_NOTIFICATIONS", what: "reminders of appointments and bookings", sample: (b: string) => `${b}: Hi [first name], this is a reminder: we have you down for [date] at [time]. Reply STOP to unsubscribe.`, second: (b: string) => `${b}: Hi [first name], see you on [date] at [time]. Can't make it? Just reply and we find another time. Reply HELP for help, STOP to unsubscribe.` },
  orders: { label: "News about an order or a job", category: "DELIVERY_NOTIFICATIONS", what: "updates about orders and jobs", sample: (b: string) => `${b}: Hi [first name], your order [number] is ready. We expect it to arrive on [date]. Reply STOP to unsubscribe.`, second: (b: string) => `${b}: Hi [first name], your order [number] is delayed. The new date is [date]. Questions? Just reply. Reply HELP for help, STOP to unsubscribe.` },
  offers: { label: "Offers and news", category: "MARKETING", what: "offers and news", sample: (b: string) => `${b}: Hi [first name], this week you get [discount] on [product]. Reply STOP to unsubscribe.`, second: (b: string) => `${b}: Hi [first name], new this month: [product], from [price]. Questions? Just reply. Reply HELP for help, STOP to unsubscribe.` }
} as const;
export type Use = keyof typeof USES;

export const OPT_INS = {
  web: { label: "They tick a box in a form on our website", type: "WEB_FORM" },
  text: { label: "They text us first", type: "VIA_TEXT" },
  verbal: { label: "They tell us, in person or on the phone", type: "VERBAL" },
  paper: { label: "They sign for it on paper", type: "PAPER_FORM" }
} as const;
export type OptIn = keyof typeof OPT_INS;

export const KINDS = {
  company: { label: "A registered company (LLC, corporation, B.V., Ltd ...)", us: "Limited Liability Corporation", tollfree: "PRIVATE_PROFIT" },
  corporation: { label: "A US corporation (Inc., Corp.)", us: "Corporation", tollfree: "PRIVATE_PROFIT" },
  partnership: { label: "A partnership", us: "Partnership", tollfree: "PRIVATE_PROFIT" },
  coop: { label: "A co-operative", us: "Co-operative", tollfree: "PRIVATE_PROFIT" },
  nonprofit: { label: "A non-profit", us: "Non-profit Corporation", tollfree: "NON_PROFIT" },
  person: { label: "Just me, without a business tax number", us: null, tollfree: "SOLE_PROPRIETOR" }
} as const;
export type Kind = keyof typeof KINDS;

/** Twilio's job_position values; the founder's title is the same word */
export const ROLES = ["CEO", "Director", "GM", "VP", "CFO", "General Counsel", "Other"] as const;
/** Twilio's business_industry values */
export const INDUSTRIES = ["AGRICULTURE", "AUTOMOTIVE", "BANKING", "CONSTRUCTION", "CONSUMER", "EDUCATION", "ELECTRONICS", "ENERGY", "ENGINEERING", "FAST_MOVING_CONSUMER_GOODS", "FINANCIAL", "FINTECH", "FOOD_AND_BEVERAGE", "HEALTHCARE", "HOSPITALITY", "INSURANCE", "JEWELRY", "LEGAL", "MANUFACTURING", "MEDIA", "NOT_FOR_PROFIT", "OIL_AND_GAS", "ONLINE", "PROFESSIONAL_SERVICES", "RAW_MATERIALS", "REAL_ESTATE", "RELIGION", "RETAIL", "TECHNOLOGY", "TELECOMMUNICATIONS", "TRANSPORTATION", "TRAVEL"] as const;
/** Twilio's steps for toll-free */
export const VOLUMES = ["10", "100", "1,000", "10,000"] as const;

export interface Facts {
  legalName: string;
  /** The name customers know, when it is another one */
  tradeName?: string;
  /** Our texts name both. Not in what was filled in before 28 Dec 2026: those words can be on their page already (keepWords) */
  bothNames?: true;
  kind: Kind;
  regNumber: string;
  industry: string;
  website: string;
  street: string;
  city: string;
  region: string;
  postal: string;
  country: string;
  firstName: string;
  lastName: string;
  role: string;
  email: string;
  phone: string;
  uses: Use[];
  about: string;
  optIn: OptIn;
  optInUrl: string;
  /** The words people agree to, when they have their own already; empty: ours (consentWords) */
  consent?: string;
  privacyUrl: string;
  termsUrl: string;
  volume: string;
  /** Which number: ours to choose, or their wish */
  number: "auto" | TextingRoute;
}

export interface Texts {
  description: string;
  flow: string;
  samples: string[];
  confirm: string;
}

const https = (v: string): string | null => {
  try {
    const u = new URL(/^https?:\/\//i.test(v) ? v : `https://${v}`);
    return u.protocol === "https:" && u.hostname.includes(".") && !u.username && !u.port ? u.toString() : null;
  } catch {
    return null;
  }
};

/** The page's fields, cleaned, with what is wrong per field. Nothing is filled in for the founder. */
export function readFacts(get: (k: string) => string, all: (k: string) => string[]): { facts: Facts; errors: Record<string, string> } {
  const t = (k: string, max = 200) => visible(get(k)).replace(/[\u0000-\u001f]+/g, " ").trim().slice(0, max);
  const errors: Record<string, string> = {};
  const pick = <T extends string>(k: string, of: readonly T[], or: T): T => {
    const v = t(k) as T;
    if (of.includes(v)) return v;
    errors[k] = "Pick one.";
    return or;
  };
  const facts: Facts = {
    legalName: t("legalName", 200),
    tradeName: t("tradeName", 120),
    kind: pick("kind", Object.keys(KINDS) as Kind[], "company"),
    regNumber: t("regNumber", 40),
    industry: pick("industry", INDUSTRIES, "ONLINE"),
    website: t("website"),
    street: t("street"),
    city: t("city", 100),
    region: t("region", 60),
    postal: t("postal", 20),
    country: t("country", 2).toUpperCase(),
    firstName: t("firstName", 60),
    lastName: t("lastName", 60),
    role: pick("role", ROLES, "Other"),
    email: t("email", 120),
    phone: t("phone", 30).replace(/[\s().-]/g, ""),
    uses: all("uses").filter((u): u is Use => Object.hasOwn(USES, u)),
    about: t("about", 600),
    optIn: pick("optIn", Object.keys(OPT_INS) as OptIn[], "web"),
    optInUrl: t("optInUrl", 400),
    consent: t("consent", 900).replace(/\s+/g, " "),
    privacyUrl: t("privacyUrl", 400),
    termsUrl: t("termsUrl", 400),
    volume: pick("volume", VOLUMES, "100"),
    number: pick("number", ["auto", "local", "tollfree"] as const, "auto")
  };
  const must: [keyof Facts, string][] = [["legalName", "The name as it is registered."], ["street", "The street and number."], ["city", "The city."], ["region", "The state, province or region."], ["postal", "The postal code."], ["firstName", "The first name."], ["lastName", "The last name."]];
  for (const [k, say] of must) if (!facts[k]) errors[k] = say;
  if (facts.legalName.length > LEGAL_NAME_MAX) errors.legalName = `At most ${LEGAL_NAME_MAX} characters.`;
  if (facts.country === "US" || facts.country === "CA") {
    facts.region = facts.region.toUpperCase();
    if (!/^[A-Z]{2}$/.test(facts.region)) errors.region = "Two letters, like CA.";
  }
  if (!/^[A-Z]{2}$/.test(facts.country)) errors.country = "Pick the country.";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(facts.email)) errors.email = "An email address.";
  if (!/^\+[1-9]\d{6,14}$/.test(facts.phone)) errors.phone = "With the country code, like +14155550123.";
  for (const k of ["website", "privacyUrl", "termsUrl", "optInUrl"] as const) {
    const u = https(facts[k]);
    if (u) facts[k] = u;
    else errors[k] = "A web address anyone can open, with https.";
  }
  if (!facts.uses.length) errors.uses = "Pick at least one.";
  if (facts.consent && facts.consent.length < 40) errors.consent = "The whole text, word for word, or leave it empty.";
  if (get("consent").trim().length > 900) errors.consent = "At most 900 characters: the carriers read it with how people agree.";
  if (facts.about.length < 15) errors.about = "One or two sentences: who you text, and about what.";
  if (facts.kind !== "person") {
    const digits = facts.regNumber.replace(/\D/g, "");
    if (!facts.regNumber) errors.regNumber = "The business's tax or registration number.";
    else if (looksLikeSsn(facts.regNumber)) errors.regNumber = SSN_REFUSED;
    else if (facts.country === "US") {
      if (digits.length !== 9) errors.regNumber = "An EIN has nine digits, like 12-3456789.";
      else facts.regNumber = `${digits.slice(0, 2)}-${digits.slice(2)}`;
    } else if (facts.country === "CA") {
      if (digits.length < 9) errors.regNumber = "A Business Number starts with nine digits.";
      else facts.regNumber = digits.slice(0, 9);
    } else if (digits.length < 4) errors.regNumber = "The number as the register or the tax office writes it.";
  } else {
    facts.regNumber = "";
    if (facts.number === "local") errors.number = "A local number needs a business tax number. Without one: a toll-free number.";
  }
  if (facts.tradeName && facts.tradeName.toLowerCase() !== facts.legalName.toLowerCase()) facts.bothNames = true;
  return { facts, errors };
}

/** Filled in before our texts named both names, and the names are the same: our words stay as they were given then */
export function keepWords(facts: Facts, before: Facts | null): Facts {
  if (before && !before.bothNames && before.legalName === facts.legalName && (before.tradeName ?? "") === (facts.tradeName ?? "")) delete facts.bothNames;
  return facts;
}

/** Who texts, as our own words say it: also the name customers know. In a
 *  text only when both are short: it is paid per 160 characters */
const sender = (f: Pick<Facts, "legalName" | "tradeName" | "bothNames">, max = Infinity): string => {
  const both = `${f.legalName} (${f.tradeName})`;
  return f.bothNames && both.length <= max ? both : f.legalName;
};
const IN_A_TEXT = 60;

/** The route for this founder: their wish, else a local number where it is
 *  sure to fit (a US or Canadian tax number), else toll-free. */
export function routeFor(f: Pick<Facts, "kind" | "country" | "number">, trustHub: boolean): TextingRoute {
  if (f.kind === "person" || !trustHub) return "tollfree";
  if (f.number !== "auto") return f.number;
  return f.country === "US" || f.country === "CA" ? "local" : "tollfree";
}

/** What people agree to, the same on their page and at the carriers: their own words, else ours to put next to the box, or to say. */
export const consentWords = (f: Pick<Facts, "legalName" | "tradeName" | "bothNames" | "uses" | "privacyUrl" | "termsUrl" | "consent">): string =>
  f.consent || `I agree to get text messages from ${sender(f)}: ${whatList(f.uses)}. Message frequency varies. Message and data rates may apply. Reply HELP for help or STOP to opt out. Terms: ${f.termsUrl} Privacy: ${f.privacyUrl}`;
/** What the carriers look for in the privacy statement */
export const PRIVACY_WORDS = "We do not sell or share your SMS opt-in data or personal information with third parties for marketing purposes.";

const whatList = (uses: Use[]): string => uses.map((u) => USES[u].what).join(", ").replace(/, ([^,]*)$/, " and $1");

/** What HELP is answered with, as the toll-free request says it */
export const helpText = (f: Facts): string => `${sender(f, IN_A_TEXT)}: for help, write to ${f.email}. Reply STOP to opt out.`;

/** Our draft of what the carriers read, from the founder's own words. They see it and may change it. */
export function draftTexts(f: Facts): Texts {
  const b = sender(f);
  const short = sender(f, IN_A_TEXT);
  const how: Record<OptIn, string> = {
    web: `People enter their mobile number in the form at ${f.optInUrl} and tick a box that is not ticked beforehand and is not needed to use the form.`,
    text: `People text ${b} first, for example START, at the number shown at ${f.optInUrl}.`,
    verbal: `People give their number to ${b} in person or on the phone, and agree after these words are read to them. The words are at ${f.optInUrl}.`,
    paper: `People write their number on a paper form and sign that they agree. The form is at ${f.optInUrl}.`
  };
  const samples = f.uses.map((u) => USES[u].sample(short));
  if (samples.length < 2) samples.push(USES[f.uses[0] ?? "replies"].second(short));
  return {
    description: `${f.bothNames ? `${f.legalName}, known as ${f.tradeName},` : f.legalName} sends text messages to people who agreed to get them: ${whatList(f.uses)}. In our own words: ${f.about.replace(/([^.!?…])$/, "$1.")} Our website: ${f.website}`.slice(0, 1500),
    flow: `${how[f.optIn]} They agree to: "${consentWords(f)}" Before our first text they get one that confirms it and says how to stop.`.slice(0, 2000),
    samples,
    confirm: `${short}: you will get text messages from us. Message frequency varies. Message and data rates may apply. Reply HELP for help, STOP to opt out.`.slice(0, 320)
  };
}

/** The same words, whatever the quotes, spaces, or a link shown as its name */
const bare = (s: string) => s.toLowerCase().replace(/https?:\/\/\S+/g, " ").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
export const holdsWords = (text: string, words: string): boolean => ` ${bare(text)} `.includes(` ${bare(words)} `);
/** What the carriers want in the words people agree to and isn't there */
export function consentLacks(f: Facts): string[] {
  const w = consentWords(f);
  const want: [RegExp, string][] = [[/\bSTOP\b/, "“Reply STOP to opt out”"], [/\bHELP\b/, "“Reply HELP for help”"], [/rates (may|might) apply/i, "“Message and data rates may apply”"], [/frequency|\bper (day|week|month|request|booking|order)\b|recurring/i, "how often (“Message frequency varies”)"], [/terms/i, "your terms"], [/privacy/i, "your privacy page"]];
  return [...want.filter(([re]) => !re.test(w)).map(([, say]) => say), ...(holdsWords(w, f.legalName) ? [] : [`the business's name, ${f.legalName}`])];
}

/** The longest each may be, typed or from a draft */
export const TEXTS_MAX = { description: 4000, flow: 2040, sample: 1000, confirm: 320 } as const;

/** The texts, cleaned, with what is wrong per part; error: the first of it */
export function readTexts(get: (k: string) => string, all: (k: string) => string[]): { texts: Texts; error?: string; wrong: Partial<Record<keyof Texts, string>> } {
  const t = (v: string, max: number) => visible(v).replace(/\r/g, "").trim().slice(0, max);
  const texts: Texts = { description: t(get("description"), TEXTS_MAX.description), flow: t(get("flow"), TEXTS_MAX.flow), samples: all("sample").map((s) => t(s, TEXTS_MAX.sample)).filter(Boolean).slice(0, 5), confirm: t(get("confirm"), TEXTS_MAX.confirm) };
  const wrong: Partial<Record<keyof Texts, string>> = {};
  if (texts.description.length < 40) wrong.description = "What you text about: at least 40 characters.";
  if (texts.flow.length < 40) wrong.flow = "How people agree: at least 40 characters.";
  if (texts.samples.length < 2 || texts.samples.some((s) => s.length < 20)) wrong.samples = "Two or more examples of a text, each at least 20 characters.";
  else if (!texts.samples.some((s) => /\bSTOP\b/.test(s))) wrong.samples = "At least one example must say how to stop, like: Reply STOP to unsubscribe.";
  if (texts.confirm.length < 20) wrong.confirm = "The text that confirms it: at least 20 characters.";
  // Cut above: never sent like that without a word
  const long = (v: string, max: number) => visible(v).replace(/\r/g, "").trim().length > max;
  if (long(get("description"), TEXTS_MAX.description)) wrong.description = `What you text about: at most ${TEXTS_MAX.description} characters.`;
  if (long(get("flow"), TEXTS_MAX.flow)) wrong.flow = `How people agree: at most ${TEXTS_MAX.flow} characters.`;
  if (all("sample").some((s) => long(s, TEXTS_MAX.sample))) wrong.samples = `Example texts: at most ${TEXTS_MAX.sample} characters each.`;
  if (long(get("confirm"), TEXTS_MAX.confirm)) wrong.confirm = `The text that confirms it: at most ${TEXTS_MAX.confirm} characters.`;
  const error = wrong.description ?? wrong.flow ?? wrong.samples ?? wrong.confirm;
  return { texts, wrong, ...(error ? { error } : {}) };
}

// ---------- The price ----------

type Fee = "brand" | "campaign";

export interface Quote {
  route: TextingRoute;
  /** Why this kind of number, in one line */
  why: string;
  /** What the other choice means, when they have a number that could do it */
  other?: string;
  number: string | null;
  once: { what: string; usd: number }[];
  monthly: { what: string; usd: number }[];
  onceUsd: number;
  monthlyUsd: number;
  /** Needed in the wallet now: all of the one-time costs and the first month */
  totalUsd: number;
  /** The fees in it that the carriers charge once each */
  fees: Fee[];
  /** A new number's price a month, in cents (0: the company has one) */
  numberCents: number;
  perText: string;
  waiting: string;
}

export const cents = (usd: number) => Math.round(withMarkup(usd) * 100) / 100;
const isFor = (route: TextingRoute) => (n: PhoneNumberRow) => n.country === "US" && n.type === route;
const last = (l: Rec[]): Rec | undefined => l.at(-1);

export const EXTRA_VETTING = "Twilio says a business outside the US and Canada may get an extra check here: it can take longer, or be refused, and the carriers don't give their fees back.";
/** For someone who has a US number and gets a toll-free one: that it is a second one, and what theirs would cost */
function otherNumber(has: PhoneNumberRow, second: boolean, f: Pick<Facts, "kind" | "country">, env: PhoneEnv): string {
  const say = `${second ? "It is another number than" : "It is a second number, next to"} ${has.number}, which keeps its calls and still gets texts.`;
  if (f.kind === "person" || !env.TWILIO_PRIMARY_PROFILE_SID) return say;
  const start = cents(TEXTING_FEES.brand) + cents(TEXTING_FEES.campaign) + cents(TEXTING_FEES.monthly);
  return `${say} Rather text from ${has.number}? Pick “A normal US number” under The number: ${money(start)} for the start, then ${money(cents(TEXTING_FEES.monthly))} a month, and one to two weeks.${f.country === "US" || f.country === "CA" ? "" : ` ${EXTRA_VETTING}`}`;
}

export async function quoteTexting(env: PhoneEnv, companyId: string, creds: TwilioCreds, facts: Facts): Promise<Quote | { error: string }> {
  const route = routeFor(facts, !!env.TWILIO_PRIMARY_PROFILE_SID);
  const number = (await liveNumbers(env.DB, companyId)).find(isFor(route)) ?? null;
  const has = (await liveNumbers(env.DB, companyId)).find(isFor("local"));
  const price = number ? 0 : await numberPrice(creds, "US", route).catch(() => null);
  if (price === null) return { error: "The number's price couldn't be read now. Try again in a minute." };
  const once: Quote["once"] = [];
  const monthly: Quote["monthly"] = [];
  const fees: Fee[] = [];
  if (route === "local") {
    const brand = last(await records(env.DB, companyId, "brand"));
    const campaign = last(await records(env.DB, companyId, "campaign"));
    if (!brand) fees.push("brand");
    if (!campaign || campaign.status === "FAILED") fees.push("campaign");
    const what = { brand: "Registering your business with the carriers", campaign: campaign ? "The carriers' check of your texts, only if they charge it again" : "The carriers' check of your texts" };
    for (const x of fees) once.push({ what: what[x], usd: cents(TEXTING_FEES[x]) });
    monthly.push({ what: "Being registered with the carriers", usd: cents(TEXTING_FEES.monthly) });
  }
  if (price) monthly.push({ what: route === "local" ? "A US number" : "A US toll-free number", usd: price / MICROS });
  const sum = (l: { usd: number }[]) => Math.round(l.reduce((a, x) => a + x.usd, 0) * 100) / 100;
  const onceUsd = sum(once);
  const monthlyUsd = sum(monthly);
  return {
    route,
    why:
      route === "local"
        ? `Texts come from your own US number. This fits up to about 6,000 texts a day.${facts.country === "US" || facts.country === "CA" ? "" : ` ${EXTRA_VETTING}`}`
        : facts.kind === "person"
          ? "Texts come from a toll-free number: that needs no business tax number and no registration fee."
          : facts.country === "US" || facts.country === "CA"
            ? "Texts come from a toll-free number: one check and no registration fee."
            : "We picked a toll-free number because your business is outside the US and Canada: it takes businesses from any country, with one check and no registration fee.",
    ...(route === "tollfree" && has ? { other: otherNumber(has, !!number, facts, env) } : {}),
    number: number?.number ?? null,
    once,
    monthly,
    onceUsd,
    monthlyUsd,
    totalUsd: Math.round((onceUsd + monthlyUsd) * 100) / 100,
    fees,
    numberCents: Math.ceil(price / 10_000),
    perText: `Each text you send costs about ${(withMarkup(TEXTING_FEES.text + TEXTING_FEES.carrierMax) * 100).toFixed(1)} cents per 160 characters, each one you get at most ${(withMarkup(TEXTING_FEES.text + TEXTING_FEES.carrierInMax) * 100).toFixed(1)} cents. A longer text counts as more than one; with emoji or special characters a part is 70 characters.`,
    waiting: route === "local" ? "Usually one to two weeks. The check of your business takes minutes, or a week or more when a person looks at it; the check of your texts up to 5 business days." : "About 3 business days."
  };
}

// ---------- The yes ----------

interface Data {
  number?: string;
  numberSid?: string;
  /** The price of a new number a month the founder said yes to (cents) */
  numberCents?: number;
  /** Fee-making calls the founder said yes to, and those made */
  allowed: { brand: number; campaign: number };
  paid: { brand: number; campaign: number };
  /** One under way without a sure answer (ms) */
  attempt?: { what: Fee; at: number };
  /** Corrected after a refusal: send this one again */
  again?: "brand" | "campaign" | "review";
  brandUpdates?: number;
  agreed?: { onceUsd: number; monthlyUsd: number; at: string; by: string };
  /** The last thing mailed, and one still to mail (kept with the state, so a failed email isn't lost) */
  told?: string;
  tell?: { key: string; subject: string; lines: string[]; link?: { url: string; button: string }; at: number };
  /** Failures in a row that aren't an answer (Twilio down, no number free ...) */
  fails?: { n: number; since: number; alerted?: boolean };
  /** The company changed hands; brands made up to `cut` are another business's */
  handed?: number;
  cut?: string;
  /** A stopped registration that Twilio hasn't deleted yet: since when, with a monthly fee or not, and whether the owner heard that it takes long */
  ending?: { at: number; fee: boolean; told?: boolean };
}
const dataOf = (t: TextingRow | null): Data => ({ allowed: { brand: 0, campaign: 0 }, paid: { brand: 0, campaign: 0 }, ...(t ? (JSON.parse(t.data || "{}") as Partial<Data>) : {}) });
const RUNNING = `('working', 'wallet', 'live')`;
/** A run has something to do: the registration goes on, or an email is still to go */
const DUE = `(state IN ${RUNNING} OR json_extract(data, '$.tell') IS NOT NULL)`;
/** Ended here, not yet at Twilio */
const LEFT = `kind IN ('old_campaign', 'old_service', 'old_tollfree') AND COALESCE(status, '') != 'deleted'`;
/** ... and to delete there now (?1): after a try that failed, not before its next one (detail.next) */
const SWEEP = `${LEFT} AND COALESCE(CASE WHEN json_valid(detail) THEN json_extract(detail, '$.next') END, '') <= ?1`;
/** Stopped, but its records weren't set aside (textingTick does it again): what is there isn't a new registration's */
const NOT_ASIDE = (t: string) => `(${t}.state = 'draft' AND EXISTS (SELECT 1 FROM phone_compliance c WHERE c.company_id = ${t}.company_id AND c.kind IN ('campaign', 'service', 'tollfree')))`;
/** Tries without an answer (over a day) before it counts as refused */
const SWEEP_TRIES = 9;
/** Still not deleted after this long: the owner hears it */
const ENDING_LONG_MS = 3 * DAY;

/** What the founder filled in and the texts made from it: sealed together until texting is on */
const sealFilled = (env: PhoneEnv, companyId: string, facts: Facts, texts: Texts | null, stale?: Stale) => seal(env.BETTER_AUTH_SECRET, companyId, TEXTING_FACTS_NAME, JSON.stringify({ facts, texts, stale }));
const filled = async (env: PhoneEnv, t: TextingRow | null): Promise<{ facts: Facts; texts: Texts | null; stale?: Stale } | null> => {
  const v = t?.facts_sealed ? await open(env.BETTER_AUTH_SECRET, t.company_id, TEXTING_FACTS_NAME, t.facts_sealed) : null;
  return v ? JSON.parse(v) : null;
};
export const factsOf = async (env: PhoneEnv, t: TextingRow | null): Promise<Facts | null> => (await filled(env, t))?.facts ?? null;
/** Which of the kept texts were written before an answer changed */
export const staleOf = async (env: PhoneEnv, t: TextingRow | null): Promise<Stale> => (await filled(env, t))?.stale ?? {};
/** Once texting is on the carriers have read them: not sealed any more */
export const textsOf = async (env: PhoneEnv, t: TextingRow | null): Promise<Texts | null> => {
  const x = t ? (JSON.parse(t.texts || "{}") as Partial<Texts>) : {};
  return x.description ? (x as Texts) : ((await filled(env, t))?.texts ?? null);
};

/** Legal forms, as letters only (B.V. is bv), as they end a legal name */
const FORMS = new Set("llc inc incorporated corp corporation co company ltd limited lp llp lllp pllc pc plc bv nv vof cv gmbh ug ag kg ohg gbr ek sa sas sarl srl spa sl slu se ab as aps oy oyj pty pvt private ulc ltda lda eirl eurl kft zrt sro doo spzoo cokg gmbhcokg ptyltd pvtltd privatelimited coltd coinc".split(" "));
/** Also put behind a name that was filled in without it, or with another one; none of them is an ordinary word */
const ANY_FORM = ["llc", "inc", "ltd", "corp", "llp", "bv", "gmbh"];
/** Forms that are ordinary words too ("text limited to ...") */
const WORD_FORMS = ["as", "co", "company", "corporation", "incorporated", "limited", "private", "se"];
/** What Twilio's own sentences are made of: never taken for a name by itself */
const CARRIER_WORDS = new Set("address api brand business campaign carrier carriers company contact customer description ein email error first id last legal link links message messages messaging mobile name number opt page phone policy primary privacy profile provided registration required sample samples secondary service services site sms mms street tax terms text texting texts twilio url us usa web website your".split(" "));
/** Everyday words: a name only when written like one */
const EVERYDAY_WORDS = new Set("a about all an and any are art as at be best better by can care city day do does first for free fresh from get go good great green had happy has have help here home how if in is it its just life like live local look love made make me more most my new next no not now of off on one only open or our out over people place plus real red right see shop simple small smart so start store team that the their them then there these they this time to today together up us use was we well were what when which who will with work world yes you".split(" "));

/** How a business's name can come back: in capitals, with a comma, "and" for "&", without its accents, without its legal form or with another one */
function nameLike(name: string, esc: (v: string) => string): RegExp[] {
  const said = name.normalize("NFC").trim().replace(/(?<=\s)and(?=\s)/gi, "&");
  const found = [...said.matchAll(/[\p{L}\p{N}]+/gu)];
  const words = found.map((m) => m[0]);
  const re = (body: string, flags = "giu") => new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, flags);
  if (!words.length) return said ? [new RegExp(esc(said), "g")] : [];
  // é: also as e, or as e with its accent apart
  const soft = (w: string) => [...w].map((c) => (c.normalize("NFD")[0] === c ? esc(c) : `(?:${esc(c)}|${esc(c.normalize("NFD")[0])}\\p{M}?)`)).join("");
  const and = words.map((w, i) => i > 0 && /[&+]/.test(said.slice(found[i - 1].index! + found[i - 1][0].length, found[i].index)));
  const joined = (l: string[]) => l.map((w, i) => (i ? `[^\\p{L}\\p{N}]{1,6}${and[i] ? "(?:and[^\\p{L}\\p{N}]{1,3})?" : ""}` : "") + soft(w)).join("");
  const spelled = (form: string) => form.split("").map(esc).join("[^\\p{L}\\p{N}]{0,3}") + "(?![\\p{L}\\p{N}])\\.?";
  // Up to three words are one form (Sp. z o.o., GmbH & Co. KG)
  const n = [3, 2, 1].find((k) => words.length > k && FORMS.has(words.slice(-k).join("").toLowerCase())) ?? 0;
  const core = words.slice(0, words.length - n);
  const own = words.slice(core.length).join("").toLowerCase();
  const wordForm = WORD_FORMS.includes(own);
  const forms = `(?:[\\s,]{1,3}(?:${[...(own && !wordForm ? [own] : []), ...ANY_FORM].map(spelled).join("|")}))`;
  const plain = joined(core);
  // Letter for letter as filled in, whatever signs are in it
  const exact = esc(name.trim());
  const low = core.map((w) => w.toLowerCase());
  const carrier = low.every((w) => CARRIER_WORDS.has(w));
  const everyday = !carrier && low.every((w) => CARRIER_WORDS.has(w) || EVERYDAY_WORDS.has(w));
  if (!carrier && !everyday && core.join("").length > 3) return [re(exact), ...(wordForm ? [re(joined(words))] : []), re(`${plain}${forms}?`)];
  // Short, or made of ordinary words: with its legal form or in quotes; by itself only as a name is written, so not in small letters
  const likeName = (l: string[]) => /^[\p{Lu}\p{Lo}\p{N}]/u.test(l[0]) && /[\p{Lu}\p{Lo}]/u.test(l.join(""));
  const written = (l: string[]) => [...new Set([l, l.map((w) => w[0].toUpperCase() + w.slice(1).toLowerCase()), l.map((w) => w.toUpperCase())].filter(likeName).map(joined))];
  const quoted = (body: string) => new RegExp(`(?<=["'“”‘«])${body}(?=["'’”»])`, "giu");
  // An ordinary word has a capital at the start of a sentence
  const inside = everyday ? "(?<=[^\\s.!?:][ ])" : "";
  const out = [quoted(exact), quoted(plain), re(`${plain}${forms}`)];
  if (own && !wordForm) out.unshift(re(exact));
  else if (likeName(words) && (own || !carrier)) out.unshift(re(`${own ? "" : inside}${exact}`, "gu"));
  if (wordForm && written(words).length) out.push(re(`(?:${written(words).join("|")})`, "gu"));
  if (carrier || core.join("").length < 2) return out;
  if (written(core).length) out.push(re(`${inside}(?:${written(core).join("|")})`, "gu"));
  return out;
}

/** Sites with everyone's pages: such an address alone isn't the founder's */
const SHARED_HOSTS = new Set("facebook.com fb.com instagram.com linkedin.com x.com twitter.com tiktok.com youtube.com threads.net pinterest.com yelp.com etsy.com linktr.ee google.com sites.google.com docs.google.com g.page".split(" "));
/** Longer than any answer the founder can use; masking a very long one would take seconds */
const MAX_WORDS = 5000;

/** Twilio's answer can quote what was filled in. That is kept sealed, so what we keep, mail or log of the answer names the field instead. Only for Twilio's words, never for our own sentences around them */
export function unquoted(f: Facts, x?: Texts | null): (s: string) => string {
  const esc = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const digits = f.regNumber.replace(/[^A-Za-z0-9]/g, "");
  const longest = <T>(l: T[], by: (x: T) => string) => l.filter((v) => by(v).trim().length >= 2).sort((a, b) => by(b).length - by(a).length);
  const word = ([v, what, flags]: [string, string, string]): [RegExp, string] => [new RegExp(`(?<![\\p{L}\\p{N}])${esc(v.trim())}(?![\\p{L}\\p{N}])`, flags + "u"), what];
  // A page by what it is, with all of its address: half of one looks like a broken link
  const bare = (url: string) => url.replace(/^https?:\/\/(www\.)?/i, "").replace(/[?#].*$/, "").replace(/\/+$/, "");
  const site = "(?:[\\p{L}\\p{N}-]+\\.){0,5}";
  const tail = "(?::\\d+)?(?:[/?#](?:[^\\s\"'<>]*[^\\s\"'<>.,;:!?)\\]])?)?";
  const at = bare(f.website).split("/")[0];
  const host = SHARED_HOSTS.has(at.toLowerCase()) ? "" : at;
  const pages = longest<[string, string]>([[bare(f.website), "your website"], [host, "your website"], [bare(f.privacyUrl), "your privacy page"], [bare(f.termsUrl), "your terms page"], [bare(f.optInUrl), "your opt-in page"]], ([v]) => v).filter(([v]) => !SHARED_HOSTS.has(v.toLowerCase()));
  // Numbers as anyone writes them: with other separators or none, the tax number also without its country
  const number = (v: string) => v.split("").map(esc).join("[\\s().-]*");
  const texts = [f.about, f.consent ?? "", x?.description ?? "", x?.flow ?? "", x?.confirm ?? "", ...(x?.samples ?? [])].filter((v) => v.length >= 8);
  const first: [RegExp, string][] = [
    ...longest(texts, (v) => v).map((v) => word([v, "[your text]", "gi"])),
    word([f.email, "[email address]", "gi"]),
    ...(host ? [[new RegExp(`[\\p{L}\\p{N}._%+-]{1,64}@${site}${esc(host)}(?![\\p{L}\\p{N}-])`, "giu"), "[email address]"] as [RegExp, string]] : []),
    ...pages.map(([v, what]): [RegExp, string] => [new RegExp(`(?<![\\p{L}\\p{N}])(?:https?://)?${site}${esc(v)}(?![\\p{L}\\p{N}-])${tail}`, "giu"), what])
  ];
  const rest: [RegExp, string][] = [
    ...[digits, digits.replace(/^[A-Za-z]+/, "")].filter((v) => v.length >= 4).map((v): [RegExp, string] => [new RegExp(number(v), "gi"), "[registration number]"]),
    ...[f.phone, f.phone.slice(1)].filter((v) => v.length >= 6).map((v): [RegExp, string] => [new RegExp(number(v), "g"), "[phone number]"]),
    // The US and Canada: also without the 1
    ...(f.phone.startsWith("+1") ? [[new RegExp(`(?<!\\d)\\(?${number(f.phone.slice(2))}(?!\\d)`, "g"), "[phone number]"] as [RegExp, string]] : []),
    ...longest<[string, string]>([[f.legalName, "[legal name]"], [f.tradeName ?? "", "[trade name]"]], ([v]) => v).flatMap(([v, what]) => nameLike(v, esc).map((re): [RegExp, string] => [re, what])),
    ...longest<[string, string, string]>([[f.street, "[street]", "gi"], [`${f.firstName} ${f.lastName}`, "[name]", "gi"], [f.firstName, "[first name]", "g"], [f.lastName, "[last name]", "g"], [f.city, "[city]", "g"], [f.postal, "[postal code]", "gi"]], ([v]) => v).map(word)
  ];
  const all = (l: [RegExp, string][], s: string) => l.reduce((v, [re, by]) => v.replace(re, by), s);
  // Another address with something of theirs in it (their page on a social network) goes whole too
  const mask = (s: string) => all(rest, all(first, s).replace(/https?:\/\/[^\s"'<>]*[^\s"'<>.,;:!?)\]]/gi, (u) => (all(rest, u.replace(/[-_+]|%20/g, " ")) === u.replace(/[-_+]|%20/g, " ") ? u : "a link of yours")));
  // What can be cut in half at the end of a long answer: their texts, or anything shorter (with room for other signs)
  const room = 2 * Math.max(...[f.legalName, f.tradeName ?? "", f.street, f.email, f.website, f.privacyUrl, f.termsUrl, f.optInUrl, f.phone, f.regNumber, `${f.firstName} ${f.lastName}`, f.city].map((v) => v.length)) + 20;
  return (s) => {
    if (s.length <= MAX_WORDS) return mask(s);
    const cut = s.slice(0, MAX_WORDS);
    const low = cut.toLowerCase();
    const half = (v: string) => {
      for (let k = Math.min(v.length, cut.length); k > 0; k--) if (low.endsWith(v.slice(0, k).toLowerCase())) return k;
      return 0;
    };
    const out = mask(cut.slice(0, cut.length - Math.max(0, ...texts.map(half))));
    return `${out.slice(0, Math.max(0, out.length - room)).replace(/\S*$/, "").trim()} …`;
  };
}
/** An error for our own log: Twilio's by its numbers, never its words */
export const brief = (e: unknown): string => (e instanceof TwilioError ? `Twilio ${e.status} ${e.code}` : String((e as Error)?.message || e).slice(0, 160));

/** Keep what the founder typed (encrypted), so a closed page loses nothing. A registration under way is left as it is. */
export async function keepDraft(env: PhoneEnv, companyId: string, userId: string, facts: Facts, texts: Texts | null, stale?: Stale, now = Date.now()): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO phone_texting (company_id, user_id, route, state, step, facts_sealed, texts, next_at, created_at, updated_at) VALUES (?1, ?2, ?3, 'draft', 'number', ?4, '{}', ?5, ?5, ?5)
     ON CONFLICT(company_id) DO UPDATE SET facts_sealed = excluded.facts_sealed, texts = '{}', updated_at = excluded.updated_at WHERE phone_texting.state NOT IN ${RUNNING}`
  )
    .bind(companyId, userId, routeFor(facts, !!env.TWILIO_PRIMARY_PROFILE_SID), await sealFilled(env, companyId, facts, texts, stale), nowIso(now))
    .run();
}

/** The founder's one yes: to these texts and at most this price (cents, as the page showed it). */
export async function startTexting(env: PhoneEnv, companyId: string, userId: string, facts: Facts, texts: Texts, seenCents: number, now = Date.now()): Promise<{ ok: true } | { ok: false; error: string }> {
  const no = (error: string) => ({ ok: false as const, error });
  const noDpa = await requireDpa(env.DB, companyId, "twilio");
  if (noDpa) return no(noDpa);
  const outside = await outsideEuRefusal(env.DB, companyId, "phone");
  if (outside) return no(outside);
  const a = await activeAccount(env, companyId);
  if ("error" in a) return no(a.error);
  if (await suspended(env.DB, companyId, a.creds)) return no(STOPPED);
  const q = await quoteTexting(env, companyId, a.creds, facts);
  if ("error" in q) return no(q.error);
  if (Math.round(q.totalUsd * 100) > seenCents) return no(`The price changed: now ${money(q.totalUsd)}. Nothing was started; look at it and say yes again.`);
  const have = await availableUsd(env.DB, userId);
  if (have < q.totalUsd) return no(`This needs ${money(q.totalUsd)} in the company's usage wallet; it has ${money(Math.max(0, have))}. Ask your AI: “add credit to our wallet”. Then come back: what you filled in is kept.`);
  const cap = await companyCap(env.DB, companyId);
  const spent = (await monthCharged(env.DB, companyId, now)) / MICROS;
  if (spent + q.totalUsd >= cap) return no(`The company may spend ${money(cap)} a month and has spent ${money(spent)} on its phone; with this it would reach that and the phone would stop. Ask your AI to raise the company's monthly limit first. What you filled in is kept.`);
  const prev = await textingRow(env.DB, companyId);
  const old = dataOf(prev);
  const failed = async (kind: string, bad: string) => last(await records(env.DB, companyId, kind))?.status === bad;
  const again = q.route === "tollfree" ? ((await failed("tollfree", "TWILIO_REJECTED")) ? "review" : undefined) : (await failed("brand", "FAILED")) ? "brand" : (await failed("campaign", "FAILED")) ? "campaign" : undefined;
  const d: Data = {
    allowed: { brand: old.paid.brand + (q.fees.includes("brand") ? 1 : 0), campaign: old.paid.campaign + (q.fees.includes("campaign") ? 1 : 0) },
    paid: old.paid,
    attempt: old.attempt,
    brandUpdates: old.brandUpdates,
    numberCents: q.numberCents || undefined,
    again,
    handed: old.handed,
    cut: old.cut,
    ending: old.ending,
    agreed: { onceUsd: q.onceUsd, monthlyUsd: q.monthlyUsd, at: nowIso(now), by: userId }
  };
  const r = await env.DB.prepare(
    `INSERT INTO phone_texting (company_id, user_id, route, state, step, facts_sealed, texts, data, next_at, created_at, updated_at) VALUES (?1, ?2, ?3, 'working', 'number', ?4, '{}', ?5, ?6, ?6, ?6)
     ON CONFLICT(company_id) DO UPDATE SET user_id = excluded.user_id, route = excluded.route, state = 'working', step = 'number', problem = NULL, facts_sealed = excluded.facts_sealed, texts = '{}',
       data = excluded.data, next_at = excluded.next_at, lease = NULL, lease_until = NULL, updated_at = excluded.updated_at
     WHERE phone_texting.state NOT IN ${RUNNING} AND (phone_texting.lease_until IS NULL OR phone_texting.lease_until < ?6)`
  )
    .bind(companyId, userId, q.route, await sealFilled(env, companyId, facts, texts), JSON.stringify(d), nowIso(now))
    .run();
  return r.meta.changes ? { ok: true } : no("It is under way already.");
}

// ---------- The run ----------

/** It stops until the founder says yes again: `say` is what they read */
class Fix extends Error {
  /** whose: "founder" must change something; "maybe": Twilio refused a step that may not be about what they filled in, so we look too; "ours": nothing of theirs is wrong. detail: for us, not for them */
  constructor(public say: string, public whose: "founder" | "maybe" | "ours" = "founder", public detail = say) {
    super("fix");
  }
}
/** Not enough for the next fee: credit, or a spending limit */
class Short extends Error {
  constructor(public say: string, public what: "credit" | "limit" = "credit") {
    super("wallet");
  }
}
/** Another run, a move, a new owner or a close took the row */
class Lost extends Error {}

/** Twilio's clear no to what was sent: the same again gets the same answer */
const isRefusal = (e: unknown): e is TwilioError => e instanceof TwilioError && [400, 409, 422].includes(e.status);

type Next = "next" | { waitMs: number };

interface Run {
  env: PhoneEnv;
  t: TextingRow;
  d: Data;
  row: PhoneAccountRow;
  creds: TwilioCreds;
  now: number;
  /** Takes what was filled in out of Twilio's words */
  hide?: (s: string) => string;
}

/** Every write of a run: only while the lease is still its own (which it makes longer). */
async function put(r: Run, sets: Partial<Pick<TextingRow, "state" | "step" | "problem" | "facts_sealed" | "texts" | "next_at" | "updated_at">> = {}): Promise<void> {
  const all = { updated_at: nowIso(r.now), ...sets, data: JSON.stringify(r.d), lease_until: nowIso(Date.now() + LEASE_MS) };
  const keys = Object.keys(all);
  const w = await r.env.DB.prepare(`UPDATE phone_texting SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE company_id = ? AND lease = ?`)
    .bind(...Object.values(all), r.t.company_id, r.t.lease)
    .run();
  if (!w.meta.changes) throw new Lost();
  Object.assign(r.t, all);
}

/** One company's registration as far as it goes now. Safe to call at any time, also twice at once. */
export async function advanceTexting(env: PhoneEnv, companyId: string, now = Date.now()): Promise<void> {
  const lease = crypto.randomUUID();
  const t = await env.DB.prepare(
    `UPDATE phone_texting SET lease = ?2, lease_until = ?3 WHERE company_id = ?1 AND ${DUE} AND next_at <= ?4 AND (lease_until IS NULL OR lease_until < ?5) RETURNING *`
  )
    .bind(companyId, lease, nowIso(Date.now() + LEASE_MS), nowIso(now), nowIso(Date.now()))
    .first<TextingRow>();
  if (!t) return;
  // Said yes to by someone who isn't the owner any more: nothing goes on for them
  if (await newOwner(env, t, now)) return;
  const r = { env, t, d: dataOf(t), now } as Run;
  let wait = 60 * MIN;
  try {
    const a = t.state === "fix" || t.state === "draft" ? null : await activeAccount(env, companyId);
    if (a && !("error" in a)) {
      r.row = { ...a.row, user_id: t.user_id };
      r.creds = a.creds;
      if (t.state === "live") wait = await watch(r);
      else {
        if (!(await sweep(env, companyId, r.creds, now)) && !r.d.ending && (r.d.ending = await stuckAt(env, companyId, now))) await put(r);
        wait = await steps(r);
      }
      if (r.d.fails) {
        delete r.d.fails;
        await put(r);
      }
    }
  } catch (e) {
    if (e instanceof Lost) return;
    wait = await failed(r, e).catch((x) => (x instanceof Lost || console.error("texting: stop not kept", companyId, brief(x)), 15 * MIN));
  }
  const later = await mail(r).catch(() => HOUR);
  await env.DB.prepare(`UPDATE phone_texting SET lease = NULL, lease_until = NULL, next_at = ? WHERE company_id = ? AND lease = ?`).bind(nowIso(now + Math.min(wait, later)), t.company_id, lease).run();
}

/** What went wrong: for the founder to change, or again later (slower each
 *  time; after a day we and the founder are told). How long to wait. */
async function failed(r: Run, e: unknown): Promise<number> {
  const co = r.t.company_id;
  const code = brief(e);
  // On already: a step that adds something to it doesn't turn it off
  if (isRefusal(e) && r.t.state !== "live") {
    console.error("texting: step refused", co, r.t.step, code);
    e = refused(r, e, "Twilio, which registers it with the carriers, refused a step");
  }
  if (e instanceof Fix || e instanceof Short) {
    if (e instanceof Fix && e.whose !== "founder")
      await alertOwner(r.env, `texting-refused:${co}`, "Texting US numbers: Twilio refused a step", `<p>Company ${escapeHtml(co)}, step ${r.t.step}: ${escapeHtml(e.detail.slice(0, 600))}</p><p>${e.whose === "ours" ? "This is ours to fix. The owner was told that it isn't about their answers and that they hear from us." : "The owner was told to look at their answers; it may be ours to fix."}</p>`);
    await stop(r, e);
    return HOUR;
  }
  const f = (r.d.fails = { n: (r.d.fails?.n ?? 0) + 1, since: r.d.fails?.since ?? r.now, alerted: r.d.fails?.alerted });
  console.error("texting: step failed", co, r.t.step, f.n, code);
  if (!f.alerted && r.now - f.since >= DAY) {
    f.alerted = true;
    await alertOwner(r.env, `texting-stuck:${co}`, "Texting US numbers: stuck for a day", `<p>Company ${escapeHtml(co)}, step ${r.t.step}, ${f.n} tries: ${escapeHtml(code)}</p>`);
    if (r.t.state !== "live") toTell(r, `slow:${r.t.step}:${r.d.agreed?.at ?? ""}`, "Texting US numbers takes longer", ["A step of your registration for texting US numbers hasn't gone through for a day. It isn't about what you filled in, and you don't have to do anything: we were told, and it is tried again a few times a day."]);
  }
  await put(r);
  return Math.min(6 * HOUR, 15 * MIN * 2 ** Math.min(f.n - 1, 5));
}

/** The company has another owner than the one who said yes (handover.ts does
 *  this too, with the handover itself): true when it did, and the run ends. */
export async function newOwner(env: PhoneEnv, t: TextingRow, now = Date.now()): Promise<boolean> {
  const co = await env.DB.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(t.company_id).first<{ user_id: string }>();
  if (!co || co.user_id === t.user_id) return false;
  await env.DB.batch(NEW_OWNER_SQL.map((sql) => env.DB.prepare(sql).bind(co.user_id, t.company_id, nowIso(now))));
  return true;
}

/** Every 15 minutes (worker.ts), one company after the other: Twilio takes one brand or campaign call a second. */
export async function textingTick(env: PhoneEnv, now = Date.now()): Promise<number> {
  const { results } = await env.DB.prepare(`SELECT company_id FROM phone_texting WHERE ${DUE} AND next_at <= ? ORDER BY next_at LIMIT ?`).bind(nowIso(now), PER_TICK).all<{ company_id: string }>();
  for (const { company_id } of results ?? []) await advanceTexting(env, company_id, now).catch((e) => console.error("texting: run failed", company_id, brief(e)));
  // Ended registrations that still have a fee at Twilio
  const { results: old } = await env.DB.prepare(
    `SELECT company_id FROM phone_compliance WHERE ${SWEEP}
     UNION SELECT t.company_id FROM phone_texting t WHERE json_extract(t.data, '$.ending.at') IS NOT NULL AND (json_extract(t.data, '$.tell') IS NULL OR ${NOT_ASIDE("t")})
       AND (${NOT_ASIDE("t")} OR NOT EXISTS (SELECT 1 FROM phone_compliance c WHERE c.company_id = t.company_id AND ${LEFT}) OR (json_extract(t.data, '$.ending.at') < ?2 AND json_extract(t.data, '$.ending.told') IS NULL)) LIMIT ?3`
  )
    .bind(nowIso(now), now - ENDING_LONG_MS, PER_TICK)
    .all<{ company_id: string }>();
  for (const { company_id } of old ?? []) {
    const a = await activeAccount(env, company_id).catch(() => null);
    if (!a || "error" in a) continue;
    // Set aside first what a stop that broke off left behind
    await env.DB.prepare(`${retireSql(false)} AND EXISTS (SELECT 1 FROM phone_texting t WHERE t.company_id = ?2 AND t.state = 'draft' AND json_extract(t.data, '$.ending.at') IS NOT NULL)`).bind(null, company_id, nowIso(now)).run().catch((e) => console.error("texting: not set aside", company_id, brief(e)));
    const gone = await sweep(env, company_id, a.creds, now).catch((e) => (console.error("texting: sweep failed", company_id, brief(e)), false));
    await (async () => {
      // Not stopped by this owner (a handover): they hear about its fee too
      const stuck = gone ? undefined : await stuckAt(env, company_id, now);
      if (stuck) await env.DB.prepare(`UPDATE phone_texting SET data = json_set(data, '$.ending', json(?2)) WHERE company_id = ?1 AND json_extract(data, '$.ending') IS NULL AND (lease_until IS NULL OR lease_until < ?3)`).bind(company_id, JSON.stringify(stuck), nowIso(Date.now())).run();
      await tellEnding(env, company_id, gone, now);
    })().catch((e) => console.error("texting: ending not kept", company_id, brief(e)));
  }
  // What was filled in and left: forgotten. Waiting for credit all that time: from their yes
  const cut = nowIso(now - FACTS_KEEP_DAYS * DAY);
  const left = `facts_sealed IS NOT NULL AND ((state IN ('draft', 'fix') AND updated_at < ?1) OR (state = 'wallet' AND json_extract(data, '$.agreed.at') < ?1))`;
  // With what Twilio and we said about it; its records keep what stopping needs
  await env.DB.batch([
    env.DB.prepare(`UPDATE phone_compliance SET detail = ${NO_WORDS} WHERE detail IS NOT NULL AND ${OF_TEXTING} AND company_id IN (SELECT company_id FROM phone_texting WHERE ${left})`).bind(cut),
    env.DB.prepare(`UPDATE phone_texting SET facts_sealed = NULL, texts = '{}', problem = CASE WHEN state = 'draft' THEN NULL ELSE ?2 END, data = json_remove(data, '$.tell') WHERE ${left}`).bind(cut, `What you filled in was forgotten after ${FACTS_KEEP_DAYS} days. Fill in the page again.`),
    // It was on and the carriers stopped it: nothing filled in is here any more, only their words
    env.DB.prepare(`UPDATE phone_texting SET problem = substr(problem, 1, instr(problem, ' They said: ') - 1), data = json_remove(data, '$.tell') WHERE state = 'fix' AND updated_at < ?1 AND instr(problem, ' They said: ') > 0`).bind(cut)
  ]);
  return results?.length ?? 0;
}

/** The founder's page */
export const pageLink = async (env: PhoneEnv, companyId: string) => `${await phoneOrigin(env, companyId)}${TEXTING_PATH}?company=${encodeURIComponent(companyId)}`;

/** Something to mail the owner, once per key: kept with the state it is about
 *  (the caller's put), sent by mail() at the end of the run or a later one. */
function toTell(r: Run, key: string, subject: string, lines: string[], link?: { url: string; button: string }): void {
  if (r.d.told !== key && r.d.tell?.key !== key) r.d.tell = { key, subject, lines, link, at: r.now };
}

/** What is still to mail; how long until the next try. Twice the same: Resend keeps the first by its key. */
async function mail(r: Run): Promise<number> {
  const m = r.d.tell;
  if (!m) return Infinity;
  const to = { user_id: r.t.user_id, company_id: r.t.company_id };
  const ended = m.key.startsWith("ended:");
  // Nothing registered or under way when it goes out: how to start again
  const url = ended && (r.t.state === "draft" || r.t.state === "fix") ? await pageLink(r.env, r.t.company_id) : null;
  const sent = await emailOwner(r.env, to, m.subject, url ? [...m.lines, "", "To text US numbers again, say yes on the page:", url] : m.lines, `texting-${r.t.company_id}-${m.key}`, url ? [{ url, button: "Open the page" }] : m.link ? [m.link] : undefined).catch(() => false);
  if (!sent && r.now - m.at < 7 * DAY) return HOUR;
  if (!sent) await alertOwner(r.env, `texting-mail:${r.t.company_id}`, "Texting US numbers: the owner can't be mailed", `<p>Company ${escapeHtml(r.t.company_id)}: “${escapeHtml(m.subject)}” didn't go out for a week.</p>`);
  r.d.told = m.key;
  delete r.d.tell;
  // Only now: another email can take the place of one that waits
  if (r.d.ending && m.key === `ended:${r.d.ending.at}`) delete r.d.ending;
  else if (r.d.ending && m.key === `ending:${r.d.ending.at}`) r.d.ending.told = true;
  // Our email isn't a change of theirs: the 90 days of what they filled in go on (/privacy)
  await put(r, { updated_at: r.t.updated_at });
  return Infinity;
}

/** What Twilio doesn't delete, since now, and whether a monthly fee goes on with it; undefined when it is only tried again soon */
async function stuckAt(env: PhoneEnv, companyId: string, now: number): Promise<Data["ending"]> {
  const x = await env.DB.prepare(`SELECT COUNT(*) AS n, MAX(kind = 'old_campaign') AS fee FROM phone_compliance WHERE company_id = ? AND ${LEFT} AND status IN ('refused', 'SUSPENDED')`).bind(companyId).first<{ n: number; fee: number | null }>();
  return x?.n ? { at: now, fee: !!x.fee } : undefined;
}

/** The owner hears it when a stopped registration is really gone at Twilio, and
 *  once when that takes days (mail() notes that it went out). Kept with the state (the next run mails it), only
 *  while no run has the row and no other email waits: else a later tick. */
async function tellEnding(env: PhoneEnv, companyId: string, gone: boolean, now: number): Promise<void> {
  const x = dataOf(await textingRow(env.DB, companyId)).ending;
  if (!x || (!gone && (x.told || now - x.at < ENDING_LONG_MS))) return;
  const fee = money(cents(TEXTING_FEES.monthly));
  const held = !gone && !!(await env.DB.prepare(`SELECT 1 AS x FROM phone_compliance WHERE company_id = ? AND ${LEFT} AND status = 'SUSPENDED' LIMIT 1`).bind(companyId).first());
  const tell: Data["tell"] = gone
    ? { key: `ended:${x.at}`, subject: "Texting US numbers: the old registration has ended", lines: [`The registration that was stopped is now deleted at Twilio${x.fee ? `, and with it its ${fee} a month has ended` : ""}.`], at: now }
    : { key: `ending:${x.at}`, subject: "Texting US numbers: the old registration hasn't ended yet", lines: held ? [`The carriers suspended the registration that was stopped on ${nowIso(x.at).slice(0, 10)}, so it can't be deleted at Twilio${x.fee ? `, and its ${fee} a month goes on` : ""}.`, "", "Our support was told and can ask Twilio about it. We look every day, and mail you when it has ended."] : [`Twilio still hasn't deleted the registration that was stopped on ${nowIso(x.at).slice(0, 10)}${x.fee ? `, so its ${fee} a month goes on` : ""}.`, "", "You don't have to do anything: we were told, it is tried again every day, and we mail you when it has ended."], at: now };
  await env.DB.prepare(
    `UPDATE phone_texting SET data = json_set(data, '$.tell', json(?2)), next_at = ?3
     WHERE company_id = ?1 AND json_extract(data, '$.ending.at') = ?4 AND json_extract(data, '$.tell') IS NULL AND (lease_until IS NULL OR lease_until < ?5)`
  )
    .bind(companyId, JSON.stringify(tell), nowIso(now), x.at, nowIso(Date.now()))
    .run();
}

async function stop(r: Run, e: Fix | Short): Promise<void> {
  const url = await pageLink(r.env, r.t.company_id);
  const again = r.d.agreed?.at ?? "";
  delete r.d.fails;
  if (e instanceof Short) {
    if (e.what === "credit") toTell(r, `wallet:${r.t.step}:${again}`, "Texting US numbers waits for credit", [e.say, "", "Ask your AI to add credit to the wallet. It goes on by itself after that."]);
    else toTell(r, `limit:${r.t.step}:${again}`, "Texting US numbers waits for your spending limit", [e.say, "", "It goes on by itself once the limit is raised."]);
    await put(r, { state: "wallet", problem: e.say.slice(0, 1500) });
    return;
  }
  // It was on in the name of the owner before: the new one registers their own
  if (r.t.state === "live" && handedOver(r.t)) await retired(r.env, r.t.company_id, true, r.now);
  toTell(
    r,
    `fix:${r.t.step}:${again}`,
    e.whose === "ours" ? "Texting US numbers waits for us" : "Texting US numbers: something to change",
    e.whose === "ours"
      ? [e.say, "", "There is nothing for you to do now: we were told, and you hear from us. Your answers are kept; after that, say yes again on the page:", url]
      : e.whose === "maybe"
      ? [e.say, "", "Look at your answers on the page: if something there is wrong, change it and send it again. If not, there is nothing for you to do now: we were told, and look at it.", url]
      : [e.say, "", ...(r.t.facts_sealed ? ["Your answers are still there. Change what is wrong and send it again:"] : ["The page shows what you can do:"]), url],
    { url, button: "Open the page" }
  );
  await put(r, { state: "fix", problem: e.say.slice(0, 1500) });
}

async function steps(r: Run): Promise<number> {
  const mine = await filled(r.env, r.t);
  if (!mine?.texts) throw new Fix("What you filled in isn't here any more. Please fill in the page again.");
  const { facts, texts } = mine;
  r.hide = unquoted(facts, texts);
  const order: TextingStep[] = r.t.route === "local" ? ["number", "business", "brand", "campaign"] : ["number", "review"];
  for (let i = Math.max(0, order.indexOf(r.t.step)); i < order.length; i++) {
    if (r.t.step !== order[i] || r.t.state !== "working") await put(r, { step: order[i], state: "working", problem: null });
    const n: Next = order[i] === "number" ? await number(r) : order[i] === "business" ? await business(r, facts) : order[i] === "brand" ? await brand(r) : order[i] === "campaign" ? await campaign(r, facts, texts) : await review(r, facts, texts);
    if (n !== "next") return n.waitMs;
  }
  const others = (await liveNumbers(r.env.DB, r.t.company_id)).some((x) => x.sid !== r.d.numberSid);
  toTell(r, `live:${r.d.agreed?.at ?? ""}`, others ? "The carriers said yes to your texts: one step left" : "You can text US numbers now", [`The carriers said yes: your company can text US numbers from ${r.d.number}.`, "", ...appStep(r, others, texts)]);
  // Live: what the founder filled in is at Twilio, so not here any more; the texts the carriers read stay
  await put(r, { state: "live", step: "done", problem: null, facts_sealed: null, texts: JSON.stringify(texts) });
  return 24 * 60 * MIN;
}

/** What is left to do once the carriers know the number: the phone app texts
 *  from the number in its own settings, which we don't change for them */
function appStep(r: Run, others: boolean, texts: Texts | null): string[] {
  const confirm = texts?.confirm;
  return [
    others ? `One step left. Your phone app sends from the number in its settings, and US carriers refuse texts from any other number than ${r.d.number}.` : "Before the first text, let your AI check the phone app.",
    `Ask your AI: “Make our phone app send its texts from ${r.d.number}${confirm ? `, and confirm to new people with: ${confirm}` : ""}”.`,
    "",
    ...(r.t.route === "local" ? ["The carriers may take a few more days to know the number; a text that doesn't arrive in that time says so in your phone app.", ""] : []),
    "Text only people who agreed to it. Someone who replies STOP gets no more texts from you: that works by itself."
  ];
}

/** The number the texts come from: the company's own, or bought now at the price the founder saw. */
async function number(r: Run): Promise<Next> {
  const all = await liveNumbers(r.env.DB, r.t.company_id);
  const have = all.find((n) => n.sid === r.d.numberSid && isFor(r.t.route)(n)) ?? all.find(isFor(r.t.route));
  if (have) {
    Object.assign(r.d, { number: have.number, numberSid: have.sid });
    await put(r);
    return "next";
  }
  if (!r.d.numberCents) throw new Fix("The company has no US number to text from any more. Look at the price of a new one and say yes again.");
  await underLimit(r, r.d.numberCents / 100);
  const found = await searchNumbers(r.env, r.t.company_id, { country: "US", type: r.t.route });
  const free = "numbers" in found ? found.numbers.find((n: { sms: boolean; needs: string | null }) => n.sms && !n.needs) : null;
  if (!free) throw new Error("no number free now");
  await put(r);
  const like = all.find((n) => n.app);
  const routes = like ? await routesOf(r, like) : null;
  const got = await buyNumber(r.env, r.t.company_id, { number: free.number, type: r.t.route, app: routes ? like!.app : null, routes, yes: r.d.numberCents }, r.now);
  if (!got.ok) {
    if (/walletSettings limits/.test(got.error)) throw new Short(got.error, "limit");
    if (/wallet|credit|card/i.test(got.error)) throw new Short(got.error);
    // Gone since the search, a hiccup, or three tries today: another one later
    if (/doesn't know|^No price|numbers a day|Nothing was charged/.test(got.error)) throw new Error(got.error);
    throw new Fix(got.error);
  }
  Object.assign(r.d, { number: got.number.number, numberSid: got.number.sid });
  await put(r);
  return "next";
}

/** The paths of the app on another number, as Twilio has them: the new number answers the same. */
async function routesOf(r: Run, n: PhoneNumberRow): Promise<PhoneAppSettings | null> {
  const x = await twilio(r.creds, "GET", `${TWILIO_HOSTS.api}/Accounts/${r.creds.user}/IncomingPhoneNumbers/${n.sid}.json`).catch(() => null);
  const base = phoneHookBase(await phoneOrigin(r.env, r.t.company_id), r.t.company_id, n.app!, "production");
  const path = (u: unknown) => (typeof u === "string" && u.startsWith(base + "/") ? u.slice(base.length) : null);
  const routes = { voice: path(x?.voice_url), sms: path(x?.sms_url) };
  return routes.voice || routes.sms ? routes : null;
}

const REGION: Record<string, string> = { US: "USA_AND_CANADA", CA: "USA_AND_CANADA" };
const EUROPE = "AD AL AT AX BA BE BG BY CH CY CZ DE DK EE ES FI FO FR GB GG GI GR HR HU IE IM IS IT JE LI LT LU LV MC MD ME MK MT NL NO PL PT RO RS SE SI SK SM UA VA XK".split(" ");
const LATAM = "AR BO BR BZ CL CO CR CU DO EC GT GY HN HT JM MX NI PA PE PR PY SR SV TT UY VE BB BS".split(" ");
const AFRICA = "AO BF BI BJ BW CD CF CG CI CM CV DJ DZ EG ER ET GA GH GM GN GQ GW KE KM LR LS LY MA MG ML MR MU MW MZ NA NE NG RW SC SD SL SN SO SS ST SZ TD TG TN TZ UG ZA ZM ZW".split(" ");
const regionOf = (cc: string) => REGION[cc] ?? (EUROPE.includes(cc) ? "EUROPE" : LATAM.includes(cc) ? "LATIN_AMERICA" : AFRICA.includes(cc) ? "AFRICA" : "ASIA");

/** Twilio's kind of number for a brand, and the number as it wants it: the
 *  own country's tax number goes under EIN outside the US, digits only */
export const brandNumber = (f: Pick<Facts, "country" | "regNumber">) =>
  f.country === "US" ? { identifier: "EIN", number: f.regNumber } : f.country === "CA" ? { identifier: "CBN", number: f.regNumber.replace(/\D/g, "").slice(0, 9) } : { identifier: "EIN", number: f.regNumber.replace(/\D/g, "") };

/** ... and for toll-free, where the register is named */
export function tollfreeAuthority(f: Pick<Facts, "country" | "regNumber">): string {
  const v = f.regNumber.replace(/[\s.-]/g, "").toUpperCase();
  const own: Record<string, string> = { US: "EIN", CA: "CBN", GB: "CRN", AU: "ABN", NZ: "NZBN", FR: "SIREN", BR: "CNPJ", CH: "UID", HK: "BRN", ES: "NIF" };
  // A VAT number starts with its country's letters
  if (new RegExp(`^${f.country === "GR" ? "EL" : f.country}[A-Z0-9]{7,}$`).test(v)) return f.country === "DE" ? "USt-IdNr" : f.country === "CH" ? "UID" : "VAT";
  if (f.country === "AU" && v.length === 9) return "ACN";
  if (f.country === "FR" && v.length === 14) return "SIRET";
  return own[f.country] ?? "OTHER";
}

/** What Twilio's own check of a profile says, in its words */
function evaluationSays(results: unknown): string {
  const why: string[] = [];
  const walk = (o: any): void => {
    if (Array.isArray(o)) o.forEach(walk);
    else if (o && typeof o === "object") {
      if (typeof o.failure_reason === "string" && o.failure_reason) why.push(`${o.friendly_name ? `${o.friendly_name}: ` : ""}${o.failure_reason}`);
      Object.values(o).forEach((v) => typeof v === "object" && walk(v));
    }
  };
  walk(results);
  return [...new Set(why)].slice(0, 5).join(" ");
}

/** The business and who represents it, at Twilio. Free. */
async function business(r: Run, f: Facts): Promise<Next> {
  const at = { CustomerName: f.legalName, Street: f.street, City: f.city, Region: f.region, PostalCode: f.postal };
  const label = "texting, address";
  let old = last((await records(r.env.DB, r.t.company_id, "address")).filter((x) => x.label === label));
  const url = `${TWILIO_HOSTS.api}/Accounts/${r.creds.user}/Addresses`;
  try {
    // An address can't move to another country: then a new one
    const at0 = old && (await twilio(r.creds, "GET", `${url}/${old.sid}.json`).catch((e) => {
      if (!(e instanceof TwilioError && e.status === 404)) throw e;
    }));
    if (at0?.iso_country !== f.country) old = undefined;
    const a = await twilio(r.creds, "POST", old ? `${url}/${old.sid}.json` : `${url}.json`, old ? at : { ...at, IsoCountry: f.country, FriendlyName: f.legalName.slice(0, 64) });
    await save(r.env.DB, r.t.company_id, "address", a.sid, label, a.validated ? "validated" : "not validated");
    const n = brandNumber(f);
    const p = await putProfile(r.env, r.row, r.creds, {
      business_name: f.legalName,
      business_type: KINDS[f.kind].us!,
      business_industry: f.kind === "nonprofit" ? "NOT_FOR_PROFIT" : f.industry,
      business_registration_identifier: n.identifier,
      business_registration_number: n.number,
      business_regions_of_operation: regionOf(f.country),
      website_url: f.website,
      rep_first_name: f.firstName,
      rep_last_name: f.lastName,
      rep_email: f.email,
      rep_phone_number: f.phone,
      rep_business_title: f.role,
      rep_job_position: f.role,
      address_sid: a.sid
      // Our record without the name: what they filled in is forgotten after 90 days (/privacy)
    }, false, true);
    // Non-profit is a US thing at the carriers
    const m = p.problems ? p : await putA2pProfile(r.env, r.row, r.creds, p.sid, f.kind === "nonprofit" && f.country === "US" ? "non-profit" : "private");
    if (m.problems) throw notTaken(r, "The business details aren't complete for the carriers.", evaluationSays(m.problems), "founder");
  } catch (e) {
    throw refused(r, e, "The carriers' form didn't take the business details");
  }
  return "next";
}

const NOT_YOU = "It isn't about your answers.";
/** Twilio said no to what was sent (not a hiccup): the founder reads why, and we hear it too. */
function refused(r: Run, e: unknown, what: string): unknown {
  return isRefusal(e) ? notTaken(r, `${what}:`, e.message.replace(/^Twilio: /, ""), "maybe", undefined, brief(e)) : e;
}
/** A no about our primary profile, or the profile's id we send, is ours to solve; the company's own customer profile holds what the founder filled in */
const OUR_SIDE = /primary[ _-](customer[ _-]|business[ _-])?(profile|bundle)|CustomerProfile(Bundle)?Sid\b/i;
function notTaken(r: Run, what: string, why: string, whose: "founder" | "maybe", say = `${what} ${r.hide?.(why) ?? why}`.trim(), code = ""): Fix {
  // For us without Twilio's words: they can quote what was filled in
  const ref = [what.replace(/:$/, "."), code && `${code}.`].filter(Boolean).join(" ");
  return OUR_SIDE.test(why) ? new Fix(`Twilio can't take your registration right now, because of something in our account there. ${NOT_YOU}`, "ours", `${ref} It is about our own profile in Twilio's console. Write to the owner when it is solved, so they say yes again on the page.`) : new Fix(say, whose, `${ref} Twilio's words went to the owner; its console has them too.`);
}

/** The company's monthly limit, looked at again before each cost: over it the whole phone would stop */
async function underLimit(r: Run, usd: number): Promise<void> {
  const cap = await companyCap(r.env.DB, r.t.company_id);
  const spent = (await monthCharged(r.env.DB, r.t.company_id, r.now)) / MICROS;
  if (spent + usd >= cap) throw new Short(`The next step costs ${money(usd)}. The company may spend ${money(cap)} a month and has spent ${money(spent)} on its phone: with this it would reach that and the phone would stop. Ask your AI to raise the company's monthly limit.`, "limit");
}

/** The one place that makes a fee: once per yes, noted before it is sent. */
async function pay(r: Run, what: Fee, post: () => Promise<any>): Promise<any | null> {
  if (r.d.attempt?.what === what && r.now - r.d.attempt.at < UNSURE_MS) return null;
  // The one before never got an answer and isn't in Twilio's list: it wasn't made, so its yes still counts
  if (r.d.attempt?.what !== what && r.d.paid[what] >= r.d.allowed[what]) throw new Fix("The carriers want to check it again, which has a price. Look at it and say yes again.");
  // The one who said yes must own the company now: read again right before the money
  const owner = await r.env.DB.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(r.t.company_id).first<{ user_id: string }>();
  if (!owner || owner.user_id !== r.t.user_id) throw new Lost();
  if (r.d.agreed?.by !== owner.user_id) throw new Fix("The company has a new owner. Look at the price and say yes again.");
  const fee = cents(TEXTING_FEES[what]);
  await underLimit(r, fee);
  const have = await availableUsd(r.env.DB, r.t.user_id);
  if (have < fee) throw new Short(`The next step costs ${money(fee)}; the company's wallet has ${money(Math.max(0, have))}.`);
  if (r.d.attempt?.what !== what) r.d.paid[what]++;
  r.d.attempt = { what, at: r.now };
  await put(r);
  try {
    const x = await post();
    if (!x?.sid) throw new TwilioError(500, null, "Twilio made nothing.");
    return x;
  } catch (e) {
    // A clear no: nothing was made
    if (e instanceof TwilioError && e.status >= 400 && e.status < 500 && e.status !== 408) {
      r.d.paid[what]--;
      r.d.attempt = undefined;
      await put(r);
      if (e.status === 429) return null;
    }
    throw refused(r, e, "The carriers' form didn't take it");
  }
}
async function made(r: Run): Promise<void> {
  r.d.attempt = undefined;
  await put(r);
}

const errorsIn = (detail: string | null | undefined): string[] => {
  const d = detailOf(detail) as { failure?: unknown; errors?: any[]; edit?: boolean };
  const list = [...(Array.isArray(d.errors) ? d.errors : []).map((e) => (typeof e === "string" ? e : e?.description || e?.reason || e?.message || (e?.fields?.length ? `Check: ${e.fields.join(", ")}` : ""))), ...(typeof d.failure === "string" ? [d.failure] : [])];
  return [...new Set(list.map((x) => String(x || "").trim()).filter(Boolean))].slice(0, 5);
};
/** What to change, from the carriers' own words */
const ADVICE: [RegExp, string][] = [
  [/privacy/i, `Your privacy page must open for everyone and say: “${PRIVACY_WORDS}”`],
  [/terms/i, "Your terms page must open for everyone and name the texts, how often, that rates may apply, and STOP and HELP."],
  [/opt.?in|call.to.action|\bCTA\b|consent|message.flow/i, "Show exactly where people agree to get texts. In a form the box starts empty and nobody has to tick it."],
  [/web ?site|url|link/i, "Your website must open without signing in and show the same business name."],
  [/sample/i, "The examples must be texts you would really send, with your business's name."],
  [/tax|EIN|registration.number|legal.name|business.name|not.*match|mismatch|identity/i, "The legal name and the number must be letter for letter as on the register's or the tax office's own document. A new number can take 30 to 90 days to be known."],
  [/SHAFT|alcohol|cannabis|gambl|lending|disallow|prohibit/i, "The carriers don't allow this kind of business or text at all; changing the words won't help."]
];
/** hide: only over their words; the advice is found in them as they came */
export function rejection(what: string, detail: string | null | undefined, hide: Run["hide"]): string {
  const why = errorsIn(detail);
  const advice = ADVICE.filter(([re]) => why.some((w) => re.test(w.slice(0, MAX_WORDS)))).map(([, a]) => a);
  return [`${what}${why.length ? ` They said: ${(hide?.(why.join(" ")) ?? why.join(" ")).slice(0, 700)}` : " They gave no reason."}`, ...advice.slice(0, 3)].join("\n\n");
}
/** Refused by the carriers: for the founder, unless it is about our side */
const rejected = (r: Run, what: string, detail: string | null | undefined): Fix => notTaken(r, what, errorsIn(detail).join(" "), "founder", rejection(what, detail, r.hide));
const STOPPED = "The carriers stopped your texts. Ask our support to look at it with Twilio. Until that is solved, don't send these texts from another number or another way: the carriers see that as getting around the stop.";
/** The carriers hold a registration of the company (also one from before): nothing new until our support solved it */
export async function suspended(db: D1Database, companyId: string, creds?: TwilioCreds): Promise<boolean> {
  const held = (await records(db, companyId)).filter((x) => x.status === "SUSPENDED");
  if (!creds) return held.length > 0;
  for (const rec of held) {
    const s = await refresh(creds, { ...rec, kind: rec.kind.replace(/^old_/, "") }).catch((e) => (e instanceof TwilioError && e.status === 404 ? { status: "deleted" } : { status: rec.status }));
    if (s.status === "SUSPENDED") return true;
    await db.prepare(`UPDATE phone_compliance SET status = ? WHERE company_id = ? AND sid = ?`).bind(s.status, companyId, rec.sid).run();
  }
  return false;
}
const OTHER_NUMBER = "You can also pick a toll-free number on the page: that has one check and no registration fee.";

/** A record read again at Twilio; null when it is gone there. */
async function fresh(r: Run, rec: Rec): Promise<Rec | null> {
  try {
    const s = await refresh(r.creds, rec);
    await save(r.env.DB, r.t.company_id, rec.kind, rec.sid, rec.label || rec.kind, s.status, s.detail);
    // Twilio's words for this run only: save() doesn't keep them
    return { ...rec, status: s.status, detail: s.detail === undefined ? null : JSON.stringify(s.detail) };
  } catch (e) {
    if (!(e instanceof TwilioError && e.status === 404)) throw e;
    await r.env.DB.prepare(`DELETE FROM phone_compliance WHERE company_id = ? AND sid = ?`).bind(r.t.company_id, rec.sid).run();
    return null;
  }
}

async function brand(r: Run): Promise<Next> {
  const co = r.t.company_id;
  const url = `${TWILIO_HOSTS.messaging}/a2p/BrandRegistrations`;
  const label = "A2P brand (low volume)";
  let rec = last(await records(r.env.DB, co, "brand")) ?? null;
  if (rec) rec = await fresh(r, rec);
  if (!rec) {
    const [profile] = (await records(r.env.DB, co, "profile")).slice(-1);
    // One made and never answered is taken over: on the profile the company has now, so not one of the business before
    const old = new Set((await records(r.env.DB, co, "old_brand")).map((x) => x.sid));
    const cut = r.d.cut ? Date.parse(r.d.cut) : 0;
    let b = (await twilioList(r.creds, url, "data", { PageSize: 50 }, 50)).find((x) => !!profile && x?.customer_profile_bundle_sid === profile.sid && String(x?.brand_type || "STANDARD") !== "SOLE_PROPRIETOR" && !/^DELET/.test(String(x?.status)) && !old.has(x?.sid) && !(Date.parse(x?.date_created) <= cut));
    if (!b) {
      const [a2p] = (await records(r.env.DB, co, "a2p_profile")).slice(-1);
      b = await pay(r, "brand", () => twilio(r.creds, "POST", url, { CustomerProfileBundleSid: profile?.sid, A2PProfileBundleSid: a2p?.sid, BrandType: "STANDARD", SkipAutomaticSecVet: true }));
      if (!b) return { waitMs: 15 * MIN };
    }
    await put(r);
    await save(r.env.DB, co, "brand", b.sid, label, b.status ?? "PENDING");
    await made(r);
    return { waitMs: 0 };
  }
  if (rec.status === "APPROVED") return "next";
  if (rec.status === "FAILED") {
    // Corrected by the founder: the business details went to Twilio in the step before, now looked at again. Free, three times
    if (r.d.again === "brand" && (r.d.brandUpdates ?? 0) < 3) {
      const b = await twilio(r.creds, "POST", `${url}/${rec.sid}`).catch((e) => {
        throw refused(r, e, "The carriers didn't take the change");
      });
      r.d.again = undefined;
      r.d.brandUpdates = (r.d.brandUpdates ?? 0) + 1;
      await save(r.env.DB, co, "brand", rec.sid, label, b.status === "FAILED" ? "PENDING" : (b.status ?? "PENDING"));
      await put(r);
      return { waitMs: 15 * MIN };
    }
    const no = rejected(r, "The carriers didn't recognise the business.", rec.detail);
    if (no.whose === "ours") throw no;
    throw new Fix(`${no.say}\n\n${(r.d.brandUpdates ?? 0) >= 3 ? "The carriers take three corrections, and those are used." : ""} ${OTHER_NUMBER}`.replace("\n\n ", "\n\n"));
  }
  if (rec.status === "SUSPENDED" || /^DELET/.test(rec.status ?? "")) throw new Fix(rejection(STOPPED, rec.detail, r.hide));
  return { waitMs: 60 * MIN };
}

/** Something of a stopped registration is still at Twilio and in the way of the
 *  new one: ours to solve, and the owner is mailed when it is gone. Only not
 *  answered yet: again later. */
async function inTheWay(r: Run, kind: "old_service" | "old_tollfree", what: string, say: string): Promise<Error> {
  const old = (await records(r.env.DB, r.t.company_id, kind)).filter((x) => x.status !== "deleted");
  if (!old.some((x) => x.status === "refused")) return new Error(`the stopped ${what} isn't deleted yet`);
  r.d.ending ??= await stuckAt(r.env, r.t.company_id, r.now);
  return new Fix(`${say} We try that every day. ${NOT_YOU}`, "ours", `Twilio doesn't delete the stopped ${what} ${old.map((x) => x.sid).join(", ")}, so ${r.d.number} can't be registered anew. Delete it in Twilio's console; the owner is mailed by itself once it is gone.`);
}

/** The messaging service, with every US number of the company in it. */
async function service(r: Run): Promise<string> {
  const co = r.t.company_id;
  let sid = last(await records(r.env.DB, co, "service"))?.sid;
  if (!sid) {
    // Its numbers keep their own SMS address (our hook), so receiving stays as it is
    sid = (await twilio(r.creds, "POST", `${TWILIO_HOSTS.messaging}/Services`, { FriendlyName: "US texting", UseInboundWebhookOnNumber: true })).sid as string;
    await save(r.env.DB, co, "service", sid, "US texting", "made");
  }
  const url = `${TWILIO_HOSTS.messaging}/Services/${sid}/PhoneNumbers`;
  const inIt = new Set((await twilioList(r.creds, url, "phone_numbers", { PageSize: 50 }, 200)).map((n) => n.sid));
  for (const n of (await liveNumbers(r.env.DB, co)).filter(isFor("local"))) if (!inIt.has(n.sid))
      await twilio(r.creds, "POST", url, { PhoneNumberSid: n.sid }).catch(async (e) => {
        // A number is in one service at a time: still in the stopped one? On already: that isn't turned off for it
        const old = isRefusal(e) && r.t.state !== "live" && (await records(r.env.DB, co, "old_service")).some((x) => x.status !== "deleted");
        throw old ? await inTheWay(r, "old_service", "messaging service", `Your number ${n.number} is still in the registration that was stopped before at Twilio, and it can't join a new one before that is deleted.`) : e;
      });
  return sid;
}

async function campaign(r: Run, f: Facts, x: Texts): Promise<Next> {
  const co = r.t.company_id;
  let rec = last(await records(r.env.DB, co, "campaign")) ?? null;
  if (rec) rec = await fresh(r, rec);
  const links = [x.description, ...x.samples].some((s) => /https?:\/\/|www\./i.test(s));
  const say = { Description: x.description, MessageFlow: x.flow, MessageSamples: x.samples, HasEmbeddedLinks: links, HasEmbeddedPhone: x.samples.some((s) => /\+?\d[\d\s().-]{8,}\d/.test(s)) };
  const pages = { PrivacyPolicyUrl: f.privacyUrl, TermsAndConditionsUrl: f.termsUrl };
  if (rec?.status === "FAILED" && r.d.again === "campaign") {
    const [sid, svc] = rec.sid.includes(":") ? rec.sid.split(":") : [rec.sid, (detailOf(rec.detail)).service ?? ""];
    const url = `${TWILIO_HOSTS.messaging}/Services/${svc}/Compliance/Usa2p/${sid}`;
    try {
      // Changed in place: no new fee. Twilio opens this per account (a private beta, 27 Dec 2026)
      const c = await twilio(r.creds, "POST", url, { ...say, ...pages, AgeGated: false, DirectLending: false });
      r.d.again = undefined;
      r.d.allowed.campaign = r.d.paid.campaign;
      await save(r.env.DB, co, "campaign", rec.sid, rec.label || "LOW_VOLUME", c.campaign_status === "FAILED" ? "PENDING" : (c.campaign_status ?? "PENDING"), { service: svc });
      await put(r);
      return { waitMs: 60 * MIN };
    } catch (e) {
      if (!(e instanceof TwilioError && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429)) throw e;
    }
    // Not open for us: the refused one goes, and a new one is made (with its fee, in the yes)
    await twilio(r.creds, "DELETE", url).catch((e) => {
      if (!(e instanceof TwilioError && e.status === 404)) throw e;
    });
    await r.env.DB.prepare(`DELETE FROM phone_compliance WHERE company_id = ? AND sid = ?`).bind(co, rec.sid).run();
    r.d.again = undefined;
    await put(r);
    rec = null;
  }
  if (!rec) {
    const svc = await service(r);
    const url = `${TWILIO_HOSTS.messaging}/Services/${svc}/Compliance/Usa2p`;
    let c = (await twilioList(r.creds, url, "compliance", { PageSize: 20 }, 20))[0];
    if (!c) {
      const b = last(await records(r.env.DB, co, "brand"))!;
      // STOP, START and HELP are Twilio's own on these numbers, so the campaign names none
      c = await pay(r, "campaign", () => twilio(r.creds, "POST", url, { BrandRegistrationSid: b.sid, UsAppToPersonUsecase: "LOW_VOLUME", ...say, ...pages, OptInMessage: x.confirm }));
      if (!c) return { waitMs: 15 * MIN };
    }
    await put(r);
    await save(r.env.DB, co, "campaign", campaignKey(c.sid, svc), "LOW_VOLUME", c.campaign_status ?? "PENDING", { service: svc });
    await made(r);
    return { waitMs: 60 * MIN };
  }
  if (rec.status === "VERIFIED") {
    await service(r);
    return "next";
  }
  if (rec.status === "FAILED") throw rejected(r, "The carriers didn't accept the texts.", rec.detail);
  if (rec.status === "SUSPENDED") throw new Fix(rejection(STOPPED, rec.detail, r.hide));
  return { waitMs: 60 * MIN };
}

/** Toll-free: one request with everything. Free. */
async function review(r: Run, f: Facts, x: Texts): Promise<Next> {
  const co = r.t.company_id;
  const url = `${TWILIO_HOSTS.messaging}/Tollfree/Verifications`;
  // Per number: another one needs its own check
  const label = `Toll-free texting (${r.d.numberSid})`;
  const keep = (v: any) => save(r.env.DB, co, "tollfree", v.sid, label, v.status ?? "PENDING_REVIEW", tollfreeDetail(v) ?? {});
  let rec = last((await records(r.env.DB, co, "tollfree")).filter((x) => x.label === label)) ?? null;
  if (rec) rec = await fresh(r, rec);
  const person = f.kind === "person";
  const form = {
    BusinessName: f.legalName,
    ...(f.tradeName ? { DoingBusinessAs: f.tradeName } : {}),
    BusinessWebsite: f.website,
    BusinessType: KINDS[f.kind].tollfree,
    ...(person ? {} : { BusinessRegistrationNumber: f.regNumber, BusinessRegistrationAuthority: tollfreeAuthority(f), BusinessRegistrationCountry: f.country }),
    BusinessStreetAddress: f.street,
    BusinessCity: f.city,
    BusinessStateProvinceRegion: f.region,
    BusinessPostalCode: f.postal,
    BusinessCountry: f.country,
    BusinessContactFirstName: f.firstName,
    BusinessContactLastName: f.lastName,
    BusinessContactEmail: f.email,
    BusinessContactPhone: f.phone,
    NotificationEmail: await twilioMailTo(r.env, r.row),
    UseCaseCategories: f.uses.map((u) => USES[u].category),
    UseCaseSummary: x.description,
    ProductionMessageSample: x.samples.join("\n\n"),
    OptInImageUrls: [f.optInUrl],
    OptInType: OPT_INS[f.optIn].type,
    ...(f.optIn === "text" ? { OptInKeywords: ["START"] } : {}),
    OptInConfirmationMessage: x.confirm,
    HelpMessageSample: helpText(f),
    AdditionalInformation: x.flow,
    MessageVolume: f.volume,
    PrivacyPolicyUrl: f.privacyUrl,
    TermsAndConditionsUrl: f.termsUrl
  };
  try {
    if (rec?.status === "TWILIO_REJECTED" && r.d.again === "review") {
      if (detailOf(rec.detail).edit) {
        const v = await twilio(r.creds, "POST", `${url}/${rec.sid}`, { ...form, EditReason: "Corrected by the business" });
        await keep({ ...v, sid: rec.sid, status: v.status === "TWILIO_REJECTED" ? "PENDING_REVIEW" : v.status });
        r.d.again = undefined;
        await put(r);
        return { waitMs: 60 * MIN };
      }
      // Past the days it could be changed: a new request
      await twilio(r.creds, "DELETE", `${url}/${rec.sid}`).catch((e) => {
        if (!(e instanceof TwilioError && e.status === 404)) throw e;
      });
      await r.env.DB.prepare(`DELETE FROM phone_compliance WHERE company_id = ? AND sid = ?`).bind(co, rec.sid).run();
      r.d.again = undefined;
      await put(r);
      rec = null;
    }
    if (!rec) {
      // One made and never answered is taken over; never one that was stopped
      const there = await twilioList(r.creds, url, "verifications", { TollfreePhoneNumberSid: r.d.numberSid, PageSize: 20 }, 20);
      const old = new Map((await records(r.env.DB, co, "old_tollfree")).map((x) => [x.sid, x.status]));
      let v = there.find((x) => !old.has(x?.sid));
      if (!v && there.some((x) => old.get(x?.sid) !== "deleted")) {
        throw await inTheWay(r, "old_tollfree", "toll-free request", `Your number ${r.d.number} still has the request that was stopped before at Twilio, and it takes no new one before that is deleted.`);
      }
      v ??= await twilio(r.creds, "POST", url, { ...form, TollfreePhoneNumberSid: r.d.numberSid });
      await keep(v);
      r.d.again = undefined;
      await put(r);
      return { waitMs: 60 * MIN };
    }
  } catch (e) {
    throw refused(r, e, "The carriers' form didn't take it");
  }
  if (rec.status === "TWILIO_APPROVED") return "next";
  if (rec.status === "TWILIO_REJECTED") throw rejected(r, "The carriers didn't accept the request.", rec.detail);
  return { waitMs: 60 * MIN };
}

/** Texting is on: once a day still so, and numbers bought since then join. */
async function watch(r: Run): Promise<number> {
  const all = await liveNumbers(r.env.DB, r.t.company_id);
  if (!all.some((n) => n.sid === r.d.numberSid)) {
    // Released. Local: the registration is the company's, another US number of theirs joins it
    const other = r.t.route === "local" ? all.find(isFor("local")) : undefined;
    if (!other) throw new Fix(`The number ${r.d.number ?? "for your texts"} isn't the company's any more, so texting US numbers is off. ${r.t.route === "local" ? "The registration with the carriers still costs its monthly fee. Pick a new number and say yes again, or stop the registration on the page." : "Pick a new number and say yes again, or leave it off."}`);
    const was = r.d.number;
    Object.assign(r.d, { number: other.number, numberSid: other.sid });
    toTell(r, `live:${r.d.agreed?.at ?? ""}:${other.sid}`, "Your texts to US numbers need another number: one step left", [`The number ${was ?? "for your texts"} isn't the company's any more. ${other.number} takes over: the carriers' yes counts for it too.`, "", ...appStep(r, true, await textsOf(r.env, r.t))]);
    await put(r);
  }
  const rec = last((await records(r.env.DB, r.t.company_id, r.t.route === "local" ? "campaign" : "tollfree")).filter((x) => r.t.route === "local" || x.label?.includes(r.d.numberSid!)));
  const now = rec ? await fresh(r, rec) : null;
  const ended = !now || ["FAILED", "SUSPENDED", "TWILIO_REJECTED"].includes(now.status ?? "");
  // Of the owner before: their words aren't for the new one
  if (ended) throw new Fix(handedOver(r.t) ? `${STOPPED} It was registered by the owner before you.` : rejection(STOPPED, now?.detail, r.hide));
  if (r.t.route === "local") await service(r);
  return 24 * 60 * MIN;
}

// ---------- The end of a registration ----------

const OF_TEXTING = `(kind IN ('profile', 'a2p_profile', 'brand', 'campaign', 'service', 'tollfree') OR (kind = 'address' AND label LIKE 'texting, %'))`;
const retired = (env: PhoneEnv, companyId: string, who: boolean, now: number) =>
  env.DB.prepare(retireSql(who)).bind(null, companyId, nowIso(now)).run();

/** The founder stops texting US numbers: the registration ends at the
 *  carriers, and with it the monthly fee. business: that changed too, so it
 *  is registered anew the next time. The numbers stay. gone: also at Twilio
 *  (else its fee goes on; it is tried again and the owner mailed). */
export async function stopTexting(env: PhoneEnv, companyId: string, userId: string, business: boolean, now = Date.now()): Promise<{ ok: true; gone: boolean; fee: boolean } | { ok: false; error: string }> {
  const no = (error: string) => ({ ok: false as const, error });
  const t = await textingRow(env.DB, companyId);
  if (!t || t.state === "draft") return no("There is no registration to stop.");
  if (t.user_id !== userId) return no("The company has a new owner: open the page again.");
  const a = await activeAccount(env, companyId);
  if ("error" in a) return no(a.error);
  if (await suspended(env.DB, companyId, a.creds)) return no(`${STOPPED} A registration the carriers hold can't be stopped here either; our support can ask Twilio.`);
  const d = dataOf(t);
  const who = business || handedOver(t);
  const at = nowIso(now);
  // Only a campaign has a monthly fee
  const fee = !!d.ending?.fee || d.attempt?.what === "campaign" || (await records(env.DB, companyId, "campaign")).length > 0;
  const ending: Data["ending"] = { at: d.ending?.at ?? now, fee };
  const data = { ending, paid: d.paid, allowed: d.paid, handed: d.handed, cut: who ? at : d.cut, attempt: d.attempt?.what === "brand" && !who ? d.attempt : undefined };
  // Both or neither: a registration that is off here with its records in use would never end at Twilio
  const free = `t.company_id = ?2 AND t.state != 'draft' AND t.updated_at = ?4 AND (t.lease_until IS NULL OR t.lease_until < ?5)`;
  const [, w] = await env.DB.batch([
    env.DB.prepare(`${retireSql(who)} AND EXISTS (SELECT 1 FROM phone_texting t WHERE ${free})`).bind(null, companyId, at, t.updated_at, nowIso(Date.now())),
    env.DB.prepare(`UPDATE phone_texting AS t SET state = 'draft', step = 'number', problem = NULL, data = ?1, lease = NULL, lease_until = NULL, updated_at = ?3 WHERE ${free}`).bind(JSON.stringify(data), companyId, at, t.updated_at, nowIso(Date.now()))
  ]);
  if (!w.meta.changes) return no("It is working on it right now. Try again in a few minutes.");
  // Twilio not answering, or saying no: the tick goes on, and mails the owner when it is gone
  const gone = await sweep(env, companyId, a.creds, now).catch((e) => (console.error("texting: sweep later", companyId, brief(e)), false));
  if (gone) await env.DB.prepare(`UPDATE phone_texting SET data = json_remove(data, '$.ending') WHERE company_id = ? AND json_extract(data, '$.ending.at') = ?`).bind(companyId, ending.at).run();
  return { ok: true, gone, fee };
}

/** Ended registrations deleted at Twilio: the campaign (its fee ends with it),
 *  the messaging service with any campaign we never heard back about, the
 *  toll-free request. No answer: again, slower each time (15 minutes to 6
 *  hours). Refused by Twilio, or no answer for a day: once a day, and we are
 *  told (once a week). True when nothing is left there. */
async function sweep(env: PhoneEnv, companyId: string, creds: TwilioCreds, now: number): Promise<boolean> {
  const { results } = await env.DB.prepare(`SELECT * FROM phone_compliance WHERE company_id = ?2 AND ${SWEEP} ORDER BY kind`).bind(nowIso(now), companyId).all<Rec>();
  const drop = (url: string) =>
    twilio(creds, "DELETE", url).catch((e) => {
      if (!(e instanceof TwilioError && e.status === 404)) throw e;
    });
  for (const rec of results ?? []) {
    let status: string | null = "deleted";
    const d = detailOf(rec.detail) as { service?: string; tries?: number; next?: string };
    // The carriers hold it: not deletable. Looked at once a day, and deleted once they let it go
    if (rec.status === "SUSPENDED") {
      const s = await refresh(creds, { ...rec, kind: rec.kind.slice(4) }).catch((e) => ({ status: e instanceof TwilioError && e.status === 404 ? "deleted" : "SUSPENDED" }));
      if (s.status === "SUSPENDED" || s.status === "deleted") {
        if (s.status === "SUSPENDED") {
          d.next = nowIso(now + DAY);
          await alertOwner(env, `texting-sweep:${companyId}`, "Texting US numbers: a stopped registration is suspended at Twilio", `<p>Company ${escapeHtml(companyId)}, ${rec.kind.slice(4)} ${escapeHtml(rec.sid)}: it can't be deleted while the carriers hold it, and a campaign costs its monthly fee until then. Ask Twilio's support.</p>`, 7 * DAY);
        }
        await env.DB.prepare(`UPDATE phone_compliance SET status = ?, detail = ?, updated_at = ? WHERE company_id = ? AND sid = ?`).bind(s.status, JSON.stringify(d), nowIso(now), companyId, rec.sid).run();
        continue;
      }
      rec.status = s.status;
    }
    try {
      if (rec.kind === "old_tollfree") await drop(`${TWILIO_HOSTS.messaging}/Tollfree/Verifications/${rec.sid}`);
      else if (rec.kind === "old_campaign") {
        const [sid, svc] = rec.sid.includes(":") ? rec.sid.split(":") : [rec.sid, d.service];
        // Else Twilio's 404 on a wrong address would look like "gone"
        if (!svc) throw new Error("its messaging service isn't known");
        await drop(`${TWILIO_HOSTS.messaging}/Services/${svc}/Compliance/Usa2p/${sid}`);
      } else {
        const url = `${TWILIO_HOSTS.messaging}/Services/${rec.sid}`;
        const left = await twilioList(creds, `${url}/Compliance/Usa2p`, "compliance", { PageSize: 20 }, 20).catch((e) => {
          if (e instanceof TwilioError && e.status === 404) return [];
          throw e;
        });
        for (const c of left) await drop(`${url}/Compliance/Usa2p/${c.sid}`);
        await drop(url);
      }
    } catch (e) {
      d.tries = (d.tries ?? 0) + 1;
      const no = e instanceof TwilioError && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429;
      status = no || d.tries >= SWEEP_TRIES ? "refused" : rec.status;
      d.next = nowIso(now + (status === "refused" ? DAY : Math.min(6 * HOUR, 15 * MIN * 2 ** (d.tries - 1))));
      console.error("texting: not deleted", companyId, rec.kind, d.tries, brief(e));
      if (status === "refused") await alertOwner(env, `texting-sweep:${companyId}`, "Texting US numbers: a stopped registration is still at Twilio", `<p>Company ${escapeHtml(companyId)}, ${rec.kind.slice(4)} ${escapeHtml(rec.sid)}: ${escapeHtml(brief(e))}</p><p>A campaign costs its monthly fee until it is deleted. It is tried again every day; if that keeps failing, do it in Twilio's console.</p>`, 7 * DAY);
    }
    await env.DB.prepare(`UPDATE phone_compliance SET status = ?, detail = ?, updated_at = ? WHERE company_id = ? AND sid = ?`).bind(status, JSON.stringify(d), nowIso(now), companyId, rec.sid).run();
  }
  return !(await env.DB.prepare(`SELECT 1 AS x WHERE EXISTS (SELECT 1 FROM phone_compliance WHERE company_id = ?1 AND ${LEFT}) OR EXISTS (SELECT 1 FROM phone_texting t WHERE t.company_id = ?1 AND ${NOT_ASIDE("t")})`).bind(companyId).first());
}
