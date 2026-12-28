# EU storage (design)

21 Dec 2026: built differently in part (the region in D1, not in the id; a router for `env.FILES`). 24 Dec 2026: the platform's D1 moved to a database in the EU jurisdiction for everyone, the old one a backup until 24 January 2027 (item 7's "one new database for everyone"). What is built: research/eu-region.md. Below is the design as of 11 Dec.

11 Dec 2026. Today nothing is pinned to the EU. From runtime r30 an app that asks for a jurisdiction is told so: `deployApp` refuses it on a D1 database or R2 bucket, and `env.X.jurisdiction("eu")` throws. Before, it was ignored.

## What Cloudflare gives

| Part | EU pin | Set when |
|---|---|---|
| Durable Objects | `ns.jurisdiction("eu")`: the object [runs and stores data](https://developers.cloudflare.com/durable-objects/reference/data-location/) only there. Its id is logged elsewhere | the object is made; the same name in the EU is another object |
| R2 | a bucket with [jurisdiction `eu`](https://developers.cloudflare.com/r2/reference/data-location/), named so in the binding | the bucket is made |
| D1 | [`--jurisdiction=eu`](https://developers.cloudflare.com/d1/configuration/data-location/) | the database is made |
| Where the Worker itself runs | [Regional Services](https://developers.cloudflare.com/data-localization/compatibility/); not for Workers AI or AI Gateway | per hostname; ask for the price |
| Facets in an EU object | **not documented** | test first |

Nothing can be moved into the EU in place. Existing data has to be copied to a new home.

## Where a company's data is

| Data | Home | EU possible |
|---|---|---|
| App objects, D1, KV, queues | `AppHost` objects, one per object (all through `hostStub`) | yes, if facets follow their object |
| App R2, files, images | one R2 bucket, `FILES` | yes, a second bucket |
| Documents, mail, newsletter subscribers, secrets, app code, logs, activity, the list of objects | the company's `CompanyDO` (reached directly in about 55 places) | yes |
| Accounts, meetings and who joined, domains, billing | the platform's D1 | only as one new database for everyone |
| Git repos | Cloudflare Artifacts | a namespace's `jurisdiction: "eu"`, since 13 Aug 2026 ("no pin found" here before was wrong): eu-region.md, "Git repos" |
| Mail, phone, frontier AI | Resend, Twilio, the model makers | no, US |

So pinning only an app's database would be a half-truth: its logs, secrets and mail stay in `CompanyDO`, its files in `FILES`.

## The design: a company is in the EU, or it isn't

1. **Chosen at `createCompany`**, never changed in place: `region: "eu"`.
2. **The region is in the company's id** (`eu-…`). Every object name starts with that id, so the region never has to be looked up, and no caller can pick the wrong home. A wrong home means data that a delete misses.
3. **One way to each home**: `companyStub(env, id)` and `filesBucket(env, id)` next to `hostStub`. A check fails the build when `COMPANY_DO.idFromName`, `APP_HOST.idFromName` or `env.FILES` is used anywhere else.
4. **A second bucket** with jurisdiction `eu`, bound as `FILES_EU`.
5. **What leaves the EU is off, or said**: frontier models and phone off; mail through Resend allowed only after the founder says yes to the US, until there is an EU sender. (Turned around on 28 Dec 2026: AI and phone work, and the owner can block them; mail is Resend for everyone. research/eu-region.md)
   The copies near visitors (`APP_NEAR`: `app-copies.ts`, `app-region.ts`) are worldwide, so `nearOn` must be false for an EU company.
6. **In an EU company** `jurisdiction("eu")` and the config key work. `us` and `fedramp` still fail.
7. **The platform's D1**: keep end users' data of EU companies out of it (meetings and who joined move to `CompanyDO`). The account and billing rows stay, and we say so.

## Existing companies

They stay where they are. Later: a move makes a new EU company and copies the apps with the `move` tool's export and import, then files, mail and documents. The old one is deleted after a check; backups clear in about 30 days.

## Steps

| # | Step | Size |
|---|---|---|
| 1 | Prove on Cloudflare that a facet, its alarms and its database stay in an EU object. Ask Cloudflare in writing | S |
| 2 | The three helpers and the check, no change in behaviour | M |
| 3 | `region: "eu"` behind a flag; create, use, export, delete, and prove nothing is left | M |
| 4 | Meeting rows out of the platform's D1 | M |
| 5 | The move | L |

Stop after step 1 if facets don't follow: apps' data couldn't be pinned then.

## What we may say

- Now: "No EU-only storage yet."
- After step 4: "Stored in the EU", with the list of what isn't. Never "EU only" while mail, phone or models go to the US.
