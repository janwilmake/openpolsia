// The DPA's version, its copy's address and the shapes of an acceptance
// (company-dpa.ts has the rest): apart, so the company page
// (account-pages.ts) takes only these, not the database and page code.
import dpaPageHTML from "../../public/dpa.html";

export const DPA_LABEL = "Data processing agreement";

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** "13 December 2026" -> "2026-12-13", or null */
export function isoOfDay(text: string): string | null {
  const m = text.trim().match(/^(\d{1,2}) ([A-Z][a-z]+) (\d{4})$/);
  const month = m ? MONTHS.indexOf(m[2]) : -1;
  return m && month >= 0 ? `${m[3]}-${String(month + 1).padStart(2, "0")}-${m[1].padStart(2, "0")}` : null;
}

/** The DPA's version: the date of /dpa's "Last updated" (the if:w block), as
 *  YYYY-MM-DD (null: the page has none, a check fails) */
export function dpaVersionOf(html: string): string | null {
  const m = html.match(/Last updated: <!--if:w-->([^<]+)<!--\/if:w-->/);
  return m ? isoOfDay(m[1]) : null;
}
export const DPA_VERSION: string = dpaVersionOf(dpaPageHTML) ?? "unknown";

export const dpaPath = (companyId: string) => `/dashboard/${encodeURIComponent(companyId)}/dpa`;

export interface DpaDetails {
  legalName: string;
  regNo: string;
  address: string;
  /** Privacy notices under the DPA; none: the owner's email */
  contactEmail: string | null;
}

export interface DpaAcceptance extends DpaDetails {
  version: string;
  acceptedBy: string | null;
  acceptedAt: string;
}

