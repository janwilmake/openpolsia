// Measuring the setup plan (setup-measure.ts) is described in the privacy
// page from this version on. The one place its date is set: the version
// itself (terms-versions.ts), and when measuring may start (recordPlan and
// the daily job write nothing before it).
export const SETUP_MEASURE_TERMS = { id: "2027-02-01-f", effectiveAt: "2026-12-28T00:00:00Z" };

/** Measuring may write: the privacy version that names it is in force. */
export const measuringOn = (now = Date.now()): boolean => now >= Date.parse(SETUP_MEASURE_TERMS.effectiveAt);
