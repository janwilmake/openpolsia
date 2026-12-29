// Joining a company through its Claude organisation (auto-connect,
// claude-org.ts): the terms and privacy version that say so
// (terms-versions.ts). Its date is the release day of the EU and privacy
// changes too: /dpa and /security say the same day under their title. Set it
// with `node scripts/set-legal-date.mjs <time in UTC>`, which writes the
// pages' lines as well (notices-test fails when one differs).
export const AUTO_CONNECT_TERMS = { id: "2027-02-01-j", effectiveAt: "2026-12-30T10:00:00Z" };
