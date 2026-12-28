// AI on the phone for every company, turned on by its owner (phone-ai-optin.ts):
// the terms and privacy version that say so (terms-versions.ts), and the day
// /security and the DPA's Annex 3 list OpenAI for it (subprocessor-list.ts).
// The one place its date is set. Set it to the start of the release, also in
// the two files' "in force from" line (notices-test fails when they differ;
// the steps: research/notice-mailer.md). Nobody can turn it on before that
// version is in force and published (phoneAiOffered).
export const PHONE_AI_TERMS = { id: "2027-02-01-i", effectiveAt: "2026-12-28T23:00:00Z" };
