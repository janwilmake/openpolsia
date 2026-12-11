// Who runs OpenPolsia and Firmkit: W until ENTITY_FROM, the BV from then
// (research/move-to-bv.md). The same minute /terms and /privacy switch to
// version 2027-02-01 (terms-versions.ts), so every page names the same
// party. A constant, not a var: the terms switch by themselves, so a
// forgotten var would make /dpa disagree with them.
export const ENTITY_FROM = "2027-02-01T00:00:00Z";

export const W = { name: "W", kvk: "64843769", vat: "NL002291615B66", address: "Groningen, the Netherlands" } as const;

/** As on its business register. vat: the btw-identificatienummer
 *  (VIES-checked 8 Dec 2026). */
export const BV = { name: "Wilmake B.V.", kvk: "42216559", vat: "NL870221140B01", address: "Herengracht 161, 1015 BJ Amsterdam, the Netherlands" } as const;

/** The BV runs the service (the pages' bv blocks, price-pages.ts) */
export const bvRunsIt = (now = Date.now()): boolean => now >= Date.parse(ENTITY_FROM);
