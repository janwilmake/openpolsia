// A number as people write it (/dashboard): E.164 in groups, "+31 20 123
// 4567". No metadata library: the country's calling code (the stored
// country, phone_number.country), then the national number by that
// country's usual grouping where it is simple and known (US and Canada,
// the Netherlands, the UK), else in groups from the end (… 123 4567).
// Anything that isn't E.164: as stored.

/** Calling codes of the countries numbers are usually bought in */
const CALLING: Record<string, string> = {
  US: "1", CA: "1", PR: "1", NL: "31", BE: "32", FR: "33", ES: "34", IT: "39", CH: "41", AT: "43", GB: "44", DK: "45", SE: "46", NO: "47", PL: "48", DE: "49",
  MX: "52", BR: "55", AU: "61", NZ: "64", SG: "65", JP: "81", ZA: "27", GR: "30", HU: "36", RO: "40", PT: "351", LU: "352", IE: "353", IS: "354", MT: "356",
  CY: "357", FI: "358", BG: "359", LT: "370", LV: "371", EE: "372", HR: "385", SI: "386", CZ: "420", SK: "421", HK: "852", IL: "972"
};
/** Dutch area codes of two digits (the rest have three) */
const NL_TWO = new Set(["10", "13", "15", "20", "23", "24", "26", "30", "33", "35", "36", "38", "40", "43", "45", "46", "50", "53", "55", "58", "70", "71", "72", "73", "74", "75", "76", "77", "78", "79"]);

/** Groups from the end: the last 4 digits, then 3s ("12345678" → "1 234 5678") */
function fromEnd(d: string): string {
  if (d.length <= 4) return d;
  const out = [d.slice(-4)];
  let rest = d.slice(0, -4);
  while (rest.length > 3) {
    out.unshift(rest.slice(-3));
    rest = rest.slice(0, -3);
  }
  if (rest) out.unshift(rest);
  return out.join(" ");
}
const split = (d: string, ...sizes: number[]) => {
  const out: string[] = [];
  let i = 0;
  for (const n of sizes) out.push(d.slice(i, (i += n)));
  if (i < d.length) out.push(d.slice(i));
  return out.filter(Boolean).join(" ");
};

function national(cc: string, d: string): string {
  if (cc === "1" && d.length === 10) return split(d, 3, 3, 4);
  if (cc === "31" && d.length === 9) {
    if (d[0] === "6") return `6 ${split(d.slice(1), 4, 4)}`;
    if (d.startsWith("800") || d.startsWith("900") || d.startsWith("90")) return `${d.slice(0, 3)} ${d.slice(3)}`;
    return NL_TWO.has(d.slice(0, 2)) ? `${d.slice(0, 2)} ${split(d.slice(2), 3, 4)}` : `${d.slice(0, 3)} ${split(d.slice(3), 3, 3)}`;
  }
  // London 20 xxxx xxxx; mobiles, freephone and most areas xxxx xxxxxx
  if (cc === "44" && d.length === 10) return d.startsWith("20") ? split(d, 2, 4, 4) : split(d, 4, 6);
  // Long numbers: the prefix, then two blocks of 4 (DE 151 1234 5678)
  return d.length >= 10 ? split(d, d.length - 8, 4, 4) : fromEnd(d);
}

/** "+31201234567" (country NL) → "+31 20 123 4567"; not E.164: as is. */
export function formatPhone(e164: string, country?: string | null): string {
  const n = String(e164 || "").trim();
  if (!/^\+\d{6,15}$/.test(n)) return n;
  const digits = n.slice(1);
  const known = country ? CALLING[country.toUpperCase()] : undefined;
  const cc = known && digits.startsWith(known) ? known : Object.values(CALLING).filter((c) => digits.startsWith(c)).sort((a, b) => b.length - a.length)[0];
  if (!cc) return n;
  return `+${cc} ${national(cc, digits.slice(cc.length))}`;
}
