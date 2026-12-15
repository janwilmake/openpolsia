# Public Suffix List: openpolsia.app, firmkit.cloud, firmkit.dev

Prepared 6 Dec 2026, **not opened**: Jan files it. This follows the PSL guidelines (https://github.com/publicsuffix/list/wiki/Guidelines, read 6 Dec 2026). The first draft was in #139.

## Why

Each `<label>.openpolsia.app`, `<label>.firmkit.cloud` and `<label>.firmkit.dev` is controlled by a different company, which deploys code an AI wrote. Today, browsers and blocklists treat all of them as one site: `openpolsia.app`.

- **Cookies.** An app's own JavaScript can set `document.cookie` with `Domain=openpolsia.app`, and that cookie reaches every other company's site. On the server side we already drop `Domain=` cookies (`adjustHeaders`, `app-serve.ts`). Only the PSL closes the browser side.
- **Same-site.** Two companies' sites count as same-site, so `SameSite=Lax` cookies flow between them.
- **Reputation.** Safe Browsing and other blocklists scope verdicts by registrable domain. One phishing page could get every founder's site flagged. This matters most for `firmkit.dev`: unclaimed agent trials are served there and nowhere else (Firmkit company files: research/agent-first-trial.md).

## Before filing (Jan)

1. **Registration term: at least 2 years left on each domain** (a PSL rule), with auto-renew on. `firmkit.dev` was just bought, so it probably has 1 year: extend all three to 2 years or more first. The PR must say so.
2. **A contact address of the company.** It must be an address we control, kept working while the request is open: `support@firmkit.cc` once Fastmail accepts it (TODO: retest 7 Dec), or `jan@wilmake.com`. It is public in the PSL file.
3. **Expect questions on scale.** The guidelines say projects "serving fewer than thousands of users are quite likely to be declined". Answer with what we have when filing (companies and apps hosted, published under the domains). Don't overstate it.

## The PR

**Title:** `Add openpolsia.app, firmkit.cloud and firmkit.dev (Firmkit)`

**Body** (the repo's template asks for these points; check its current checkboxes when filing):

> **Organization:** Firmkit (also OpenPolsia, the same product under its first name) is an open-source platform (AGPL-3.0, https://github.com/janwilmake/openpolsia) where founders start and run small companies with their own AI assistant. Each company gets websites and apps that its AI builds and deploys.
>
> **Why the PSL:** every name under these domains belongs to a different company, which deploys its own code:
> - `acme.openpolsia.app` and `acme.firmkit.cloud`: the website of the company "acme" (two brands of the same platform);
> - `shop--acme.openpolsia.app`: another app of the same company;
> - `site--preview-<token>--co-1a2b3c4d.firmkit.dev`: a preview of a trial company that an AI agent started and nobody has claimed yet (firmkit.dev hosts only those).
>
> Browsers must treat each name as its own site, so that one company's code can't set or read cookies for another company or for the whole domain, and so that a verdict on one company's page doesn't reach the others. We already strip `Domain=` cookies on the server; the PSL closes the client-side gap (`document.cookie`) and scopes reputation per company, as for github.io, pages.dev or vercel.app.
>
> **Number of entries:** 3, no wildcards and no exceptions. Each name directly under a listed domain is a separate site; deeper names aren't used.
>
> **Use:** general hosting for third parties (each founder's company), not internal use. Not requested to get around rate limits: certificates come from Cloudflare.
>
> **Examples:** with this entry, the registrable domain of `shop--acme.openpolsia.app` is `shop--acme.openpolsia.app` (eTLD `openpolsia.app`); of `acme.firmkit.cloud`, `acme.firmkit.cloud`; of `x.firmkit.dev`, `x.firmkit.dev`. The apexes `openpolsia.app` and `firmkit.cloud` only redirect to our site (`firmkit.dev` answers 404) and set no cookies.
>
> **Registration:** each domain has more than 2 years left on its registration, and we will keep each one with more than a year remaining while it is on the list.
>
> **DNS verification:** `_psl` TXT records in each zone point to this PR (below).
>
> **Contact:** see the "Submitted by" line; we will answer questions on this PR until it is closed.

**The entry**, in the PRIVATE section (between `===BEGIN PRIVATE DOMAINS===` and `===END PRIVATE DOMAINS===`):
- It goes at its place by company name ("Firmkit", among the F entries), not at the end of the file.
- Inside the block, entries are sorted by TLD, then by labels right to left: `.app`, `.cloud`, `.dev`.

```
// Firmkit : https://firmkit.cc/
// Submitted by Jan Wilmake <support@firmkit.cc>
openpolsia.app
firmkit.cloud
firmkit.dev
```

Run the repo's own checks (its `make` or test target) on the branch before opening.

## DNS records (after the PR is open, with its number)

The PSL checks a TXT record `_psl` in each zone whose value is the PR's URL. **Keep them after the merge:** the PSL uses missing records to flag entries for removal.

| Zone | Type | Name | Value |
|---|---|---|---|
| openpolsia.app | TXT | `_psl` | `https://github.com/publicsuffix/list/pull/<n>` |
| firmkit.cloud | TXT | `_psl` | `https://github.com/publicsuffix/list/pull/<n>` |
| firmkit.dev | TXT | `_psl` | `https://github.com/publicsuffix/list/pull/<n>` |

With the `cf` CLI on Jan's account (replace `<n>`; the zones by name, or `firmkit.dev` by its id `8365b1364d81e0d09fb60b28d57abac9`):

```sh
for z in openpolsia.app firmkit.cloud firmkit.dev; do
  cf --profile jan dns records create -z "$z" --body "{\"type\":\"TXT\",\"name\":\"_psl.$z\",\"content\":\"\\\"https://github.com/publicsuffix/list/pull/<n>\\\"\",\"ttl\":1,\"comment\":\"Public Suffix List verification: keep\"}"
done
```

Check: `dig +short TXT _psl.openpolsia.app` (and the other two) shows the URL.

## Side effects once it is in browsers

Browsers ship the list on their own release cycles (weeks to months; OS copies later). Everything below changes only then.

- **Cookie scope is per subdomain.** A cookie with `Domain=openpolsia.app` (or firmkit.cloud or firmkit.dev) is rejected by the browser. What we have:
  - our code never sets one: `adjustHeaders` drops them, and the trial interstitial's cookie is host-only;
  - the dashboard and sign-in cookies are on `openpolsia.com` and `firmkit.cc`, which aren't listed and don't change;
  - a founder's app that relied on a parent-domain cookie (one company's site and its own `shop--` app sharing a login) breaks. Our server already blocked the header form, so only `document.cookie` code is affected. The skills and templates use none.
- **A company's own website and its other apps become cross-site to each other** (`acme.openpolsia.app` and `shop--acme.openpolsia.app` are different sites):
  - `SameSite=Lax` and `Strict` cookies of one aren't sent on requests from the other;
  - `fetch` with credentials across them is a third-party cookie case;
  - `Sec-Fetch-Site` becomes `cross-site`.

  Our sign-up forms post to their own host (`/signup`), and analytics is cookie-less and counted at the edge (`analytics.ts`), so nothing of ours depends on it. Founders' apps that do are rare; the "add-booking" and "launch" templates don't.
- **Reputation is per company.** Safe Browsing and other blocklists that use the PSL flag `x.openpolsia.app`, not `openpolsia.app`. This is the main gain for agent trials on firmkit.dev.
- **Certificates and ACME:** Let's Encrypt counts its rate limits per registrable domain, so each subdomain would get its own limit. That is a good side effect, but not a reason to list (the PSL rejects requests made only for that). Our certificates come from Cloudflare (Universal SSL wildcards, and Cloudflare for SaaS for founders' own domains), so nothing changes for us.
- **Turnstile** (the newsletter's checkbox, one widget for the apps domains): a widget's hostname list covers its subdomains. **Not verified:** whether that still holds once a domain is a public suffix. Check the newsletter form on a live company after browsers ship the list.
- **Email:** none. `<slug>@openpolsia.app` addresses and their SPF, DKIM and DMARC are DNS on the zone and unaffected (DMARC uses its own organizational-domain rules, from the PSL too: each `<slug>.openpolsia.app` would be its own organizational domain, but we send from `@openpolsia.app` itself).
- **Analytics and logs elsewhere:** tools that group by registrable domain (search consoles, referrer reports) show each company as its own site. That is what we want.
