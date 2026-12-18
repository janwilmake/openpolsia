// Who an account's contract and data are with: W or the BV
// (Firmkit company files: research/move-to-bv.md). Two dates:
// - BV_FROM (wrangler.json, ISO time UTC; empty: W runs everything): accounts
//   made from then on are with the BV. Set it once the sale is signed, to the
//   first midnight UTC after the deploy: it must not have passed yet, or the
//   accounts made in between accepted W's text.
// - BV_ALL_FROM: every older account moves. The notice of 16 December 2026
//   (move-subprocessors-2027-01) said 16 January 2027; Jan moved it forward
//   on 18 December. What that notice promised stays: who doesn't want the
//   move closes their account before LEAVE_BEFORE and gets the unused paid
//   credit back. Another date: here, in the notice and in the pages of
//   2027-02-01.
// The pages (price-pages.ts, the bv and w blocks) name both dates in one
// text, so they read the same for both groups and don't change on BV_ALL_FROM.
import type { Env } from "./types";

export const BV_ALL_FROM = "2026-12-21T00:00:00Z";
/** Closing the account because of the move, with a refund: before this day */
export const LEAVE_BEFORE = "2027-01-16T00:00:00Z";

export const W = { name: "W", kvk: "64843769", vat: "NL002291615B66", address: "Groningen, the Netherlands" } as const;

/** As on its business register. vat: the btw-identificatienummer
 *  (VIES-checked 8 Dec 2026). */
export const BV = { name: "Wilmake B.V.", kvk: "42216559", vat: "NL870221140B01", address: "Herengracht 161, 1015 BJ Amsterdam, the Netherlands" } as const;

/** When new accounts started to be the BV's (ms), or null: not set (or not a time). */
export function bvFrom(env: Pick<Env, "BV_FROM">): number | null {
  const t = Date.parse(env.BV_FROM || "");
  return Number.isFinite(t) ? t : null;
}

/** New accounts are the BV's: the pages' bv text. */
export const bvSignsUp = (env: Pick<Env, "BV_FROM">, now = Date.now()): boolean => now >= (bvFrom(env) ?? Infinity);

/** An account made before BV_FROM: W's until BV_ALL_FROM. */
export const madeUnderW = (env: Pick<Env, "BV_FROM">, createdAt: string): boolean => !(Date.parse(createdAt) >= (bvFrom(env) ?? Infinity));

/** Whose account it is at `now`. Without BV_FROM: W (nothing was sold). */
export const partyOf = (env: Pick<Env, "BV_FROM">, createdAt: string, now = Date.now()): typeof W | typeof BV =>
  bvSignsUp(env, now) && (!madeUnderW(env, createdAt) || now >= Date.parse(BV_ALL_FROM)) ? BV : W;

/** "16 December 2026" (UTC) */
export const day = (ms: number): string => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

/** The pages' dates (markers in the bv blocks) */
export const entityTexts = (env: Pick<Env, "BV_FROM">): Record<string, string> => ({
  "{{BV_FROM}}": day(bvFrom(env) ?? Date.parse(BV_ALL_FROM)),
  "{{BV_ALL_FROM}}": day(Date.parse(BV_ALL_FROM)),
  "{{LEAVE_BEFORE}}": day(Date.parse(LEAVE_BEFORE)),
  "{{W_UNTIL}}": day(Date.parse(BV_ALL_FROM) - 86400_000)
});
