# Claude's auto-connect for a company's team: design and threat model

16 December 2026. Code: `src/mcp/auto-connect.ts` (the assertion, the token, what it may do), `src/platform/claude-org.ts` (what the owner allowed, who is kept out), `src/platform/domain-proof.ts` (the code in the domain's DNS), migration 0162, checks: `node scripts/check.mjs claude-auto-connect`. Off until `EMA_FROM` has a time and `EMA_COMPANIES` names a company. On since 21 December 2026 for one company; `*` is every company.

A colleague uses Claude; Claude signs who they are and gets an access token here without a sign-in page. The owner of the company turned that on once, for one Claude organisation and one domain of the company.

## The protocol, from the sources

Read on 16 December 2026: [Claude's docs][claude], the [MCP extension][mcp] (2026-07-28), [ID-JAG draft 06][jag] (October 2026), RFC 7523, 8414, 9728.

| | Sources | Here |
|---|---|---|
| Signal | Claude: the grant type in `grant_types_supported`. MCP and the draft: also `authorization_grant_profiles_supported` | Both |
| Client authentication | Draft 9.1 and 4.4: a client that doesn't authenticate MUST be refused unless the assertion is bound to a key. Claude: its public client document (`none`) is fine | Claude's public client only. See "Left" |
| `aud` | The issuer, a string or a list of one | The same, of the host the request came to |
| `resource` claim | MCP and the draft: optional. Claude: always there in its own | Required, and exactly ours |
| A wrong `resource` parameter | Claude: `invalid_target`. Draft: `invalid_grant` for the claim | `invalid_target` for the parameter, `invalid_grant` for the claim |
| `kid` | Neither says it is required | Required |
| `jti` once | Claude: required. Draft and RFC 7523: may | Required |
| Longest life | Silent (Claude's: 45 s; the draft's example: 300 s) | 300 s |
| Errors | Claude: name the cause of `access_denied` for the admin. | `invalid_grant` says nothing more; `access_denied`, only after a genuine signature, says why |
| `email_verified`, an organisation's id | Not in Claude's example and not mentioned | Refused when it is there and false; the issuer is the organisation |
| Tenant ID | Optional, "Claude doesn't check the value" | Not needed. If given: the company's own id or slug, else refused |
| Discovery | Claude: `<issuer>/.well-known/openid-configuration`, not a full OpenID document | That, no redirects, keys on the same host |

## What we believe, and why

- **The issuer says which Claude organisation, nothing else.** Issuer URLs aren't secret and differ only in the path: compared as a whole, before any key is fetched.
- **The address is believed only on a domain that company has shown to control.** Then whoever could forge it (the domain's owner) could read its mail anyway. What our rows say of a domain was true once, and old DNS records go along when a domain is sold. So only a new code counts, put in its DNS for this one confirm.
- **The worst a wrong address can do stays inside the company that trusted the issuer.** The token reaches that company only.

## Threats

| Who | Tries | What stops it |
|---|---|---|
| A stranger | Forged, changed or replayed assertion; HMAC with the public key; a key of their own in the header | The issuer's own keys only, ES256 or RS256, type, one use |
| A stranger | Makes us fetch an address they choose | Only issuers on `identity.anthropic.com` that a company trusts; keys on that host; no redirects; 64 KB, 5 s; an unknown key id asks again once a minute |
| A stranger | Uses up a victim's limits | The limit before the signature is per issuer and address; the one per issuer counts genuine ones. All of Claude's customers ask from a few addresses: issuers nobody here trusts have a count of their own |
| A stranger | Turns on thousands of made-up organisations, so that we look at honest domains too late | 10 for a domain, 25 for an owner; a late look that sees the record never suspends |
| Another Claude organisation | Puts a victim's address in its team, for their account here | It reaches only companies that trust that organisation for that domain. Never the person's own companies, wallet, connections or sign-in |
| Another company here | Takes a victim's (organisation, domain) first, so their people land there | It needs a new code in the victim's DNS at that moment. One company per pair; the newest code seen there wins it |
| A former holder of a domain | Our rows and copied DNS records still say it is theirs; they ask before the sale and confirm after | None of that counts, only a code from after the ask. One they put there before the sale loses to a newer one |
| Another server | Relays an assertion made for it | `aud`, `resource`, `client_id` |
| The owner's AI, misled | Turns it on for an attacker's organisation | A passkey check for this alone; the page shows the issuer and the domain; never by a yes in the chat |
| An admin | Turns it on or widens it | The owner only. An admin can turn it off |
| Someone removed | Comes back by opening Claude, or with a +tag | `team_block`, also for who left before this existed, as far as our rows show |
| The account's later owner | Finds something planted | The account has no session, password, provider, passkey or token; the connection works on that one company. Account tools are an allowlist |
| An old owner after a handover | Keeps their organisation's people coming in, or gets them back with the company | Turned off at the handover; a trust also counts only while who set it owns the company |
| An old owner the new one didn't keep as an admin (the tick on the takeover page, #671) | Comes back as a member once the new owner lets the same organisation in | Out and in `team_block` in the handover's one batch (`handover.ts`) |
| Whoever runs the Claude organisation | Acts as the owner or an admin of the company | See "Admins and the owner" |
| A link made by such a connection | Works on after it ended (an upload, a secret, a file, a social or confirm link) | Each asks `usableGrant` when it is used |
| Off, suspended, a removal, mid-token | Goes on for an hour | Every request asks again |

## Choices

- **One company per organisation and domain.** The assertion names no company. With a new code in the DNS, the pair can't be squatted, and several companies can share one organisation with their own domains. Two companies on the same domain: the owner chooses one.
- **The terms.** Who comes in this way never saw our sign-in page, so nothing is stored in `user_terms` and they don't count as having accepted. The dashboard asks them with its one line the first time they open the site signed in (`unacceptedTerms`); signing in with the buttons on `/sign-in` counts there, as for anyone. Their use through Claude doesn't wait for it.
- **Their own social accounts.** Who joins by an invite reads on its page that the company can use them. Who comes in this way sees no page, so theirs wait (`company_member.socials_wait_at`, migration 0222), also ones they connect later, until they press "Share them" on the company's page; their AI tells them once (`src/capabilities/social/join-share.ts`). To stop after that: disconnect the account or leave.
- **Admins and the owner.** They keep an admin's rights for the daily work. So whoever runs the Claude organisation can act there as any of them: the confirm page and the docs say so. Such a connection never counts as the owner's own AI: no posting rule, no owner's cards, nothing of their wallet. Live Stripe, handovers, new admins, and taking an admin out or down wait for the owner's passkey.
- **Tools are two allowlists.** A new tool is closed to such a connection until someone decides (a test fails until then).
- **A new code for each confirm.** One TXT record, its own name each time, 24 hours to add it. We make it where the domain's DNS is in our account; at Cloudflare it is one click; else the owner adds it. It replaces what we asked before (verified email, a connected address): those can be left over from someone else. So the domain needn't be connected here either.
- **Only at the very name.** An answer that came through a CNAME is someone else's word: a `*.example.com` that points at a lapsed service would let whoever has that service now answer for `example.com`. So only a TXT record at exactly the name we asked for counts, and a CNAME there means no.
- **The record stays.** We look about every 20 hours. Gone at both resolvers: suspended at once. No answer: again each hour, and suspended 72 hours after the last yes. Not seen for 72 hours because we didn't look (too many domains, or it was off): nobody comes in, but it isn't suspended, and the page, `team` and Claude's test say that we look again, not that something has to be done. The look that sees the record lets them in again; one that gets no answer is tried once more an hour later.
- **Suspended is for good.** It never comes back by itself, only by a new confirm with a new code and the passkey. After 30 days it is off. One email to the owner.
- **The newest code wins.** A holder who is suspended, or whose code is older, loses the pair to a code seen now. They get an email.
- **Five for one company, 25 for an owner's companies together, 10 organisations on one domain.** We can't ask Claude whether an issuer exists (we fetch its keys only once an assertion names it), so without the last two one cheap domain could name any number of made-up ones. A full domain never keeps its real owner out: a new code there makes room, first of the suspended ones, then of the oldest code, always someone else's, and never of one with a newer code. Its owner hears of it, as when a pair is taken. Free subdomains (dedyn.io and others) still give an attacker 25 for each account.
- **New accounts have a verified address.** Else a later Google sign-in couldn't open them (Better Auth links only verified ones). It is the company's domain that vouches.
- **Off keeps the people.** They stay in the team; taking someone out is a separate step.
- **Disconnecting it yourself** ends the token; Claude makes a new one when you use it again. Leaving the team is what stops it.
- **A DPA tick once.** For a company that holds customer data the owner ticks it at the confirm; it counts for everyone who comes in, until it runs out like any tick (180 days) or the switch is turned on again. Then the owner is asked again, 14 days before it runs out, on the dashboard and the company's page (`ai-confirm.ts`): one tick, again for everyone. A call before that is refused with a link.
- **Only our organisation's AI** (`ai-access.ts`, migration 0187). A switch on the same card: with it on, only a connection by auto-connect for this company reaches it over MCP; a person's own, an eval's, a build's and an API token get one fixed refusal (`MANAGED_REFUSAL`: only through auto-connect, an admin can help), and only when their person is in the company; anyone else gets "not found", as for any name. One check, in `attestationMissing` (the query every call on a company already makes), so it counts at the next call; the links a connection left ask it through `usableGrant` with the company; no answer names such a company to them (`closedFor`): `listCompanies` and every other list leaves it out, no chat starts on it or falls back to it, and the wallet, the daily ideas, a delete's list and an account's deletion speak of it without its name. A chat that worked on it goes on as when a company is gone: reads on the default one, a change only with `company`. A client without a session still names a company on every call when only one other is left: the closed one counts, unnamed, so nothing meant for it lands in the other. With none left, the instructions give the refusal, not "no company yet". Still there on purpose: the number of approvals that wait (they are on the website), and a deleted one in the owner's trash list, without its name, since that list is the only way to restore it. On only by the owner, with the passkey, and only while a trust lets people in; off by the owner or an admin, also while auto-connect is off. A trust that ends later leaves it on: the card says no AI reaches the company then. Not while the company sells through its owner's own Stripe account (their other companies read that account), and while it is on the company can't start to. The dashboard and apps with sign-in are not affected.
- **How each session signed in** (`audit.ts`, migration 0215). `company_audit.via` is the name an AI app gives itself, so any app can call itself "Claude (auto-connect, acme)". `signed_in` is ours: from the grant's `client_id` (auto-connect, sign-in, API token, agent trial, eval run) or from the route (website, also a secret's or social account's page behind a link, app sign-in, a link without a sign-in, system). `team` activity (an alias: `members`) shows it as `signedIn`, the account export as `signed_in`. Rows from before it say unknown.

- **On for everyone** (`EMA_COMPANIES` `*`). Every owner sees the card on their company's page, folded ("For Claude Team and Enterprise") while it is off; an admin once it is on there; a member never. At `/mcp` and `/claude/mcp` an AI gets none of it: those lists are frozen for the stores, so `manageTeam`'s `autoConnect`, `autoConnectOff` and `letBackIn` and the skill's text are at `/mcp/latest` only (`unreleased.ts`). Claude's admin adds `/mcp`: the token is for that address, not for `/claude/mcp` or `/mcp/latest`.
- **Named by hundreds.** The issuer isn't secret, so anyone may name a victim's organisation for domains of their own, and free ones exist. Of one issuer's trusts we read 500, the one for the assertion's own domain first, so they can't push a victim's out.

## Left

- The daily look takes 40 domains every 15 minutes, 160 an hour, and each is due after 20 hours: up to about 3,200 keep that pace. Past that each waits longer. From about 8,300 (when many were turned on at once; about 11,500 when spread out) some wait more than 72 hours: they pause until their look, and aren't suspended. With 11,000 at once: 89 hours, so 17 hours without access. The log line `auto-connect domains` with `asked: 40` run after run means it is time for more.
- One switch for all: there is no way to leave out one company with `*`. Its own card, or `off_at` on its row, stops it.
- A company of more than 10 people that never paid is full after 10 (100 once it paid): Claude shows the next colleague that it is full.
- An owner with several companies on one domain can have it on for one of them. Turning it on for another one takes it from the first at once; the confirm page says so.
- Every colleague who comes in new counts as a sign-up in our numbers, and gives the admins one "An AI connected" email (at most 200 of those a day).
- When a company moves into a new one (`moveToCompany` kind `company`), the trust stays behind, and the team gets invites by email. To take it along, all of this is needed (security review, 28 December 2026):
  1. Who was removed first: `team_block` goes over before anyone can come in. Also the hashed ones: their hash holds the old company's id, so it can't be made again for the new one. The new company has to know the old id for them.
  2. The owner's passkey, for this alone, with the organisation and domain on the page. The same owner owns both companies.
  3. Only trusts that hold now: not off, not suspended, their code seen in the last 72 hours.
  4. The old connections and their tokens end; Claude makes new ones.
  5. All of it in one batch: never both companies, never neither.
  6. Admins still get an invite: by auto-connect they would come back as members.

- A public client: whoever steals an unused assertion in its 45 seconds could use it. Claude can sign its requests (`private_key_jwt`), but listing that also changes the client every ordinary Claude connection uses. A step of its own.
- Someone who leaves the Claude organisation but not the team here can still sign in with their mailbox. The docs say to remove them here too.
- Claude's "express admin setup" (one click instead of pasting) isn't built.
- If a domain is sold with its DNS copied, our record along with it, the old holder's trust (for their own Claude organisation, or one they named before the sale) goes on until the new owner turns it on, or removes the record.
- Anyone who can change a domain's DNS can take its pair, an agency for example. The holder hears of it by email.
- Records we made in our own DNS for an ask that nobody confirmed or declined stay there. They do nothing.
- In an app's own code, `user.team` still says who is the owner: what the app does with that is the company's.
- Nobody can be kept out who left before this existed and left no trace in our rows.
- With "Only our organisation's AI" on, approvals and confirm links a person's own AI asked for before stay valid: a signed-in person decides those in the browser.

## Runbook

1. Apply `migrations/0162_claude_org.sql`, then deploy. Nothing is on.
2. Right after the deploy, once: `npx wrangler d1 execute openpolsia-db-eu --remote --file=scripts/team-block-backfill.sql`. It keeps out who left a team between the two. Running it again at once changes nothing; not later, since it would also keep out again who was let back in and hasn't come back yet.
3. Publish the version 2027-02-01 again (`POST /admin/api/terms`, with the texts of `/terms/2027-02-01` and `/privacy/2027-02-01`): its privacy text has one sentence more. That works only while no notice about it was sent (`terms-versions.ts`).
4. The first test: `EMA_FROM` a past time, `EMA_COMPANIES` that one company's id, deploy.
5. For everyone: `EMA_COMPANIES` `*`, one deploy. `/docs`, `/security` and `llms.txt` say it only then, and stop when it is off. `/for/teams`, `/claude` and `/claude-cowork` name it always and link that how-to.
6. "Only our organisation's AI": apply `migrations/0187_ai_access.sql` before the deploy that has it (the check for selling through the owner's own Stripe account reads its column).
7. How sessions signed in: apply `migrations/0215_audit_signed_in.sql`. Before it the activity is written and read as it was, so the order doesn't matter; rows written before it stay unknown.
8. Off in a hurry: empty `EMA_FROM` or `EMA_COMPANIES` and deploy (for some companies only: their ids). Every token by it stops at the next call. A company that has it on still sees its card ("Paused by us for now") and can turn it off there or with its AI; nobody can turn it on. Off for more than 72 hours, each company's people wait after it is on again until we have looked at its DNS (within hours; at 3,000 companies about 19); nobody has to turn it on again. A company with "Only our organisation's AI" on reaches no AI meanwhile, until its owner or an admin turns that off on its page.

[claude]: https://claude.com/docs/connectors/building/enterprise-managed-auth
[mcp]: https://github.com/modelcontextprotocol/ext-auth/blob/main/specification/stable/enterprise-managed-authorization/2026-07-28/enterprise-managed-authorization.mdx
[jag]: https://www.ietf.org/archive/id/draft-ietf-oauth-identity-assertion-authz-grant-06.html
