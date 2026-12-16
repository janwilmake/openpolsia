# Domains and email addresses: the tools in detail

What `setupDomain`, `domainStatus`, `buyDomain`, `setupEmail` and `emailSetupStatus` do beyond their short descriptions. DNS changes, the catch-all, buying, auto-renew and transfers: only on the founder's word.

## The founder's own domain on an app (`setupDomain connect`)

- It does what the founder's domain page does. Each part has its own switch: www.example.com, the bare example.com, a preview address, "*" and email. A subdomain typed (shop.example.com) is that one address.
- "*" (wildcard): afterwards `setupDomain address` puts apps on subdomains without a step for the founder.
- email (the website only): hello@example.com on the domain. `setupEmail domain` does the same with a chosen address.
- preview: the app's preview on a name we pick, preview.example.com (preview-shop.example.com next to shop.example.com). For a name of your own: env "preview" with that exact subdomain (test.example.com, not example.com or www). Then nothing else is set up (no www, bare domain or email), and whoever has that address sees the preview.
- An app can have several addresses, like a Cloudflare Worker's custom domains. A new one is added next to the others and serves the same app directly (GET and POST, no redirect), e.g. api.example.com for webhooks next to example.com. The first is the main address: links and emails use it, the others name it as canonical. primary: true makes the new one main.
- www and the bare domain on one app: a page load on the one that isn't main goes on to the main one (301); anything else is served there. Never make a separate www app.
- A domain bought here is set up on example.com, with www.example.com redirecting to it. A domain from elsewhere is set up on www.example.com, with example.com redirecting. To use www for a bought one, on the founder's word: domain www.example.com with primary: true (when www already redirects, `setupDomain remove` www.example.com first).
- A domain that only sends visitors to another site: an app whose openpolsia.json is `{"redirect": "https://example.com"}`, with the domain connected to it.
- The answer has the steps (as `domainStatus steps`): the records the founder adds at their domain provider. You can't change DNS there. When the domain's DNS is here (bought here, or moved with firmkitDns), nobody goes to a provider: we make a preview's record ourselves, and the others go in with `setupDomain addRecord`.
- firmkitDns, alone: moves the DNS of a domain registered elsewhere to us. We make its zone, copy the records public DNS shows (MX, SPF, DKIM, DMARC, www, the usual names, the addresses connected here) and answer with 2 nameservers. The founder sets those at the registrar; nothing else changes. Once active (minutes to a day) the domain is the company's here, and the catch-all works on it. Asking again gives the status.

## Apps on subdomains and the catch-all (`setupDomain address`)

- Puts an app on shop.example.com with no step for the founder. It needs "*" on that domain (`domainStatus steps` says). Without "*" the answer says so: ask the founder whether to add it (`setupDomain connect` with wildcard, then the records they add).
- Without asking only for the live version of a new app the founder approved to go live; then tell the founder the address.
- A new address joins the app's others and serves it directly; its first address stays main. Its openpolsia.app address redirects to the main one once that is secured, within minutes.
- replace: true makes the new address main and removes the old one without a redirect: only after the founder said yes. The answer says how to put it back.
- Catch-all: hostname "*.example.com" sends every subdomain of a domain bought or moved here (one level deep only: not a.b.example.com, not www, not example.com itself) to this app's live version, at once. An address given to an app of its own still goes to that app. The app reads which subdomain was asked from request.url or the Host header. Only on the founder's word; the same call with another app switches it; `setupDomain remove` "*.example.com" stops it.

## Your app's users' own domains (`"domains": true`)

For an app whose own users each want their domain on it (a docs tool: docs.theircompany.com; a shop builder: theircompany.com). Not for the founder's own domain: that is `setupDomain`.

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
- steps: the domain page as text: each address on it (its app, live or not, what is wrong), the records to add (steps), what DNS shows now, the other one of www and the bare domain (bareDomain or wwwAddress: it redirects to the address), "*" and email on it, and a Connect with Cloudflare link when the domain is at Cloudflare. Use it after `setupDomain` and whenever the founder asks how to connect a domain or why it isn't live. share: true adds a link with only the steps, for whoever manages the domain.

## Buying and keeping a domain (`domainStatus price`, `buyDomain`)

- The founder has no domain and wants one: `domainStatus price` says whether a name is free, its price a year (Cloudflare's price + 10%), free alternatives when it is taken, and buyUrl, a page where the founder pays. For a domain bought here: its registration, expiry, renewal and transfer state.
- `buyDomain buy`: only after the founder said yes to the name, the years and the price. It is paid with their saved card (auto-charge, within their limits) and a receipt is emailed. Above a limit, or when the card is refused, the answer gives Stripe's page for the founder instead and says why.
- The registrant is the company's details (`updateCompany` identity: name, email, phone with country code, street, city, postal code, state or province, two-letter country; fields given replace the saved ones; only what the founder told you). They are used for domains bought here, later for ads and invoices. For a client's company: in the client's name (for-someone-else.md).
- `domainStatus list`: every domain bought or moved here, in every company the founder owns, with dnsHere when its DNS is here. company null: that company was deleted; the domain ends on its date and can still be transferred out.
- `buyDomain autoRenew`: off means the founder cancels; the domain ends on its date and the website and email on it stop (they confirm the answer's link with their passkey). On needs a card saved for renewals (else the answer has the page where the founder adds one) and time before the charge (35 days before the end).
- `buyDomain transferOut`: to another registrar. The auth code is emailed within 5 days (not in the first 60 days). Only for a domain bought or moved here, not one whose DNS alone moved here.
- Another company of the founder's: `moveToCompany` kind "domain".

## DNS records (`setupDomain addRecord`, `updateRecord`, `deleteRecord`)

- Only for a domain bought here or whose DNS moved here (`domainStatus records` has them with ids). Elsewhere the founder changes records at their provider.
- Records the platform needs (marked neededFor: an app's address, the company's email: DKIM, SPF, MX) are never changed or deleted here.
- addRecord: type A, AAAA, CNAME, TXT, MX, SRV or CAA; name "@" (the domain itself), a label (www) or the full name; content: an address, a host name or the text (SRV: "priority weight port target"; CAA: 'flags tag "value"'); priority for MX (default 10); proxied for A, AAAA and CNAME (through Cloudflare's proxy, default off).
- updateRecord: only the fields to change. SRV and CAA can't be changed: delete and add again.

## Email on the company's own domain (`setupEmail domain`, `emailSetupStatus`)

- As the domain page does; a few domains per company (`emailSetupStatus` says how many). Once the founder added the records at the provider, the company sends from any address at the domain and receives mail to every address there.
- The answer has the records; `emailSetupStatus` checks them at the mail provider (at most every 20 seconds per domain) and gives a Connect with Cloudflare link when that adds them. For a domain bought here we add the records ourselves.
- The first domain is the default: `sendMail` and apps send from <localPart>@<default domain> when they ask for no other address. For a domain already set up: localPart (default "hello") changes its default address; makeDefault makes it the default domain.
- When another company once started on the same domain and never finished, the answer can have a takeover link: the founder opens it in the browser where they are signed in.
- `emailSetupStatus domains`: per domain the default address, whether it is the default domain, verified and receiving, each record (ok or not), and the address the company sends from when it asks for none.

## Where mail to each address goes (`setupEmail address`, `emailSetupStatus addresses`)

- Like Cloudflare Email Routing. Per address: inbox (the company inbox), forward (to one outside address) or drop (not kept, no bounce). address "*" is the catch-all for every address without a rule (the inbox by default).
- forward: the outside address first gets an email with a link its owner must click to confirm; until then the mail goes to the inbox. At most 5 outside addresses per company. Forwarded mail is plain text, sent only for mail that passed the sender checks, at most 100 a day (the rest goes to the inbox).
- Replies from the inbox go out from the address the mail was sent to.
- Mail arrives only on domains that are receiving (`emailSetupStatus domains`).
- `setupEmail removeAddress`: the address's rule goes; its mail follows the catch-all again. "*" sets the catch-all back to the inbox.
- `setupEmail replyCopy`: for an address that keeps its own mailbox elsewhere (Google Workspace or Microsoft 365, such as each salesperson's lisa@example.com; give it in full). Replies to mail sent from it also go to that mailbox, besides the company inbox (two Reply-To addresses; the recipient sees both). The company inbox keeps the reply. Off by default.
- The owner's own mailbox: what a person writes to the company (not automated mail, not the team's) also goes to the owner's sign-in address, as text, with a link that opens their AI on that email. On for every company; it stays in the inbox either way. At most 20 a day per company (200 once paid), then one email that says the rest waits in the inbox. Not for an address a rule forwards or drops. Off: the link in each email, the switch on the company's page, or `updateCompany forwardMail: false` (the owner only; true turns it on again).
- `setupEmail removeDomain`: stops email on one domain with its rules, right away. When it was the default, the oldest other domain becomes the default; with none left the company sends from its shared address again. `setupEmail domain` sets it up again (the records are checked again).
