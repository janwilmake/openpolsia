# Moving a domain into the registrar account

How to move a domain that is registered at Cloudflare in another account
(e.g. Jan's own) into the platform's registrar account
(`CF_REGISTRAR_ACCOUNT_ID`), so a company manages it with the `domains` MCP
tool and the Domains page. Keep the list of domains out of this repo.

The platform side: `scripts/opadmin.sh copy-dns`, `import-domain` and
`domains-unclaimed` (src/capabilities/domains/domain-admin.ts). Price after
the import: Cloudflare's renewal price + 10%, like every domain bought here.

## Before you start (per domain)

- Registered more than 60 days ago and not moved in the last 60 days; it
  doesn't end within 10 days.
- The registrant email is verified (the source dashboard shows a warning if
  not).
- No registry lock or Cloudflare Registrar lock you set yourself.
- A token for the source account with **Zone Read + DNS Read** on that zone
  (create it in the source account; delete it when done). It is sent to the
  admin API in the request body only: never stored, never logged.
- Its **auto-renew** in the source account (Domain Registration → Manage
  Domains): the import needs it, since Cloudflare turns auto-renew on when a
  domain moves between accounts.
- The company it goes to exists, and you know its slug (`scripts/opadmin.sh get
  '/admin/api/companies?q=...'`).

## Steps

1. **DNSSEC off** in the source zone (DNS → Settings → DNSSEC → Disable). Wait
   until the DS record is gone at the registry (`dig +short DS example.com`
   answers nothing; up to a day). A move with DNSSEC on can take the domain
   offline.
2. **Copy the DNS, dry run**:
   `CF_SOURCE_TOKEN=... scripts/opadmin.sh copy-dns example.com`
   Read `toAdd`, `alreadyThere`, `onlyInTarget` and `notCopied`. Not copied:
   SOA, the apex NS, Worker custom domains and Email Routing records (set
   those up again in the target account by hand, if used).
3. **Copy the DNS, apply**:
   `CF_SOURCE_TOKEN=... scripts/opadmin.sh copy-dns example.com --apply`
   This makes the zone in the registrar account (free plan) and adds the
   records. Note `targetZone.nameServers`. Check `failed` is empty.
4. **Start the move** in the source account: Domain Registration → Manage
   Domains → the domain → Configuration → *Move domain* (Start). Choose the
   registrar account as the target (its account id).
5. **Accept** in the registrar account within 5 days: Domain Registration →
   Manage Domains → *View actions* (pending moves) → Accept.
6. **Check**: `dig +short NS example.com` shows the target zone's name servers
   (switch them in the registrar account if they still show the old ones), the
   website answers, mail arrives (send a test mail to an address on it).
7. **Import**: `scripts/opadmin.sh import-domain example.com <company> [app] --auto-renew on|off`
   With an app: www and the bare domain go to that app like a bought domain.
   Without: parked; the founder's AI can put it on an app later.
   `--auto-renew`: the setting in the source account before the move. The
   move turns it on in the registrar account, so when Cloudflare says on the
   import refuses without it; off is set at Cloudflare too (nothing renews on
   our card) and kept by the daily refresh. The renewal is the domain's own
   price at Cloudflare + 10% (`renewalPrice.from` says where it came from).
   Above US$100 a year (a premium name) it isn't imported until you confirm
   the price with `renewalCostUsd`. Auto-renew off (or unknown): the owner is
   emailed 60 days before the end.
   Read the `warnings` (the ending's standard price used; ends within 35 days;
   no card for renewals).
   Later, `scripts/opadmin.sh renewal-prices` lists imported domains whose
   stored price or auto-renew differs from Cloudflare's (a report only).
8. **Card for renewals**: the owner adds one on the company's Domains page
   (*Add a card for renewals*). Without it, auto-renew turns off 33 days before
   the end and the owner is emailed.
9. **DNSSEC on** again in the registrar account's zone, if it was on.
10. Delete the source token.

## Several domains

The copy and the import take one domain each; a loop:

```sh
export CF_SOURCE_TOKEN=...   # a token for all the zones that move
for d in $(cat ~/moving.txt); do
  scripts/opadmin.sh copy-dns "$d" | jq '{domain, toAdd, notCopied}'
done
# read them, then --apply, start and accept the moves, then:
while read -r d company renew; do
  scripts/opadmin.sh import-domain "$d" "$company" --auto-renew "$renew" | jq '{imported, renewalPrice, warnings}'
done < ~/moving-to.txt   # lines: domain company on|off
unset CF_SOURCE_TOKEN
```

## Afterwards

- `scripts/opadmin.sh domains-unclaimed` lists moved-in registrations without a
  company. The daily reconcile counts them and alerts only on new ones (made
  in the last 7 days) or ones that renew on our card within 35 days.
- A moved domain can't move registrar again for 60 days (ICANN lock); a
  transfer out (the `domains` tool, transferOut) works after that.

## Switching a live site to Firmkit without downtime

The platform does this for founders (src/capabilities/domains/domain-move.ts):
an address that serves a site elsewhere gets its hostname and certificate
first (a CNAME `_acme-challenge.<address>` to Cloudflare, and off Cloudflare
DNS a TXT `_cf-custom-hostname.<address>`); then the record changes. Off
Cloudflare DNS that is instant. On Cloudflare DNS Cloudflare for SaaS can't
pre-validate the hostname: it activates when the record points to us, within
a few seconds of our asking (measured 8 Dec: about 5 s of 522).

For a site of our own that a Worker serves as a custom domain, on a zone in
our account, this gets 0 failed requests (measured 8 Dec, 1 request every
0.5 s):

1. Connect the address on Firmkit; add the `_acme-challenge` CNAME; wait for
   the certificate (`ssl.status` active, about 1.5 min).
2. Add a Worker route `<address>/*` to the old worker.
3. Detach the Worker custom domain and at once add a proxied CNAME
   `<address>` to `fallback.openpolsia.com`: the route keeps serving the old
   worker.
4. PATCH the custom hostname (same `ssl` settings) every 2 s until it is
   active (seconds).
5. Make the CNAME DNS only (traffic goes straight to Firmkit), wait 90 s,
   then delete the route. Deleting the route first leaves a proxied phase
   without it: one 522 on www.shadowfs.com (8 Dec), none on shadowfs.com
   in this order.

Log every change with its record or route id; undo is the same steps back.
