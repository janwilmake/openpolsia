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
7. **Import**: `scripts/opadmin.sh import-domain example.com <company> [app]`
   With an app: www and the bare domain go to that app like a bought domain.
   Without: parked; the founder's AI can put it on an app later. Read the
   `warnings` (ends within 35 days; no card for renewals).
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
while read -r d company; do
  scripts/opadmin.sh import-domain "$d" "$company" | jq '{imported, warnings}'
done < ~/moving-to.txt
unset CF_SOURCE_TOKEN
```

## Afterwards

- `scripts/opadmin.sh domains-unclaimed` lists moved-in registrations without a
  company. The daily reconcile counts them and alerts only on new ones (made
  in the last 7 days) or ones that renew on our card within 35 days.
- A moved domain can't move registrar again for 60 days (ICANN lock); a
  transfer out (the `domains` tool, transferOut) works after that.
