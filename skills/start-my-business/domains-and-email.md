# Domains and email addresses: the tools in detail

What `setupDomain`, `domainStatus`, `buyDomain`, `setupEmail` and `emailSetupStatus` do beyond their short descriptions. DNS changes, the catch-all, buying, auto-renew and transfers: only on the founder's word.

## Propose the complete setup, in one go

For any domain, propose all of it, ask once, then do it:
- DNS here: bought here, or its nameservers moved here (firmkitDns), not records at another provider: we make every record. Their one step: the 2 nameservers at their registrar.
- The website on www (bought here: on the bare domain), the other redirecting, and "*" (apps on subdomains).
- Email on the whole domain: any address reaches the company inbox and it sends from any, unless they'd rather not (mail elsewhere, an MX, stays there). DKIM, SPF and our DMARC go in by themselves; what the old host left is put right.
- Registered in the last day: its mail lands in spam for a day; send what matters from the shared address meanwhile.

## The founder's own domain on an app (`setupDomain connect`)

- It does what the founder's domain page does. Each part has its own switch: www.example.com, the bare example.com, a preview address, "*" and email. A subdomain typed (shop.example.com) is that one address.
- "*": afterwards `setupDomain address` puts apps on subdomains with no step for the founder. email (the website only): hello@example.com; `setupEmail domain` with a chosen address.
- preview: the app's preview on a name we pick, preview.example.com (preview-shop.example.com next to shop.example.com). A name of your own: env "preview" with that exact subdomain (test.example.com, not example.com or www); nothing else is set up, and whoever has the address sees the preview.
- An app can have several addresses, like a Worker's custom domains: a new one serves the same app directly (GET and POST, no redirect), e.g. api.example.com for webhooks. The first is main: links and emails use it, the others name it as canonical. primary: true makes the new one main.
- www and the bare domain on one app: a page load on the one that isn't main goes to the main one (301); the rest is served there. Never make a separate www app.
- To use www for a domain bought here, on the founder's word: domain www.example.com with primary: true (when www already redirects, `setupDomain remove` www.example.com first).
- A domain that only sends visitors to another site: an app whose openpolsia.json is `{"redirect": "https://example.com"}`, with the domain connected to it.
- The answer has the steps (as `domainSteps`): the records the founder adds at their provider (you can't change DNS there). With the DNS here nobody goes to a provider: we make a missing preview or bare domain record; others go in with `setupDomain addRecord`.
- firmkitDns, alone: moves a domain's DNS here. We copy the records public DNS shows (MX, SPF, DKIM, DMARC, www, the usual names) into its zone and answer with 2 nameservers for the registrar; once active we clean the old host's SPF and DMARC. Active in minutes to a day; ask again for the status.

## Apps on subdomains and the catch-all (`setupDomain address`)

- Puts an app on shop.example.com with no step for the founder. It needs "*" on that domain; without it the answer says so: ask the founder whether to add it (`setupDomain connect` with wildcard).
- Without asking only for the live version of a new app the founder approved to go live; then tell the founder the address.
- A new address joins the app's others and serves it directly; its first address stays main. Its openpolsia.app address redirects to the main one once that is secured, within minutes.
- replace: true makes the new address main and removes the old one without a redirect: only after the founder said yes. The answer says how to put it back.
- Catch-all: hostname "*.example.com" sends every subdomain of a domain bought or moved here (one level deep only: not a.b.example.com, not www, not example.com itself) to this app's live version, at once. An address given to an app of its own still goes to that app. The app reads the subdomain from the Host header. Only on the founder's word; the same call with another app switches it; `setupDomain remove` "*.example.com" stops it.

## Your app's users' own domains (`"domains": true`)

For an app whose own users each want their domain on it (a docs tool, a shop builder). Not for the founder's own domain: that is `setupDomain`.

- Add `"domains": true` to the app's openpolsia.json and deploy it live. The app gets env.CLOUDFLARE_API_TOKEN and env.CLOUDFLARE_ZONE_ID and calls Cloudflare's own custom_hostnames API with them, unchanged. Only the live version adds or removes; a preview lists.
- Each hostname serves the app's live version. The app reads `request.headers.get("host")` to know whose it is; keep that mapping in the app's own database.
- Never sign people in on a user's domain: sign-in happens on the app's own address. That domain's DNS is the user's, so there /auth/* answers 404, getUser sees nobody, the helper makes no session or sign-in link, and no sign-in cookie is set. Link to the app's own address for login and account pages; the user's domain shows public pages.
- The user adds a CNAME from their hostname to `cname_target` (in the answer). A bare domain: `apex_tip` says how at their DNS provider (a CNAME on Cloudflare, an ALIAS elsewhere, else www plus a forward). The certificate follows by itself; `status` and `ssl.status` become "active".
- Refused: a hostname already on Firmkit, wildcards, IP addresses, more than 20 new ones a day per app. Still pending after 7 days: removed (and the app can't add it again for 30 days).
- A hostname used on Firmkit before answers with `txt_required: true` and `ownership_verification` (a TXT record `_openpolsia.<hostname>`): the user adds it as well; nothing is made until it is there. Its first `id` keeps working.
- $0.11 per hostname a month (Cloudflare's $0.10 + 10%), from the wallet, a day at a time from the moment it is added. `domainStatus list` shows them per app, apart from the founder's own.
- `"domains": false` later: the ones added keep working; the app adds no more.

A ready "Connect your domain" handler for the app's index.js:

```js
const CF = (env, path = "") => `https://api.cloudflare.com/client/v4/zones/${env.CLOUDFLARE_ZONE_ID}/custom_hostnames${path}`;
const cf = (env, path, init = {}) =>
  fetch(CF(env, path), { ...init, headers: { Authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}`, "Content-Type": "application/json" } }).then((r) => r.json());

// POST /settings/domain {hostname}: connect it; GET /settings/domain?id=...: its status; DELETE: remove it
async function connectDomain(request, env) {
  const url = new URL(request.url);
  if (request.method === "POST") {
    const { hostname } = await request.json();
    const r = await cf(env, "", { method: "POST", body: JSON.stringify({ hostname }) });
    if (!r.success) return Response.json({ error: r.errors?.[0]?.message }, { status: 400 });
    // Keep r.result.id and hostname with the signed-in user's account; show the records to add
    const txt = r.result.txt_required ? { type: "TXT", name: r.result.ownership_verification.name, value: r.result.ownership_verification.value } : null;
    return Response.json({ id: r.result.id, add: [{ type: "CNAME", name: hostname, value: r.result.cname_target }, ...(txt ? [txt] : [])], apex: r.result.apex_tip });
  }
  const id = url.searchParams.get("id");
  if (request.method === "DELETE") return Response.json(await cf(env, `/${encodeURIComponent(id)}`, { method: "DELETE" }));
  const r = await cf(env, `/${encodeURIComponent(id)}`);
  return Response.json({ status: r.result?.status, ssl: r.result?.ssl?.status, live: r.result?.status === "active" && r.result?.ssl?.status === "active" });
}

// In fetch: whose site this is, by the hostname it was asked on
// const tenant = await env.DB.prepare("SELECT * FROM site WHERE hostname = ?").bind(new URL(request.url).hostname).first();
```

## Removing an address (`setupDomain remove`)

- As the domain page's Remove: right away, no trash; `setupDomain connect` sets it up again.
- An address (www.example.com): the app keeps its other addresses, the oldest becoming main when this was the main one; with none left it goes back to its openpolsia.app address.
- Only the one that redirects: example.com of a www address, or www.example.com of a bare one.
- "*.example.com": apps already on subdomains keep them; it also stops the catch-all.
- When the domain's DNS is here, the address's record stays: delete it too (`setupDomain deleteRecord`) when nothing should answer there, or when the catch-all should.

## Why a domain isn't working (`domainStatus`)

- check: the founder's own domain on an app (the website by default): whether it is live, what DNS shows now and exactly what to change at their provider. Explain it in plain words; the founder makes the change.
- steps: each step in order (done, waiting on the founder or us, or a problem), live where the client shows MCP apps: then say in one line what waits on the founder. Also each address (its app, what is wrong), the records to add, what DNS shows, email, a Connect with Cloudflare link. Use it while a domain isn't live. share: true adds a link with only the steps, for whoever manages the domain.

## Buying and keeping a domain (`domainStatus price`, `buyDomain`)

- The founder has no domain and wants one: `domainStatus price` says whether a name is free, its price a year (the registrar's price + 10%), free alternatives when it is taken, and buyUrl, a page where the founder pays. For a domain bought here: its registration, expiry, renewal and transfer state.
- `buyDomain buy`: only after the founder said yes to the name, the years and the price. First name the card that `domainStatus price` gives (the company's own, or the account's main one). That card is charged, within their limits, and a receipt is emailed. Above a limit, or when the card is refused, the answer gives Stripe's page for the founder instead and says why.
- The registrant is the company's details (`updateCompany` identity: name, email, phone with country code, street, city, postal code, state or province, two-letter country; fields given replace the saved ones; only what the founder told you). They are used for domains bought here, later for ads and invoices. For a client's company: in the client's name (for-someone-else.md).
- Any registrant email but the founder's own sign-in address is confirmed first, once: buying emails it a link (5 days) and charges nothing; once it is clicked, buy again. After the purchase Cloudflare may email the registrant a link to confirm the address: if one comes, click it within 15 days, or the domain is suspended; no email usually means nothing is needed (we remind the founder by email on day 7 and day 12, and tell them if it is suspended) (not for a country ending like .nl, sold on its page only: the answer says what its registry asks).
- `domainStatus list`: every domain bought or moved here, in every company the founder owns, with dnsHere when its DNS is here. company null: that company was deleted; the domain ends on its date and can still be transferred out.
- `buyDomain autoRenew`: off means the founder cancels; the domain ends on its date and the website and email on it stop (they confirm the answer's link with their passkey). On needs a card saved for renewals (else the answer has the page where the founder adds one) and time before the charge (35 days before the end).
- `buyDomain transferOut`: to another registrar. The auth code is emailed within 5 days (not in the first 60 days; a country ending like .nl at any time). Only for a domain bought or moved here, not one whose DNS alone moved here.
- Another company of the founder's: `moveToCompany` kind "domain".

## DNS records (`setupDomain addRecord`, `updateRecord`, `deleteRecord`)

- Only for a domain bought here or whose DNS moved here (`domainStatus records` has them with ids). Elsewhere the founder changes records at their provider.
- Records the platform needs (marked neededFor: an app's address, the company's email: DKIM, SPF, MX) are never changed or deleted here.
- addRecord: type A, AAAA, CNAME, TXT, MX, SRV or CAA; name "@" (the domain itself), a label (www) or the full name; content: an address, a host name or the text (SRV: "priority weight port target"; CAA: 'flags tag "value"'); priority for MX (default 10); proxied for A, AAAA and CNAME (through Cloudflare's proxy, default off).
- updateRecord: only the fields to change. SRV and CAA can't be changed: delete and add again.

## Email on the company's own domain (`setupEmail domain`, `emailSetupStatus`)

- Once the records are in, the company sends from and receives at every address there (`emailSetupStatus` says how many domains).
- The answer has the records; `emailSetupStatus` checks them at the mail provider (at most every 20 seconds per domain) and gives a Connect with Cloudflare link when that adds them. With its DNS here we add them; `setupDomain connect` starts it when the domain has no MX (mail elsewhere stays), is a day old and a card is saved. Verified: `emailSetupStatus` (only reads) shows each mail record (DKIM, SPF, DMARC, MX, leftovers, first day); `setupEmail domain` again fixes them if the DNS is here, else the founder fixes those marked fix.
- A company can have several email domains. Each app sends from its own domain when it has one set up for mail, else from the default domain; set `from` for any other address. Adding one for one app changes no other sender (no separate company); the answer's `apps` lists its apps. The first is the default unless only another app is on it (then the shared address until makeDefault); `sendMail` and newsletters use it. localPart (default "hello") sets its address.
- Another company's unfinished claim on it: the answer has a takeover link for the founder.
- `emailSetupStatus domains`: per domain its default address, default or not, verified, receiving, each record, `apps`, and the company's sending address.

## Where mail to each address goes (`setupEmail address`, `emailSetupStatus addresses`)

- Like Cloudflare Email Routing. Per address: inbox (the company inbox), forward (to one outside address), app (to a live app's code) or drop (not kept, no bounce). address "*" is the catch-all for every address without a rule (the inbox by default).
- forward: the outside address first gets an email with a link its owner must click to confirm; until then the mail goes to the inbox. At most 5 outside addresses per company. Forwarded mail is plain text, sent only for mail that passed the sender checks, at most 100 a day (the rest goes to the inbox).
- app (default "site"): a live worker app's `email(message, env, ctx)` handler gets the mail, as on Cloudflare: in `export default`, or a method of class App. message has from (the envelope sender), to, headers, raw (the original MIME; the npm package postal-mime reads it), its size and setReject(reason): not kept, no bounce. Not forward() and reply(): set the address to forward, or send with env.RESEND_KEY.
  - A From address is proven only when `message.headers.get("authentication-results")` (ours; the sender's are removed) matches `/; dmarc=pass header\.from=([a-z0-9.-]+)$/` and group 1 equals its domain. Never match a part.
  - The inbox gets it instead when the app can't: no handler, an error, over 25 seconds, turned off, a limit (1,000 emails to apps a day per company, 25 MB each). `appLogs` says why.
  - It counts as a request. Previews get no mail.
- Replies from the inbox go out from the address the mail was sent to.
- Mail arrives only on domains that are receiving (`emailSetupStatus domains`).
- `setupEmail removeAddress`: the address's rule goes; its mail follows the catch-all again. "*" sets the catch-all back to the inbox.
- `setupEmail replyCopy`: for an address that keeps its own mailbox elsewhere (Google Workspace or Microsoft 365, e.g. each salesperson's lisa@example.com; give it in full). Replies to mail sent from it also go to that mailbox, besides the company inbox (two Reply-To addresses; the recipient sees both). Off by default.
- `setupEmail removeDomain`: stops email on one domain with its rules, right away. When it was the default, another takes over (the site's first), else the shared address. `setupEmail domain` sets it up again (records checked again).
