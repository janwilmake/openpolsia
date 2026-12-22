# App Provenance: what is built

The spec: https://github.com/janwilmake/app-provenance, draft 0.2 (README.md, verify.js). This note covers how the platform implements it.

An app with `"source": "public"` in its openpolsia.json (or firmkit.json) publishes the code that runs at its address, with a statement the platform signs as its operator. Anyone can check that the code they read is the code that answers.

- Code:
  - `src/capabilities/hosting/app-provenance.ts`: commit, statement, signing, secrets check.
  - `src/platform/pages/provenance-page.ts`: the pages, the keys and the index.
  - `src/capabilities/hosting/provenance-index.ts`: the index's rows (each company's object writes its own) and pages; `migrations/0191_provenance_app.sql`.
  - `sourceRepo`, `commitSourceFiles` and `setSourcePublic` in `src/capabilities/git/repos.ts`.
  - `provenanceUrl` and `adjustHeaders` in `app-serve.ts`; the well-known redirect in `app-edge.ts`.
- Check: `node scripts/check.mjs app-provenance`. It runs the spec's own `verify.js` against the platform's envelopes. The copy in `scripts/app-provenance-verify.js` is byte for byte the spec's (commit 7dfe79e).

## What happens

- **Only the live version is published.**
  - Each version that goes live gets a row in `app_source`: promoteApp, deployApp with goLive, a runtime upgrade, a rollback.
  - The publish step handles only the version live at that moment.
  - Rows of versions that stopped being live are cancelled and never committed later.
  - Just before the push, it checks again that the version is still live.
- **One commit per live version**: `live: version <id>` in the app's own repo, which is then public.
  - The repo is a new, empty one the platform made: `<app>`, else `<app>-source`, `<app>-source2`, and so on. It is never storage that existed before.
  - A commit goes only on the platform's own last commit.
  - It holds the version's stored files (what deployApp copied), not the documents as they are now.
  - Settings files are left out (openpolsia.json, firmkit.json, the wrangler config): they can hold vars.
- **The repo is the platform's alone.**
  - It is marked `source_app`, and commitFolder, repoPushLink and restoreFiles refuse it.
  - It doesn't count toward the free repo limit. Its commits count toward the daily commit cap.
- **Tries**: when a statement can't be made (no key, trouble with Artifacts), the object tries again.
  - It tries when it starts and in its daily alarm.
  - That is up to 5 times per key and live version, and again a day after the last try.
  - A new key, a new live version or a rollback starts the count again.
- **A rollback signs again**: the version back live gets a new statement with the hosts of now and live since now, on the same commit. The statement from before is served until the new one is signed.
- **Off**: these make the repo private:
  - a live version without the setting;
  - a rollback to such a version;
  - deleting the app.

  The object also checks this when it starts and daily, so a lost background run can't leave the repo public.

  Restoring the app from the trash makes the repo public again, if its live version is signed.

  Purging the app for good makes the repo an ordinary private repo and drops its statements. A later app of the same name starts afresh.
- **Restore and move of the repo**:
  - Restored from the trash, it is a source repo again, private until its app's live version makes it public.
  - Moved to another company, it arrives as an ordinary private repo.
- **Never public**: the company's files repo and any repo of all documents (no folder). `setSourcePublic` refuses them.
- **Secrets**: deployApp refuses a folder that has the setting and something that looks like a secret.
  - It checks every published file. Images are checked as their bytes.
  - It catches:
    - by name: `.env*` files (but not examples), `.dev.vars`, `.envrc`, `.netrc`, `.git-credentials`, `credentials.json`, `service-account*.json`, key files and `.npmrc`;
    - private key blocks;
    - keys of Stripe, AWS (not its documentation example), GitHub, Slack, Anthropic, OpenAI, Resend, SendGrid, Telegram bots and npm;
    - the platform's own Artifacts tokens and URLs with a password or token in them (`redactSecrets`' patterns in repos.ts);
    - Supabase service role keys (a JWT whose role is service_role);
    - a Twilio account with its token, or a Cloudflare or Twilio token next to its name.
  - The publish step checks again before the commit.
- **A member's deploy**: a preview can make files public: it turns the setting on, or adds files to a public repo.
  - deployApp's answer and listApps say so, and list the files.
  - promoteApp refuses it while a member deployed it, whoever promotes (Jan's "Put live" in start-build.ts is promoteApp too). The answer names the member and says an admin or the owner deploys it (the same folder), then promotes. Their deploy of the same code makes the version theirs (`by_role`).

## Discovery (spec section 1)

- Every live answer on a host the statement names carries `Link: <https://<site>/provenance/<host>@<version>.json>; rel="provenance"`, once the version is signed: the statement of the version that answered.
  - It comes first, before the app's own links.
  - The platform owns the header (`adjustHeaders`). The app's Link is parsed per part, at commas outside `<...>` and quotes. A part goes when anything after its target mentions provenance, in any parameter (`rel`, `REL`, `myrel`, `rev`, `title`, percent-encoded too), or when it isn't a `<target>` with parameters. If the simpler split at ", <" that verifiers use would still see one, the app's whole Link goes.
- `/.well-known/app-provenance` on every app host is the platform's, whatever the method: a 302 to the same URL, or `404` (no-store) when there is no statement. The app never sees it (edge and the company object's own serving).
- `<site>` is the app's own brand site (firmkit.ai or openpolsia.com). That site is the statement's `operator`.

## The statement and the signature (spec sections 2 and 3)

The statement is an in-toto Statement v1 with predicate type `https://github.com/janwilmake/app-provenance/deployment/v1`.

**`subject`**: every file the platform serves or runs, with the sha256 of its bytes (images decoded).
- Built modules under `__openpolsia/` carry `inSource: false`: TypeScript stripped, npm packages from esm.sh.
- Settings files aren't subjects.

**`predicate` fields**:
- `operator`
- `hosts`: the addresses at signing time.
- `app`
- `publisher`: the company's slug.
- `version`: the app_version id.
- `liveSince`
- `runtime`: the runtime id.
- `source`: `{ repository, commit, clone }`.
- `notCovered`: the spec's five, word for word, then this platform's own (saved forms, the settings files), one each.

Whether the app may call other services isn't in it. That depends on the company's card and the platform's services (AI, email), which change without a new version.

The envelope is DSSE, `payloadType` `application/vnd.in-toto+json`. It holds one signature, Ed25519 over DSSE's pre-authentication encoding.

## Pages and keys (spec section 4)

- **Pages**:
  - `/provenance/<host>@<version>.json`: that version's envelope, the Link's target. Kept a day (`max-age=86400`); after a rollback's new signature the one before still verifies. Not signed (yet): 404, no-store.
  - `https://<site>/provenance/<host>.json`: the live version's envelope, "live now" for people (a minute).
  - `/provenance/<host>`: a page for people, with the live version, the commit and the history: each version's commit under the repo its statement names.
  - `/provenance/<host>@<version>`: that version's files and hashes.
- **Where they answer**: only live addresses, and only while the live version has the setting.
- **Caching**: answers are kept a minute.
  - The edge cache keeps them by URL.
  - The isolate keeps them by host and version, unknown hosts too.
  - Requests that miss both are limited per client (`PROVENANCE_RATE`, 60 a minute).
  - A newly live version shows within that minute on the pages for people; the Link always names the version that answered.
- **Keys**: `https://<site>/.well-known/provenance-keys.json` is a JWK Set. Each key is `{ kty: "OKP", crv: "Ed25519", x, kid, use: "sig" }`.
  - Retired keys stay listed with `exp`.
  - Key id: `fk-` and the first 16 hex of the sha256 of the public key's raw bytes.

`PROVENANCE_KEY` (a secret) is an Ed25519 private key as a JWK. Make and set it once:

```sh
node -e 'crypto.subtle.generateKey({name:"Ed25519"},true,["sign","verify"]).then(k=>crypto.subtle.exportKey("jwk",k.privateKey)).then(j=>console.log(JSON.stringify(j)))' | npx wrangler secret put PROVENANCE_KEY --env prod
```

`PROVENANCE_OLD_KEYS` (a plain var) holds the retired public keys, a JSON list of `{"kty":"OKP","crv":"Ed25519","x":"…","exp":<seconds>}`.
- To change the key, add the old key's public part there first, then put the new `PROVENANCE_KEY`.
- The key set lists retired keys also when `PROVENANCE_KEY` is missing or broken. It answers 503 only when it has no key at all.

Without a usable `PROVENANCE_KEY`, nothing is signed or committed. The tool's answer says so; the public page only says "Not signed yet". The value is never logged.

## The index

`GET https://<site>/provenance/index.json` (also `HEAD`) lists every app that publishes its provenance, on every brand site (firmkit.ai and openpolsia.com list the same apps).

- **Listed**: a live app whose live version has `"source": "public"` and a signed statement, that isn't turned off, of a company that exists (not deleted, not in the trash).
- **Never listed**: an app without the setting, a version not signed yet (it has no statement to point at), a preview, an app turned off.
- **Fields**, each from the signed statement, nothing else: no company id, owner or member.

```json
{
  "spec": "https://github.com/janwilmake/app-provenance",
  "keys": "https://firmkit.ai/.well-known/provenance-keys.json",
  "apps": [
    {
      "hosts": ["shop.example.com", "shop--acme.firmkit.cloud"],
      "operator": "firmkit.ai",
      "version": "0b7d4c1e-3f7a-4a51-9a3e-2f0c6d8e9b10",
      "statement": "https://firmkit.ai/provenance/shop.example.com@0b7d4c1e-3f7a-4a51-9a3e-2f0c6d8e9b10.json",
      "page": "https://firmkit.ai/provenance/shop.example.com",
      "repository": "https://firmkit.ai/repo/acme/shop",
      "liveSince": "2026-12-21T21:40:00.000Z"
    }
  ],
  "next": "https://firmkit.ai/provenance/index.json?after=shop.example.com"
}
```

- `hosts`: the statement's `hosts`, own domains first.
- `operator`: the site that signed it. `statement` and `page` are on it; the keys to check `statement` are at `https://<operator>/.well-known/provenance-keys.json`.
- `statement`: the version's DSSE envelope, the same URL the app's `Link` names on `hosts[0]`.
- `version`, `repository`, `liveSince`: the statement's `version`, `source.repository` and `liveSince`.
- A client MUST check `statement` itself (signature, host, operator) before it trusts an entry: the index is a list of where to look, not a proof.

**Order and pages**: A to Z by `hosts[0]`, 100 apps a page. `next` is the URL of the following page, `null` on the last. `after=<host>` is the only parameter; anything else is a 400.

**Caching**: `Cache-Control: public, max-age=60`, `Access-Control-Allow-Origin: *`. Answers are kept a minute in the edge cache (by URL, the page included). Requests that miss it count toward the same per-client limit as the pages.

**How it stays current**: each company's object writes its own rows to D1 (`provenance_app`) when its list changes, after any request that may change it and after each publish run (`syncRepoIndex` in company-do.ts). A deleted company's rows are removed; the index joins `company`, so a company in the trash drops out at once and comes back with a restore.

## Read by apps

A founder's worker app reads these with `fetch`, like any outside caller: its cron can check another app's statement.

- **GET and HEAD** are answered in-process by AppGateway (`platformRead` in apps.ts) for:
  - a brand site itself (`firmkit.ai`, `openpolsia.com`, `firmkit.cc`), only on a fixed list of paths (`SITE_READ_PATHS`, least privilege): `/provenance` and everything under it, `/.well-known/provenance-keys.json` and `/status.json`;
  - a company's address on an apps domain (`<app>--<slug>.firmkit.cloud`, `<slug>.openpolsia.app`, previews too).

  A subrequest to our own zones never comes back to this worker, so the gateway hands the request to the worker's own handler (`self-fetch.ts`).
- **As from the internet**: the request is built fresh (`ownHostRequest`): no edge headers, the Worker subrequest address, a hop count. It is signed out: no cookie, and on a brand site no `Authorization` either. The answer is the same as an outside caller's, the provenance `Link` included.
- **The same gates as an outside caller**: an app's address goes through the worker's own handler and `AppEdge.serve`, exactly as a visitor's request: the app's `block` rules, its rate limits, sign-in (`"auth": true`, signed out), and Open Access (`openCall`: the ip tier, which an in-process read shares with every outside Worker, the 402, a key in `Authorization`, `Firmkit-Pay`'s company proof only for the host it names). Nothing in-process skips them. One difference: an in-process read carries no `request.cf`, so a `block` rule by country doesn't match it (a rule by `ip` 2a06:98c0:3600::103 or by user agent does).
- **Still refused**: any other path of a brand site and any other method to our own addresses (403, the old messages), the trials' `firmkit.dev`, `www.`, `stripe.`, `fallback.`, the repos hosts and deeper names.
- **Limits**: each read is one of the company's outgoing requests (a saved card, the daily limit, metered). The pages' per-client limit counts one company's apps as one client, not by the address every Worker's subrequest shares.
- **Loops**: the hop count (508 after 8) only grows when the apps pass the incoming request's headers on to their own fetch. Otherwise each fetch starts again at 1, and a loop between apps is bounded by Cloudflare's limit on a Worker's subrequests per request and by each company's daily outgoing-fetch limit, metered to the companies in the loop.
- **Not the zone's protections**: these reads never pass Cloudflare's zone-level protections (WAF, rate-limiting and bot rules of the site's zone); the limits above, the pages' per-client limit and each app's own gates (block rules, rate limits, Open Access, sign-in) still apply.

Before this, the gateway refused every URL on our own domains with a 403 ("OpenPolsia's own addresses aren't allowed"): there was no in-process route for them, and a subrequest sent out would never have reached this worker.

## Verify it

Use the spec's `verify.js`: `node verify.js https://shop.example.com firmkit.ai openpolsia.com`. It does the following:
- follows the Link;
- checks the predicate type, the host and the operator against the list you trust;
- fetches keys only from `https://<operator>/.well-known/provenance-keys.json`;
- checks the DSSE signature.

To check the files themselves, clone `source.clone` at `source.commit` and compare the sha256 of each `inSource` file.

## Not covered

- The app's secrets (the values it gets from the secret store), its settings files, its data, and the outside services it calls.
- The platform itself: the statement says what the platform loads. The signature gives you trust in the platform, nothing more.
- Changes the platform makes to HTML while serving (canonical links, saved forms) and the headers it adds.
- An app moved to another company: its statements stay behind. The new company's first live version starts a new repo.
