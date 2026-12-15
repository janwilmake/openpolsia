// Which of the company's documents are its context: FIRM.md (firm-md.ts)
// and what else the founder wrote about the company (a plan, an About, a
// mission, research, a growth log), in any language. Read by
// companyOverview and dailyIdeas (the names) and the one-time pass
// (context-pass.ts: the text of the first few, and whether a profile exists).
//
// By the file's own name, case and accents ignored, in any folder but
// these, at any level: an app's or repo's files, meetings and
// transcripts, and folders about other people (crm, leads, contacts,
// outreach, customers). Never a transcript, an interview, a contract or
// an invoice. Listed and read: text files only (no extension, .md, .txt,
// .html). Whether a profile exists also counts .pdf, .docx and the like.
//
// Most relevant first: profile, plan, concept, context (tier 0); about,
// mission, vision, pitch, brief (1); strategy, plans, ideal customer,
// pricing, KPIs (2); research, competitors, logs, notes, brand (3).
// Newest first within a tier.

type Sql = { exec: (q: string, ...a: unknown[]) => Iterable<Record<string, unknown>> };

/** Folders whose files are never the company's context, at any level */
const SKIP_FOLDERS = [
  "apps",
  "repos",
  "meetings",
  "transcripts",
  "recordings",
  "crm",
  "leads",
  "contacts",
  "outreach",
  "customers",
  "clients",
  "klanten",
  "node_modules",
  "dist",
  "build",
  ".git"
];
const SKIP = new Set(SKIP_FOLDERS);
/** Listed and read */
const TEXT_EXT = /^(md|markdown|mdx|txt|html?)$/;
/** Count only for whether a profile exists */
const DOC_EXT = /^(md|markdown|mdx|txt|html?|pdf|docx?|odt|rtf|pages|pptx?|key|odp)$/;
/** Names that are about people or one deal, never the company's context */
const NEVER = /\b(transcripts?|interviews?|recordings?|opname|offer letter|contract|contracts|invoice|factuur|nda)\b/;

/** The file's own name: no folder, no extension, lower case, no accents,
 *  only letters and digits between single spaces. null: not a candidate
 *  (a skipped folder, another kind of file, a transcript, ...) */
function nameOf(title: string, ext: RegExp): string | null {
  const parts = title.split("/").filter(Boolean);
  if (!parts.length) return null;
  if (parts.slice(0, -1).some((p) => SKIP.has(p.toLowerCase()))) return null;
  let base = parts[parts.length - 1];
  // An extension starts with a letter: "Company Profile v2.1" has none
  const m = /\.([a-z][a-z0-9]{0,7})$/i.exec(base);
  if (m) {
    if (!ext.test(m[1].toLowerCase())) return null;
    base = base.slice(0, -m[0].length);
  }
  const n = base
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  return n && !NEVER.test(n) ? n : null;
}
/** The name as listed and read (text files) */
export const docName = (title: string) => nameOf(title, TEXT_EXT);

/** A business profile by name: FIRM.md (the pass's own, "Business Profile"
 *  before), or one named so; a Google Business Profile is a listing, not this */
const PROFILE = /(?<!google )\b(business profile|company profile|bedrijfsprofiel|firmenprofil|unternehmensprofil|perfil (da |de la |de )?empresa|profil (de l )?entreprise)\b|^firm$/;
/** A name that is only "Profile": a person's or a network's isn't (Founder profile, Profile - Sarah) */
const PROFILE_ALONE = /^(\d+ )?((our|the|onze|nosso|nuestro|notre) )?(profile|profiel|perfil|profil)( v ?\d+( \d+)*)?$/;
/** Tier 0 besides a profile: business plan, concept, context, overview */
const TIER0 = new RegExp(
  "\\b(" +
    [
      "business ?plan|ondernemingsplan|bedrijfsplan|plano de negocios?|plano negocios?|plan de negocios?|plan de empresa|plan d affaires|geschaftsplan|geschaeftsplan|businessplan",
      "(business|company|startup|product|idea|bedrijfs) ?concept|businessconcept|bedrijfsconcept|concept d entreprise|conceito( de negocio| do negocio)?|concepto( de negocio)?|geschaftskonzept",
      "(company |business )?(context|contexto|contexte|kontext)",
      "(company|business) overview"
    ].join("|") +
    ")\\b"
);
/** A name that is only "concept": the company's concept (in Dutch, "concept x" is a draft of x) */
const CONCEPT_ALONE = /^(\d+ )?(concept|konzept)$/;
/** Tier 1, whole names: About (and one word, "About Firmkit"), mission, vision */
const ABOUT = /^(\d+ )?(about|about us|about the company|over ons|overons|over het bedrijf|wie (zijn )?wij|wie we zijn|who we are|a propos|a propos de nous|qui sommes nous|sobre|sobre nos|sobre nosotros|sobre a empresa|sobre la empresa|quem somos|quienes somos|uber uns|ueber uns)( [a-z0-9]+)?$/;
const MV = "(mission|missie|missao|mision|vision|visie|visao|purpose|values|waarden|valores|valeurs)";
const MISSION = new RegExp(`^(\\d+ )?((our|the|company|onze|nossa|nuestra|notre) )?(mission|missie|missao|mision|vision|visie|visao|purpose)( statement)?((( and| en| e| y| et)? ${MV})+( statement)?)?$`);
const PITCH = /\b(pitch|pitch deck|elevator pitch|(project|company|business|creative|founder|design|marketing) brief|briefing|one ?pager)\b|^(\d+ )?brief$/;
/** Tier 2: strategy and plans, ideal customer, pricing and offering, numbers */
const TIER2 = new RegExp(
  "\\b(" +
    [
      "strategy|strategie|estrategia",
      "positioning|positionering|posicionamento|posicionamiento|go to market|gtm",
      "(marketing|growth|groei|content|launch|lancering|sales|action|social media|seo|ads?|product|financial|financieel|strategic|\\d+ day|\\d+ dagen) ?plan(s|nen)?|plano de marketing|plan de marketing|roadmap",
      "business model|verdienmodel|modelo de negocios?|lean canvas|value proposition|waardepropositie|proposta de valor|propuesta de valor",
      "ideal customers?( profile)?|icp|target (group|audience|market|customers?)|doelgroep(en)?|publico alvo|cible|(buyer|customer) personas?|customer segments?",
      "pricing|prices|price list|prijzen|prijslijst|precos|precios|tarifs|offering|aanbod|oferta|offre|our services|diensten",
      "goals|doelen|objetivos|okrs?|kpis?|milestones?|channels?|stage"
    ].join("|") +
    ")\\b|^(\\d+ )?(plan|plans|plano)( v ?\\d+( \\d+)*)?$"
);
/** Tier 3: research, competitors, logs, notes about the company, brand */
const TIER3 = new RegExp(
  "\\b(" +
    [
      "research|onderzoek|marktonderzoek|pesquisa|investigacion|etude de marche|findings|insights|learnings",
      "market analysis|marktanalyse|analise de mercado|analisis de mercado|swot",
      "competitors?|competition|concurrenten|concurrentie|concorrentes?|concorrencia|competencia|concurrence",
      "(growth|marketing|decision|founder|company|business|sales) log|logboek|growth experiments?",
      "(company|business|founder|bedrijfs) ?notes|notities|aantekeningen",
      "brand guide|brand book|brandbook|brand voice|tone of voice|huisstijl|brand identity"
    ].join("|") +
    ")\\b"
);

function tierOf(n: string): 0 | 1 | 2 | 3 | null {
  if (PROFILE.test(n) || PROFILE_ALONE.test(n) || TIER0.test(n) || CONCEPT_ALONE.test(n)) return 0;
  if (ABOUT.test(n) || MISSION.test(n) || PITCH.test(n)) return 1;
  if (TIER2.test(n)) return 2;
  if (TIER3.test(n)) return 3;
  return null;
}

/** How relevant a document is as the company's context: 0 most, 3 least,
 *  null when it isn't (or isn't a text file) */
export function contextTier(title: string): 0 | 1 | 2 | 3 | null {
  const n = docName(title);
  return n ? tierOf(n) : null;
}

/** A document that is the company's profile, also under another name (a
 *  plan, concept, context, About, mission or vision) or as a .pdf or
 *  .docx: the pass writes no FIRM.md next to it. Research, logs,
 *  strategy or a pitch don't count. */
export function blocksProfile(title: string): boolean {
  const n = nameOf(title, DOC_EXT);
  return !!n && (tierOf(n) === 0 || ABOUT.test(n) || MISSION.test(n));
}

/** Named like a business profile itself (any document file) */
export function isBusinessProfile(title: string): boolean {
  const n = nameOf(title, DOC_EXT);
  return !!n && PROFILE.test(n);
}

/** Tier of a blocking document, for which one the pass names */
export function profileTier(title: string): number {
  const n = nameOf(title, DOC_EXT);
  return !n ? 9 : PROFILE.test(n) ? -1 : (tierOf(n) ?? 9);
}

/** The newest titles outside the skipped folders, each once. Titles only
 *  (by rowid: no read through large contents). An error or no table gives []. */
export function candidateTitles(sql: Sql, limit = 5000): string[] {
  const skip = SKIP_FOLDERS.map((f) => `title NOT LIKE '${f}/%' AND title NOT LIKE '%/${f}/%'`).join(" AND ");
  try {
    const seen = new Set<string>();
    for (const r of sql.exec(`SELECT title FROM document WHERE ${skip} ORDER BY rowid DESC LIMIT ?`, limit)) seen.add(String(r.title));
    return [...seen];
  } catch {
    return [];
  }
}

/** The company's context documents, most relevant first (tier, then
 *  newest), at most max */
export function contextDocs(sql: Sql, max = 10): string[] {
  return candidateTitles(sql)
    .map((title) => ({ title, tier: contextTier(title) }))
    .filter((d) => d.tier !== null)
    .sort((a, b) => a.tier! - b.tier!) // stable: newest first within a tier
    .slice(0, max)
    .map((d) => d.title);
}
