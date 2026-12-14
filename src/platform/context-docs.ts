// Which of the company's documents are its context: the Business Profile
// and what else the founder wrote about the company (a plan, an About, a
// mission, research, a growth log), in any language. Read by
// companyOverview and dailyIdeas (the names) and the one-time pass
// (context-pass.ts: the text of the first few, and whether a profile exists).
//
// By the file's own name (its folder doesn't count), case and accents
// ignored, in any folder but these: an app's or repo's files, meeting
// notes and transcripts, and folders about other people (crm, leads,
// contacts, outreach). Text files only (no extension, .md, .txt, ...).
//
// Most relevant first: profile, plan, concept, context (tier 0); about,
// mission, vision, pitch, brief (1); strategy, plans, customers, pricing,
// offer, KPIs (2); research, competitors, logs, notes, brand (3). Newest
// first within a tier.

type Sql = { exec: (q: string, ...a: unknown[]) => Iterable<Record<string, unknown>> };

/** Top folders whose files are never the company's context */
const SKIP_TOP = new Set(["apps", "repos", "meetings", "crm", "leads", "contacts", "outreach"]);
const SKIP_ANY = new Set(["node_modules", "dist", "build", ".git"]);
const TEXT_EXT = /^(md|markdown|mdx|txt|text|html?|json|ya?ml|csv)$/;

/** The file's own name: no folder, no extension, lower case, no accents,
 *  only letters and digits between single spaces */
export function docName(title: string): string | null {
  const parts = title.split("/").filter(Boolean);
  if (!parts.length) return null;
  if (parts.length > 1 && SKIP_TOP.has(parts[0].toLowerCase())) return null;
  if (parts.slice(0, -1).some((p) => SKIP_ANY.has(p.toLowerCase()))) return null;
  let base = parts[parts.length - 1];
  const ext = /\.([a-z0-9]{1,8})$/i.exec(base);
  if (ext) {
    if (!TEXT_EXT.test(ext[1].toLowerCase())) return null;
    base = base.slice(0, -ext[0].length);
  }
  const n = base
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  return n || null;
}

/** A business profile by name (also the pass's own "Business Profile") */
const PROFILE = /\b(business profile|company profile|bedrijfsprofiel|firmenprofil|unternehmensprofil|perfil (da |de la |de )?empresa|profil (de l )?entreprise)\b/;
/** Tier 0: profile, business plan, concept, context. These block the pass's profile */
const TIER0 = new RegExp(
  "\\b(" +
    [
      "(?<!(customer|client|klant|cliente|user|buyer|linkedin|social) )(profile|profiel|perfil|profil)",
      "business ?plan|ondernemingsplan|bedrijfsplan|plano de negocios?|plano negocios?|plan de negocios?|plan de empresa|plan d affaires|geschaftsplan|geschaeftsplan|businessplan",
      "(business|company|startup|product|idea|bedrijfs) ?concept|businessconcept|bedrijfsconcept|concept d entreprise|conceito( de negocio| do negocio)?|concepto( de negocio)?|geschaftskonzept",
      "(company |business )?(context|contexto|contexte|kontext)",
      "(company|business) overview"
    ].join("|") +
    ")\\b"
);
/** A name that is only "concept": the company's concept (in Dutch, "concept x" is a draft of x) */
const CONCEPT_ALONE = /^(\d+ )?(concept|konzept)$/;
/** Tier 1: about, mission, vision (these block too), pitch, brief */
const ABOUT = /^(\d+ )?(about|over ons|overons|over het bedrijf|wie (zijn )?wij|wie we zijn|who we are|a propos|qui sommes nous|sobre|quem somos|quienes somos|uber uns|ueber uns)\b/;
const MISSION = /\b(mission|missie|missao|mision|vision|visie|visao|purpose)\b/;
const PITCH = /\b(pitch|pitch deck|elevator pitch|(project|company|business|creative|founder|design|marketing) brief|briefing|one ?pager)\b|^(\d+ )?brief$/;
/** Tier 2: strategy and plans, customers, pricing and offer, numbers */
const TIER2 = new RegExp(
  "\\b(" +
    [
      "strategy|strategie|estrategia",
      "positioning|positionering|posicionamento|posicionamiento|go to market|gtm",
      "plan|plans|plano|planos|planning|roadmap",
      "business model|verdienmodel|modelo de negocios?|lean canvas|value proposition|waardepropositie|proposta de valor|propuesta de valor",
      "customers?|klanten|clientes|clients|icp|ideal customer|personas?|audience|doelgroep|target group|publico alvo|cible",
      "pricing|prices|prijzen|prijs|precos|precios|tarifs|offer|offering|aanbod|oferta|offre|services|diensten",
      "goals|doelen|objetivos|okrs?|kpis?|milestones?|channels?|stage"
    ].join("|") +
    ")\\b"
);
/** Tier 3: research, competitors, logs, notes about the company, brand */
const TIER3 = new RegExp(
  "\\b(" +
    [
      "research|onderzoek|marktonderzoek|pesquisa|investigacion|etude de marche|findings|insights|learnings",
      "market analysis|marktanalyse|analise de mercado|analisis de mercado|swot",
      "competitors?|competition|concurrenten|concurrentie|concorrentes?|concorrencia|competencia|concurrence",
      "(growth|marketing|decision|founder|company|business|sales) log|logboek",
      "customer interviews?|interviews|experiments?",
      "(company|business|founder|bedrijfs) ?notes|notities|aantekeningen",
      "brand guide|brand book|brandbook|brand voice|tone of voice|huisstijl|brand identity"
    ].join("|") +
    ")\\b"
);

/** How relevant a document is as the company's context: 0 most, 3 least,
 *  null when it isn't */
export function contextTier(title: string): 0 | 1 | 2 | 3 | null {
  const n = docName(title);
  if (!n) return null;
  if (PROFILE.test(n) || TIER0.test(n) || CONCEPT_ALONE.test(n)) return 0;
  if (ABOUT.test(n) || MISSION.test(n) || PITCH.test(n)) return 1;
  if (TIER2.test(n)) return 2;
  if (TIER3.test(n)) return 3;
  return null;
}

/** A document that is the company's profile under another name (a plan,
 *  concept, context, About, mission or vision): the pass writes no
 *  Business Profile next to it. Research, logs, strategy or a pitch don't count. */
export function blocksProfile(title: string): boolean {
  const n = docName(title);
  if (!n) return false;
  return contextTier(title) === 0 || ABOUT.test(n) || MISSION.test(n);
}

/** Named like a business profile itself */
export function isBusinessProfile(title: string): boolean {
  const n = docName(title);
  return !!n && PROFILE.test(n);
}

/** The company's context documents, most relevant first (tier, then
 *  newest), at most max. Reads only: an error or no table gives []. */
export function contextDocs(sql: Sql, max = 10): string[] {
  return rankedContextDocs(sql).slice(0, max).map((d) => d.title);
}

/** The documents in their order, with tier and when made */
export function rankedContextDocs(sql: Sql): { title: string; tier: number; at: string }[] {
  let found: Record<string, unknown>[] = [];
  try {
    found = [
      ...sql.exec(
        `SELECT title, created_at FROM document
          WHERE title NOT LIKE 'apps/%' AND title NOT LIKE 'repos/%' AND title NOT LIKE 'meetings/%'
          ORDER BY created_at DESC LIMIT 5000`
      )
    ] as Record<string, unknown>[];
  } catch {
    return [];
  }
  const seen = new Set<string>();
  const out: { title: string; tier: number; at: string }[] = [];
  for (const r of found) {
    const title = String(r.title);
    if (seen.has(title)) continue;
    seen.add(title);
    const tier = contextTier(title);
    if (tier !== null) out.push({ title, tier, at: String(r.created_at ?? "") });
  }
  // Stable: newest first stays within a tier
  return out.sort((a, b) => a.tier - b.tier);
}
