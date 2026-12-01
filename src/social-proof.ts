// A cheap check for made-up social proof on pages the AI deploys: customer
// reviews and quotes, star ratings, customer counts, growth percentages and
// press mentions ("as seen on"). The AI tends to fill a new business's page
// with them, and invented reviews and claims mislead the founder's customers
// (fake reviews are illegal in the EU, the UK, the US and Australia).
// deployApp and testApp add the warning to their result: a nudge to confirm
// with the founder or remove them, never a block. Patterns are kept narrow
// (false positives cost a needless question); text near a clearly marked
// placeholder ("[Add a real review]", "coming soon") doesn't count.
//
// No imports, so the checks run it in Node.

/** The page's visible text: no scripts, styles or comments, tags as spaces,
 *  common entities decoded, whitespace collapsed. */
export function visibleText(html: string): string {
  const named: Record<string, string> = {
    amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "—", ndash: "–",
    ldquo: "“", rdquo: "”", lsquo: "‘", rsquo: "’", laquo: "«", raquo: "»", bdquo: "„",
    star: "☆", starf: "★", hellip: "…"
  };
  return html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&#x([0-9a-f]{1,6});/gi, (_, h) => safeChar(parseInt(h, 16)))
    .replace(/&#(\d{1,7});/g, (_, d) => safeChar(parseInt(d, 10)))
    .replace(/&([a-z]+);/gi, (m, n) => named[n.toLowerCase()] ?? m)
    .replace(/\s+/g, " ")
    .trim();
}

function safeChar(code: number): string {
  try {
    return String.fromCodePoint(code);
  } catch {
    return " ";
  }
}

const NOUNS =
  "customers|clients|users|members|subscribers|creators|makers|businesses|companies|brands|teams|families|shoppers|buyers|owners|founders|patients|guests|riders|parents|readers|fans|developers|designers|freelancers|professionals|artists|merchants|sellers|stores|shops|restaurants|agencies|startups";

/** What is checked, each with a short label for the warning. */
const PATTERNS: { label: string; re: RegExp }[] = [
  { label: "a quoted review with a name", re: /[“"„«]([^“”"«»]{25,400})[”"»]\s*[—–-]{1,2}\s*\p{Lu}[\p{L}'’.-]+/gu },
  { label: "a testimonials or reviews section", re: /\btestimonials?\b|\bwhat (?:our |my )?(?:customers|clients|users|members|guests|parents|patients|readers|students|riders|people) (?:are )?say(?:ing)?\b|\bhear from our (?:customers|clients)\b|\bcustomer reviews\b|\b(?:loved|trusted) by (?:thousands|hundreds|millions)\b/giu },
  { label: "a star rating", re: /(?:[★⭐]️?){3,}|\b[3-5][.,]\d\s?(?:\/|out of)\s?5\b|\b[3-5](?:[.,]\d)?\s?(?:\/|out of)\s?5\s?stars?\b|\b(?:[3-5]|four|five)[- ]star (?:reviews?|ratings?|rated)\b|\brated [3-5][.,]\d\b/giu },
  {
    label: "a customer count",
    re: new RegExp(
      String.raw`\b(?:thousands|hundreds|millions) of (?:happy |satisfied |loyal )?(?:${NOUNS})\b|(?:\b\d{1,3}(?:[,.]\d{3})+|\b\d+(?:[.,]\d+)?\s?[kKmM]\b|\b\d{3,}|\b\d+\+)\+?\s+(?:happy |satisfied |active |loyal |paying |trusted )?(?:${NOUNS})\b|\b(?:join|joined by|used by|trusted by) (?:over |more than )?\d[\d,.]*\s?[kKmM]?\+?`,
      "giu"
    )
  },
  { label: "a growth or results figure", re: /\b(?:up|increased?|increases|grew|grown|growth|boosts?|boosted|rose|jumped)\s+(?:of\s+|by\s+)?\d+(?:[.,]\d+)?\s?%|\b\d+(?:[.,]\d+)?\s?%\s+(?:increase|growth|uplift|boost|higher|more (?:sales|revenue|customers|bookings|leads|traffic|conversions|sign-?ups)|(?:customer )?satisfaction|of (?:our )?(?:customers|clients|users) (?:recommend|love|say|would))/giu },
  { label: "a press mention", re: /\bas seen (?:on|in)\b|\bas featured (?:on|in)\b/giu },
  { label: "an award or guarantee claim", re: /\baward[- ]winning\b|\blowest prices? guaranteed\b|\bguaranteed lowest prices?\b|\bprice match guarantee\b|#\s?1 (?:rated|choice)\b/giu }
];

/** Placeholder markers: what the rule asks for instead of made-up proof. */
const PLACEHOLDER = /placeholder|coming soon|\[[^\]]{0,80}\]|\{\{|to be added|add (?:a |your )?real|your (?:first )?(?:customer|review)s? (?:here|will)|example (?:review|quote)|lorem ipsum/i;

/** A number limit, not a claim: "up to 1,000 subscribers", "per 100 users". */
const LIMIT_BEFORE = /(?:up to|max(?:imum)?|limit(?:ed)? (?:to|of)|per|for|under|below|at most)\s*$/i;

export interface SocialProofFinding {
  label: string;
  /** The matched text, cut short */
  match: string;
}

/** What looks like social proof in a page (HTML or plain text): at most one
 *  finding per kind, empty when nothing is found. */
export function findSocialProof(html: string): SocialProofFinding[] {
  const text = visibleText(String(html || "").slice(0, 400_000));
  const out: SocialProofFinding[] = [];
  for (const { label, re } of PATTERNS) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      const at = m.index ?? 0;
      const around = text.slice(Math.max(0, at - 150), at + m[0].length + 150);
      if (PLACEHOLDER.test(around)) continue;
      if (label === "a customer count" && /^\s*\d/.test(m[0]) && LIMIT_BEFORE.test(text.slice(Math.max(0, at - 20), at))) continue;
      out.push({ label, match: m[0].length > 80 ? m[0].slice(0, 77) + "..." : m[0] });
      break;
    }
  }
  return out;
}

/** The warning for a deploy or test result, or undefined when the pages
 *  look clean. `pages`: [path, html] pairs (only .html/.htm paths, or a
 *  response body, are given). */
export function socialProofWarning(pages: [string, string][]): string | undefined {
  const parts: string[] = [];
  for (const [path, html] of pages) {
    const found = findSocialProof(html);
    if (found.length) parts.push(`${path}: ${found.map((f) => `${f.label} (${JSON.stringify(f.match)})`).join(", ")}`);
    if (parts.length >= 5) break;
  }
  if (!parts.length) return undefined;
  return (
    `This looks like social proof: ${parts.join("; ")}. ` +
    "Keep it only if the founder gave it to you (real reviews from real customers, real numbers, real press). " +
    "Otherwise remove it, or replace it with a clearly marked placeholder (e.g. \"[Add a real customer review]\"), deploy again, and ask the founder for the real thing. " +
    "Made-up reviews, ratings, customer counts, results or press mislead customers and are illegal in many countries. If it is real or not a claim, ignore this."
  );
}
