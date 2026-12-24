// The consent of "Agents buying in other apps" (Open Access,
// app-open-pages.ts): a company's apps top up their credit in other
// companies' apps with the owner's saved card. Shown in full next to the
// switch on the company page (account-pages.ts agentPayCard, "Money") and
// stored with it, exactly as shown, with the monthly most the owner set
// (open_autopay.consent_text, setAutoPay). A small module of its own: the
// page and the switch both read it, without the rest of Open Access.
//
// Rows from before keep the text they were given (the long one, 2026).

/** The first line, then the points; {eur} is the monthly most (the page
 *  shows its field there, the stored text the amount it held) */
export const AUTOPAY_CONSENT_HEAD = "Let this company's apps top up their credit in other apps here with my card when it runs out.";
export const AUTOPAY_CONSENT_POINTS = [
  "About €5 at a time, at most €{eur} a month",
  "The seller charges my card through its Stripe (it sees brand, last 4, expiry, name) and emails me the receipt",
  "Refunds and disputes go through the seller · Off any time"
] as const;

/** An amount in whole EUR as the field shows it ("20"), else with cents */
export const consentEur = (eur: number): string => (Number.isInteger(eur) ? String(eur) : eur.toFixed(2));

/** The text stored when the owner turns it on (or saves a new most):
 *  the first line, then one "- " line per point, the amount filled in */
export function autoPayConsent(monthMaxEur: number): string {
  return [AUTOPAY_CONSENT_HEAD, ...AUTOPAY_CONSENT_POINTS.map((p) => "- " + p.replace("{eur}", consentEur(monthMaxEur)))].join("\n");
}
