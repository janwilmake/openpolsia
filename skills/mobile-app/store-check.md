# Store check: are the keys right?

A small worker app, "store-check", that signs one request to Apple and one to Google with the founder's keys and answers "works" or what to fix. It runs only in the preview (through `testApp`), never live, and never shows or logs a key. It calls Apple and Google, so it needs a saved card (`deployApp` says so).

1. Write the three files below to apps/store-check/. In config.js: Apple's Key ID and Issuer ID (the founder tells you), the bundle ID and the Android package name once the apps exist in the consoles ("" until then).
2. The keys: stores.md, "The keys" (`uploadSecretLink` APPLE_ASC_KEY and GOOGLE_PLAY_KEY). A key that isn't there yet is said, not an error.
3. `deployApp` "store-check", `testApp` "/" on the preview. Tell the founder each line in plain words. Fix what it names, then `testApp` again. Never `promoteApp` it.
4. Done with it: `deleteApp` "store-check". The keys stay for the build.

A secret is one line: the paste page joins the lines of the .p8 and of the JSON file, and the app reads them that way.

## apps/store-check/config.js

```js
// What isn't secret. The keys are secrets: APPLE_ASC_KEY, GOOGLE_PLAY_KEY.
export default {
  apple: { keyId: "", issuerId: "", bundleId: "" },
  google: { packageName: "" }
};
```

## apps/store-check/openpolsia.json

```json
{ "secrets": ["APPLE_ASC_KEY", "GOOGLE_PLAY_KEY"] }
```

## apps/store-check/index.js

```js
// Checks the store keys with one call each: GET / answers { apple, google },
// "works" or what to fix. Only in the preview. Never shows or logs a key.
import config from "./config.js";

const enc = new TextEncoder();
const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

// A PEM private key's bytes, also when its lines were joined into one
function pkcs8(pem) {
  const body = String(pem || "").replace(/-----(BEGIN|END) [A-Z ]+-----/g, "").replace(/\\n/g, "").replace(/\s+/g, "");
  return Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
}

// A signed JWT: ES256 for Apple, RS256 for Google
async function jwt(header, payload, pem) {
  const ec = header.alg === "ES256";
  const key = await crypto.subtle.importKey("pkcs8", pkcs8(pem), ec ? { name: "ECDSA", namedCurve: "P-256" } : { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const data = b64url(enc.encode(JSON.stringify(header))) + "." + b64url(enc.encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign(ec ? { name: "ECDSA", hash: "SHA-256" } : { name: "RSASSA-PKCS1-v1_5" }, key, enc.encode(data));
  return data + "." + b64url(sig);
}

const now = () => Math.floor(Date.now() / 1000);

async function apple(env) {
  if (!env.APPLE_ASC_KEY) return "no key yet: uploadSecretLink APPLE_ASC_KEY";
  const { keyId, issuerId, bundleId } = config.apple;
  if (!keyId || !issuerId) return "config.js: the Key ID and Issuer ID are missing";
  let token;
  try {
    token = await jwt({ alg: "ES256", kid: keyId, typ: "JWT" }, { iss: issuerId, iat: now(), exp: now() + 600, aud: "appstoreconnect-v1" }, env.APPLE_ASC_KEY);
  } catch {
    return "this isn't the .p8 key: paste the whole file again";
  }
  const res = await fetch("https://api.appstoreconnect.apple.com/v1/apps?limit=200", { headers: { authorization: `Bearer ${token}` } });
  if (res.status === 401) return "Apple refused the key: check the Key ID and Issuer ID, or the key was revoked";
  if (res.status === 403) return "Apple says this key may not do this: API access isn't approved yet, or the key's access is too small";
  if (!res.ok) return `Apple answered ${res.status}: try again later`;
  const apps = ((await res.json()).data || []).map((a) => a.attributes && a.attributes.bundleId);
  if (bundleId && !apps.includes(bundleId)) return `works, but there is no app with bundle ID ${bundleId} yet: make it in App Store Connect`;
  return "works";
}

async function google(env) {
  if (!env.GOOGLE_PLAY_KEY) return "no key yet: uploadSecretLink GOOGLE_PLAY_KEY";
  let k;
  try {
    k = JSON.parse(env.GOOGLE_PLAY_KEY);
  } catch {
    return "this isn't the JSON key file: paste all of it again";
  }
  if (!k || k.type !== "service_account" || !k.client_email || !k.private_key) return "this isn't a service account's JSON key";
  let assertion;
  try {
    assertion = await jwt({ alg: "RS256", typ: "JWT" }, { iss: k.client_email, scope: "https://www.googleapis.com/auth/androidpublisher", aud: "https://oauth2.googleapis.com/token", iat: now(), exp: now() + 600 }, k.private_key);
  } catch {
    return "the key in the JSON file can't be read: make a new key";
  }
  const t = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion })
  });
  if (!t.ok) return "Google refused the key: it was deleted, or the service account is off; make a new key";
  const { access_token } = await t.json();
  const pkg = config.google.packageName;
  if (!pkg) return "works (the key); config.js: the package name, to check the app";
  const edits = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(pkg)}/edits`;
  const auth = { authorization: `Bearer ${access_token}` };
  // An edit is a draft: made and thrown away again, nothing changes
  const e = await fetch(edits, { method: "POST", headers: auth });
  if (e.status === 401 || e.status === 403) return `the service account may not manage ${pkg}: invite ${k.client_email} in Play Console, Users and permissions`;
  if (e.status === 404) return `Google doesn't know ${pkg} yet: check the package name; a new app may need its first upload (eas submit) first`;
  if (!e.ok) return `Google answered ${e.status}: try again later`;
  const { id } = await e.json();
  await fetch(`${edits}/${encodeURIComponent(id)}`, { method: "DELETE", headers: auth }).catch(() => null);
  return "works";
}

export default {
  async fetch(request, env) {
    if (env.APP_ENV !== "preview" || new URL(request.url).pathname !== "/") return new Response("Not found", { status: 404 });
    const [a, g] = await Promise.all([apple(env).catch(() => "the check failed: try again"), google(env).catch(() => "the check failed: try again")]);
    return Response.json({ apple: a, google: g }, { headers: { "cache-control": "no-store" } });
  }
};
```
