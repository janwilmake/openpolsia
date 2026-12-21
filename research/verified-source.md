# Verified source: what is built

An app with `"source": "public"` in its openpolsia.json (or firmkit.json) publishes the code that runs at its address, with a statement the platform signs. Anyone can check that the code they read is the code that answers. Code: `src/capabilities/hosting/app-source.ts` (commit, sign, secrets check), `src/platform/pages/source-page.ts` (page, key), `sourceRepo`/`commitSourceFiles`/`setSourcePublic` in `src/capabilities/git/repos.ts`. Check: `node scripts/check.mjs verified-source`.

## What happens

- **Each live version** (promoteApp, deployApp with goLive, a runtime upgrade) is one commit `live: version <id>` in the app's own repo (`<app>`, or `<app>-source` when that name is taken), and the repo is public. The commit holds the version's stored files (what deployApp copied), not the documents as they are now. The repo is marked `source_app` and only the platform writes to it: commitFolder, repoPushLink and restoreFiles refuse it. It doesn't count toward the free repo limit; its commits count toward the daily commit cap.
- **A live version without the setting** (or a rollback to one) makes the repo private again; a rollback to a version with it makes it public again, without a new commit. Deleting the app leaves the repo as it is.
- **Never public**: the company's files repo and any repo of all documents (no folder). `setSourcePublic` refuses them.
- **Secrets**: deployApp refuses a folder with the setting and what looks like a secret (`.env*` but examples, `.dev.vars`, key files, `.npmrc`, private key blocks, Stripe, AWS, GitHub, Slack, Anthropic, OpenAI, Resend, SendGrid, Twilio, npm tokens). The publish step checks again before the commit.
- **Header**: live answers carry `Firmkit-Source: https://<site>/source/<host>@<version>` and `Firmkit-Version: <version>`. An app can't send them itself (`adjustHeaders` drops them).
- **Page**: `https://<site>/source/<host>` (the live version), `/source/<host>@<version>` (one version), `.json` of either (the view for agents; one version's is its envelope). Only live addresses, only while the live version has the setting.

## What is signed

```json
{
  "type": "https://firmkit.ai/attest/source/v1",
  "signer": "firmkit.ai",
  "host": ["shop.example.com", "shop--acme.firmkit.cloud"],
  "company": "acme", "app": "shop",
  "version": "<live version id>", "preview": "<the preview it came from>",
  "created": "<preview made>", "liveSince": "<went live>",
  "repo": { "url": "https://firmkit.ai/repo/acme/shop", "clone": "https://firmkit.ai/repo/acme/shop.git", "commit": "<sha>" },
  "files": [{ "path": "index.ts", "sha256": "…", "bytes": 812, "git": true },
            { "path": "__openpolsia/npm/hono.js", "sha256": "…", "bytes": 52011, "git": false }],
  "runtime": "r41", "outsideRequests": true,
  "notCovered": "secrets, data, the outside services it calls",
  "signedAt": "…"
}
```

`files` lists every file the platform serves or runs, with the sha256 of its bytes (images decoded). Files with `git: false` are built at deploy (TypeScript stripped, npm packages from esm.sh) and are not in the commit. `outsideRequests` is true for a worker of a company with a card (only those may fetch other hosts). `host` is the addresses at signing time.

The envelope: `{ alg: "Ed25519", keyId, key, payload, signature }`; `payload` is the statement's JSON bytes in base64, `signature` is Ed25519 over exactly those bytes, in base64.

## Verify it

```js
const env = await (await fetch("https://firmkit.ai/source/shop.example.com@<version>.json")).json();
const { keys } = await (await fetch(env.key)).json();
const jwk = keys.find((k) => k.kid === env.keyId);
const key = await crypto.subtle.importKey("jwk", jwk, { name: "Ed25519" }, false, ["verify"]);
const bytes = Uint8Array.from(atob(env.payload), (c) => c.charCodeAt(0));
const sig = Uint8Array.from(atob(env.signature), (c) => c.charCodeAt(0));
console.log(await crypto.subtle.verify({ name: "Ed25519" }, key, sig, bytes)); // true
const st = JSON.parse(new TextDecoder().decode(bytes)); // then: git clone st.repo.clone; git checkout st.repo.commit; sha256sum each file
```

## The key

`ATTEST_KEY`: an Ed25519 private key as a JWK. Key id: `fk-` and the first 16 hex of the sha256 of the public key's raw bytes. Public at `https://<site>/.well-known/firmkit-attest` on both brand sites. Make and set it once:

```sh
node -e 'crypto.subtle.generateKey({name:"Ed25519"},true,["sign","verify"]).then(k=>crypto.subtle.exportKey("jwk",k.privateKey)).then(j=>console.log(JSON.stringify(j)))' | npx wrangler secret put ATTEST_KEY --env prod
```

Without it nothing is signed or committed; the tool's answer and the page say so, and `/.well-known/firmkit-attest` answers 503. A failed version is tried again at the next live version (up to 5 times); there is no background retry. A new key means new statements only: old envelopes name their key id, so keep the old public key listed if the key ever changes (not built: one key now).

## Not covered

- The app's secrets (the values it gets from the secret store), its data, and the outside services it calls.
- The platform itself: the statement says what the platform loads; trust in the platform is what the signature gives.
- Changes the platform makes at serve time to HTML (canonical links, saved forms) and the headers it adds.
- An app moved to another company: its statements stay with the old company.
