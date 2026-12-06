-- Two brands, one product (src/brand.ts): OpenPolsia (openpolsia.com, apps on
-- openpolsia.app) and Firmkit (firmkit.cc, apps on firmkit.cloud).
-- user.brand: the host the founder signed up on (auth.ts, after Better Auth
-- made the user). company.brand: copied from its founder when the company is
-- made (companies.ts); its tool results, cards and emails name that brand's
-- addresses (every app answers on both apps domains). NULL is OpenPolsia, so
-- everyone from before this stays OpenPolsia.
ALTER TABLE "user" ADD COLUMN brand TEXT;
ALTER TABLE "company" ADD COLUMN brand TEXT;
