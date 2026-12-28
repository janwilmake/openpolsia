// The texts for the carriers when an answer they are made from changes
// (texting-page.ts). A text that the founder or their AI wrote is never
// replaced by itself: it stays, the page says which answers changed, and
// offers ours. Only a text that still is ours is made anew.
//
// The page carries what this needs as hidden fields, also while an answer is
// missing and no texts are shown: `had` (the answers it was made with), `made`
// (our own texts from those), `stale` (what was said before and still stands).
// They only decide what is shown: the yes has its own check (`made` and `seen`
// of the answers sent with it, and nothing left to take over).
import { sha256Hex } from "../../platform/encode";
import { readTexts, type Facts, type Texts } from "./texting";

export type Part = keyof Texts;
/** Texts kept although answers changed: which text (its hash), and which answers */
export type Stale = Partial<Record<Part, { of: string; why: string[] }>>;

const NAMES = ["legalName", "tradeName"];
/** The answers each of our texts is made from (draftTexts) */
const MADE_FROM: Record<Part, readonly string[]> = {
  description: [...NAMES, "website", "uses", "about"],
  flow: [...NAMES, "uses", "optIn", "optInUrl", "consent", "privacyUrl", "termsUrl"],
  samples: [...NAMES, "uses"],
  confirm: NAMES
};
const PARTS = Object.keys(MADE_FROM) as Part[];
const SAID: Record<string, string> = {
  legalName: "the legal name", tradeName: "the trade name", website: "the website", uses: "what you text", about: "whom you text", optIn: "how people agree",
  optInUrl: "where people agree", consent: "the words people agree to", privacyUrl: "the privacy page", termsUrl: "the terms page"
};
/** Changed on a page from before this file: not known which */
const SOME = "an answer";
export const sayAnswer = (k: string): string => SAID[k] ?? SOME;

const hash = async (v: unknown) => (await sha256Hex(JSON.stringify(v))).slice(0, 16);
/** As a text comes back from the page */
export const cleaned = (t: Texts): Texts => readTexts((k) => String(t[k as Part] ?? ""), () => t.samples).texts;
export const madeOf = async (ours: Texts): Promise<string> => (await Promise.all(PARTS.map((p) => hash(ours[p])))).join(".");

const answer = (f: Partial<Facts>, k: string) => (f as Record<string, unknown>)[k] ?? "";
/** The answers there are, as hashes; one still missing isn't there, so filling it in is no change */
export const hadOf = async (f: Partial<Facts>, errors: Record<string, string>): Promise<string> =>
  (await Promise.all(Object.keys(SAID).filter((k) => !errors[k]).map(async (k) => `${k}:${await hash(answer(f, k))}`))).join(" ");
export async function changedSince(had: string, now: Facts): Promise<string[]> {
  const was = had.split(" ").map((x) => x.split(":")).filter(([k]) => Object.hasOwn(SAID, k));
  return (await Promise.all(was.map(async ([k, h]) => ((await hash(answer(now, k))) === h ? "" : k)))).filter(Boolean);
}

export const readStale = (v: string): Stale => {
  try {
    const x = JSON.parse(v || "{}");
    return Object.fromEntries(PARTS.flatMap((p) => (typeof x?.[p]?.of === "string" && Array.isArray(x[p].why) ? [[p, { of: x[p].of, why: x[p].why.filter((k: unknown) => k === SOME || (typeof k === "string" && Object.hasOwn(SAID, k))) }]] : [])));
  } catch {
    return {};
  }
};

/** was: the texts as they were given, our own of that moment (madeOf), the
 *  answers that changed since; ours: from the answers now; take: the parts
 *  where the founder picked ours */
export async function keepTexts(was: { texts: Texts; made: string; changed: string[]; stale: Stale }, ours: Texts, take: string[]): Promise<{ texts: Texts; stale: Stale }> {
  const made = was.made.split(".");
  const texts: Texts = { ...ours };
  const stale: Stale = {};
  for (const [i, p] of PARTS.entries()) {
    const of = await hash(was.texts[p]);
    if (take.includes(p) || of === made[i]) continue;
    (texts as unknown as Record<Part, unknown>)[p] = was.texts[p];
    const why = [...new Set([...(was.stale[p]?.of === of ? was.stale[p]!.why : []), ...was.changed.filter((k) => k === SOME || MADE_FROM[p].includes(k))])];
    if (why.length && of !== (await hash(ours[p]))) stale[p] = { of, why };
  }
  return { texts, stale };
}
/** What a page from before this file sends says nothing about which answer changed */
export const UNKNOWN = [SOME];
