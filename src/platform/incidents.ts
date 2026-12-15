// The incident history on /status (status.ts). Add one entry per incident
// that customers noticed (an outage, lost or exposed data, a provider down
// for us), newest first, in the same PR as the fix or right after. Plain
// words: what broke, for whom, how long, what we changed. No customer names
// and no details that help an attacker (Firmkit company files: research/POSITIONING.md).

export interface Incident {
  /** When it started (ISO date or time, UTC) */
  start: string;
  /** When it ended; unset while it is still going on */
  end?: string;
  title: string;
  /** What people noticed, and what we did */
  summary: string;
}

export const INCIDENTS: Incident[] = [];
