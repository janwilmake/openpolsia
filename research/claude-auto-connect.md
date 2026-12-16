# Claude's auto-connect for a company's team: design and threat model

16 December 2026. Code: `src/mcp/auto-connect.ts` (the assertion, the token, what it may do), `src/platform/claude-org.ts` (what the owner allowed, who is kept out), migration 0162, checks: `node scripts/check.mjs claude-auto-connect`. Off until `EMA_FROM` has a time.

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
- **The address is believed only on a domain that company has proven.** Then whoever could forge it (the domain's owner) could read its mail anyway.
- **The worst a wrong address can do stays inside the company that trusted the issuer.** The token reaches that company only.

## Threats

| Who | Tries | What stops it |
|---|---|---|
| A stranger | Forged, changed or replayed assertion; HMAC with the public key; a key of their own in the header | The issuer's own keys only, ES256 or RS256, type, one use |
| A stranger | Makes us fetch an address they choose | Only issuers on `identity.anthropic.com` that a company trusts; keys on that host; no redirects; 64 KB, 5 s; an unknown key id asks again once a minute |
| A stranger | Uses up a victim's limits | The limit before the signature is per issuer and address; the one per issuer counts genuine ones |
| Another Claude organisation | Puts a victim's address in its team, for their account here | It reaches only companies that trust that organisation, with that domain proven. Never the person's own companies, wallet, connections or sign-in |
| Another company here | Takes a victim's (organisation, domain) first, so their people land there | It needs the victim's domain proven. One company per pair |
| Another server | Relays an assertion made for it | `aud`, `resource`, `client_id` |
| The owner's AI, misled | Turns it on for an attacker's organisation | A passkey check for this alone; the page shows the issuer and the domain; never by a yes in the chat |
| An admin | Turns it on or widens it | The owner only. An admin can turn it off |
| Someone removed | Comes back by opening Claude, or with a +tag | `team_block`, also for who left before this existed (accepted invites) |
| The account's later owner | Finds something planted | The account has no session, password, provider, passkey or token; the connection works on that one company. Account tools are an allowlist |
| An old owner after a handover | Keeps their organisation's people coming in | A trust counts only while who set it owns the company |
| A lost domain, off, a removal, mid-token | Goes on for an hour | Every request asks again |

## Choices

- **One company per organisation and domain.** The assertion names no company. With the domain proven, the pair can't be squatted, and several companies can share one organisation with their own domains. Two companies on the same domain: the owner chooses one.
- **The owner's role.** People keep the role they have in that company. The owner counts as an admin for calls that show or spend from their own account (wallet, card, phone, ads, buying); live Stripe, handovers and admins wait for their passkey as always, since a token says nothing about who sits there.
- **New accounts have a verified address.** Else a later Google sign-in couldn't open them (Better Auth links only verified ones). It is the company's domain that vouches.
- **Off keeps the people.** They stay in the team; taking someone out is a separate step.
- **Disconnecting it yourself** ends the token; Claude makes a new one when you use it again. Leaving the team is what stops it.
- **A DPA tick once.** For a company that holds customer data the owner ticks it at the confirm; it counts for everyone who comes in, until it runs out like any tick (180 days) or the switch is turned on again. Then each person is asked by a link, or the owner confirms again.

## Left

- A public client: whoever steals an unused assertion in its 45 seconds could use it. Claude can sign its requests (`private_key_jwt`), but listing that also changes the client every ordinary Claude connection uses. A step of its own.
- Someone who leaves the Claude organisation but not the team here can still sign in with their mailbox. The docs say to remove them here too.
- Claude's "express admin setup" (one click instead of pasting) isn't built.
- A domain's proof is as fresh as our own checks of it, not asked at DNS on each call.

[claude]: https://claude.com/docs/connectors/building/enterprise-managed-auth
[mcp]: https://github.com/modelcontextprotocol/ext-auth/blob/main/specification/stable/enterprise-managed-authorization/2026-07-28/enterprise-managed-authorization.mdx
[jag]: https://www.ietf.org/archive/id/draft-ietf-oauth-identity-assertion-authz-grant-06.html
