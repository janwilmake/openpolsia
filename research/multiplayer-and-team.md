# Multiplayer: members, agents, team chat, meetings, calendars and email

Research and design of 1 December 2026, from the code (`main` at `cb6003c`) and official documentation (sources below). The legal points are research notes, not legal advice. Step 1 is built; the next steps: [TODO.md](../TODO.md).

## Summary

- **Ownership is easy to change.** Company ownership is one column, `company.user_id`, and about 20 route checks repeat the same query. Most of the work is attribution inside the company's Durable Object (chat, cards, tasks and email have no author) and the AI prompts, which assume one "founder".
- **Better Auth already has what we need:** the organization plugin (members, invitations, teams, access control, custom roles per company) ships with our Better Auth 1.7.29, and its `mcp()` and `cimd()` plugins cover OAuth for outside agents such as Claude. Agent service accounts are not built in: we add them on top.
- **Build team chat on Durable Objects, don't embed a chat product.** WebSockets that sleep between messages, SQLite full-text search, files in R2: cost close to zero, and the AI is a full member. Matrix, Mattermost and the others can't run on Workers; Stream and Sendbird cost $349–399+ a month past their free tiers.
- **Buy video, build the notes.** Cloudflare RealtimeKit ($0.002 per participant-minute after 10,000 free; recording $0.01/min; transcription through Workers AI), Recall.ai ($0.50/h) for outside Zoom, Meet and Teams meetings. The summary, decisions, tasks and cards are ours.
- **Calendar and email: build the light parts.** Events, a subscribable feed per person, invites from the company domain, busy times from a calendar's secret link. Email per person through Resend inbound routing into an inbox in OpenPolsia; real IMAP mailboxes later, only on demand.
- **Multiplayer v1:** members with roles and invitations, every action attributed to a person or agent, approvals by permission, an audit log, the AI chat shared with names. Then team chat with the AI as a member. About 3–4 weeks.

## 1. What assumes one owner today

| Area | Where | What it assumes | Change |
|---|---|---|---|
| D1 schema | `company.user_id` (`src/types.ts`, migrations 0002/0003); `user_billing` per user, plan and credits per owner (`src/plan.ts`) | One owner who pays | Keep it as the billing owner; add members (Better Auth `member`). Members use the owner's plan and credits |
| Access checks | About 20 places: `src/worker.ts` (dashboard, delete, the proxy into the company DO for all `/api/companies/:id/*`, company lists), `src/domain-routes.ts`, `src/mail-domain-routes.ts`, `src/files.ts`, `src/domain-cloudflare.ts` | Session user is the owner | One `requireCompany(env, session, companyId, permission)`. Delete, billing, domains and Stripe onboarding stay owner-only |
| Git host | `src/repos-host.ts` | Only the owner clones or signs in | Membership plus `repo:read` / `repo:push` |
| Company DO | `x-company-user-id`, `x-user-email`, `x-user-name` headers; `chat_message` without author; `task` without assignee; `card` without `decided_by`; one `email` inbox; `/sse` to every dashboard | One human talks to the AI | Actor headers (id, kind, role, permissions); `author_id`/`author_kind`; `assignee_id`; `required_permission`, `assignee_id`, `decided_by`, `decided_via` on cards; `mailbox` on email; per-member filtering of live updates |
| Email from the founder | `isFromOwner` (`src/inbound-mail.ts`) | Mail from the owner's address is an instruction | `isFromMember`: same DMARC check, run with that member's permissions |
| Prompts | "founder" appears 200+ times across `llm-operator.ts`, `cards.ts`, `stripe-tools.ts`, `company-do.ts` | One person, 15 minutes a day | "The person you're talking to (name, role)"; approvals go to someone who may approve that |
| Notifications | Owner email through a join on the user | One recipient | The members holding the matching permission |
| Platform admin | `src/admin.ts`: passkey, device-login tokens, `admin_audit` | Staff, not company roles | Keep separate; reuse its patterns for attribution, device login and audit |

Effort for members: M (1–2 weeks), mostly the access helper, the author columns and rewording the prompts.

## 2. Identity and permissions

**Built: step 1 (7 Dec 2026).** Code: `src/platform/members.ts` (roles, the matrix, transfer), `src/mcp/mcp-members.ts` (the `members` tool, the invite and transfer pages), migration 0072.

- **Tables, not the organization plugin.** The owner stays `company.user_id` (the plan's slot, billing, the wallet and live payments all key on it); `company_member` holds admins and members. The plugin would have meant a second copy of every company (organization, member, invitation), a backfill and `activeOrganizationId` in sessions we don't use (one MCP grant reaches all of a user's companies). One `roleOf` query on every request does the check; roles are never cached.
- **Roles.** Member: the work (documents, apps deploy/test/live/rollback, repos, files, mail, cards proposed, Stripe test mode and live reads, new secrets added by link, the trash; said plainly in the terms and /docs: members change the live site and apps, checkout links included, and the apps' use spends the owner's wallet up to the company's cap). Not for members: replacing an existing secret, and the live code of an app the owner let move live money on its own (a live Stripe rule: owner only). Admin: also settings and people (name, slug, domains, email domains, secrets deleted or replaced, social accounts, routine triggers, deciding cards, restoring an app's database, deleting repos and sign-ups, revoking an app's live Stripe rule, inviting and removing members). Any card on the live Stripe account (a live request, verification, an app's live rule, live branding) is approved only by the owner. Owner: money and the company itself (live Stripe writes, allowing an app's live rule, setting up live payments, the plan, billing, the wallet, buying domains, deleting, admins, transfer). A tool missing from the matrix needs the owner; a check keeps every tool in it.
- **Invites.** By email, 7 days, only that email can accept (signed in with Google or a sign-in link emailed to it); free seats, at most 10 people besides the owner (members and open invites), 20 invites a day per company. An invite dies when its inviter stops being an admin.
- **Removal.** Takes effect on the next request (sessions fall back to another company). Social accounts the person connected are disconnected (a personal account stays with its person); colleagues' (inviteSocial) stay. Their routine triggers stop (firing checks for an admin).
- **Transfer (the agency handover).** The owner proposes someone already in the team; that person accepts signed in (7 days). The company takes the new owner's plan: a company on the old owner's paid plan moves only into a free slot of the new owner's (no pause; the page sends them to billing first), any other company moves at once. The old owner stays as an admin. Wallet: the usage so far is booked to the old owner and their hold released; the rest of that month runs on the included amount; from the next month the new owner's wallet (default cap). Live payments never move (Stripe verified the old owner): a transfer waits while they are set up (support disconnects first); an unfinished onboarding is dropped so the new owner verifies in their own name; test mode stays. Domains bought here wait too (registrant and renewal card are the buyer's; a registrar transfer; the Registrar's sandbox doesn't count). Both checks are in the move's own UPDATE, and fail closed. The old owner's open live Stripe cards are rejected (the new owner asks again). A follow-up step that fails is tried twice, then raises the ops alert. The company's saved details (the registrant contact, usually the old owner's own) are cleared; only the owner sees or sets them. Domains connected to the company, email, apps, documents, repos, files and cards are the company's: nothing moves.
- **Owner invite (the handover in one step, 8 Dec 2026).** `members invite` with role "owner" (the owner only): an emailed invite (7 days, the same email rules as any invite) that, accepted, makes them the owner and the inviter an admin in the same batch as a transfer (members.ts handOver: blockers, plan slot, identity, Stripe onboarding, domains; then the DO, wallet and emails). Someone in the team already: it is a transfer. One handover (owner invite or transfer) open per company; revoke or cancelTransfer withdraws it. The email and the page say what moves.
- **Attribution.** The call log's grant is one person's; the company's log names the person when it isn't the owner ("An outside agent (MCP) of bob@…"), and every team change ("… invited …", "… joined …", "… handed the company over to …"). The full Activity log is step 2.

**Built: step 2 (8 Dec 2026).** Code: `src/platform/audit.ts`, migration 0085, the members tool's action `activity`. `company_audit` holds one row per change: every MCP tool call on a company that isn't a read (refused ones too, as not ok; reads stay in `mcp_call`, 30 days), uploads, secrets pasted and social accounts connected on their links, cards decided on a confirm link or a colleague's link, invites and handovers accepted, and changes on the company's pages (`/api/company/<id>/…`, not GET). Each row: who (user id and their email then; a colleague by name), through what (the connection's client, "link" or "page"), the action, the arguments (short, secrets masked). Kept a year, deleted with the company. `members activity`: the owner and admins see everyone's (or one person's, by email), a member only their own. Cards carry `proposed_by` (the email of the person whose call made it: AsyncLocalStorage in the company DO, so two calls at once never mix up; NULL for apps, scheduled runs and the platform) and `decided_by`/`decided_via` (mcp, link, colleague link); pendingApprovals says "proposed by …". The MCP instructions already say who is talking (step 1). Not done: task assignees (the AI's tasks are gone since the MCP-only move) and chat authors (no company chat; team chat is step 4).

**Built: step 3 (8 Dec 2026), the conservative defaults.** `cardApprover` (`src/mcp/mcp-apps.ts`) is each card's `required_permission`, computed from its action (it can't drift): the owner approves or edits money and the live Stripe account (a live request, verification, an app's live rule, live branding, an ad campaign); an admin or the owner everything else (posts, email replies, decisions, the newsletter, restores, clone links); an admin may reject any card; members propose, they don't decide. pendingApprovals shows `approver` and tells an admin's or member's agent which go to the owner. `isFromMember` (`inbound-mail.ts memberSender`): a colleague's email that passes the owner's strict DMARC check is stored as `member` mail: no reply waits, not a contact, no routine, still untrusted text for the AI. Tainted runs don't apply any more (no company AI runs since the MCP-only move). Left to Jan (TODO.md): admins up to a per-member money limit (now none), members deciding posts and replies (now admins), a colleague's email as an instruction (now not).

**Better Auth.** The organization plugin gives roles (`owner`, `admin`, `member`), invitations (48 h default, a `sendInvitationEmail` hook we send through Resend), teams, access control (`createAccessControl`, `newRole`), dynamic custom roles per company (a user can't grant permissions they don't hold), and before/after hooks on every member, invitation and role change (audit and blocking). Set the membership and invitation limits lower than the default 100. The `@better-auth/api-key` plugin (not installed) gives keys owned by an organization with permissions, expiry and rate limits. `mcp()` plus `cimd()` provide an OAuth 2.1 server for MCP clients (Client ID Metadata Documents, PKCE, resource indicators, protected-resource metadata). The SSO plugin (SAML, OIDC) is for later. Service accounts are not built in.

**How it fits.** One `organization` per company with the same id, the owner backfilled as `member(role=owner)`. Use the plugin for tables and invitations, but check rights in our own `can(userId, companyId, perm)` (one D1 query replacing today's ownership query), not through `activeOrganizationId`. Pitfalls: `session.cookieCache` is 5 minutes, so never cache roles in the session; the Better Auth CLI can't reach D1, so write migrations by hand as now.

**Roles**

| Permission | owner | admin | member | guest / freelancer | customer | agent |
|---|---|---|---|---|---|---|
| Company update / delete / transfer, billing | all | update | – | – | – | – |
| Members: invite / remove / set role | all | all except owner | invite guests (card) | – | – | propose only (card) |
| Apps: read / preview / promote live / rollback | all | all | read, preview | given apps, preview | – | per scope; live only through a card |
| Payments: read / test / approve live / refund | all | all up to a limit | read | – | – | test only; live through a card |
| Mail: shared / send as shared / own mailbox | all | all | all | own mailbox | – | drafts become cards |
| Secrets: use by name / set / delete (nobody reads values) | all | all | use | – | – | use by name, per secret |
| Cards: post / email reply / money / decision | all | all, money up to a limit | post, email reply | assigned cards | – | never decides |
| Chat: channels / DMs / private | all | all | all | invited channels | one shared channel | channels it is in |
| Meetings: start / record | all | all | all | join | join | notetaker only |
| Audit log | all | all | own actions | – | – | – |

Customers are not company members: they are outside people in one shared channel (like Slack Connect), signed in by magic link, without tools; the AI treats their text as untrusted. An app's own end users stay in the app's own login.

Money cards carry a `required_permission`; admins get a per-member limit (for example €500); above the owner's threshold a second approver later. Approval by email follows the same rule (a DMARC-verified member holding the permission).

**Agent identities.** An agent is a user of kind `agent` (no login, placeholder email) with a member row of role `agent`, a stored scope, `created_by` and `approved_by`.
- Creation: `createAgent(name, scopes)` by a person or an agent. The scope must be a subset of the creator's rights and must not include the hard-coded list agents can never hold (`members:set_role`, access control, billing, `payments:approve_live`, `secrets:set`, company delete or transfer). It becomes a "New agent" card for an owner or admin saying exactly what the agent can do. An agent can't approve its own card or one it created.
- Inviting people: `inviteMember(email, role=guest, channels, apps)` makes a card; the invitation goes out only after approval. Limits: 3 agent-proposed invitations a day, 10 pending per company.
- Tokens: keys owned by the company, stored hashed, expiring (1 hour to 30 days), rate-limited, revoked when the creator loses the right or leaves.
- Outside agents (Claude, Cursor) over MCP: the company's MCP endpoint behind Better Auth `mcp()` and `cimd()`; on consent the user picks a company and a preset (read or work, never admin); the token's rights are the minimum of the user's role and the preset; removing the member kills it. `workers-oauth-provider` is the fallback.
- Audit: a `company_audit` table in D1 (`at, company_id, actor_kind (user|agent|support|system|mcp), actor_id, on_behalf_of, action, target, detail, ip`) for every write, card decision, member change, token and live Stripe call, shown as an "Activity" list.

**Security pitfalls**

| Risk | Mitigation |
|---|---|
| An agent escalates its rights (creates a stronger agent or invitation, approves its own card) | Scope ⊆ creator's, the hard ceiling list, the approver is a human who is neither the creator nor the agent; role changes need a fresh passkey check |
| An agent sends mail as a person, which then counts as that person's instruction | Agents never send from a person's address; every member address is in `ownAddresses()` so internal mail never counts as an instruction |
| Prompt injection through chat from guests, customers or pasted email | Track who wrote each piece of context: an AI run gets the lowest rights of everyone whose text is in it; customer or guest text makes a "tainted" run that can only propose cards |
| Invitation spam or phishing through our domain | Pending and daily limits, our own template only (no free text from agents), a report link |
| A removed member keeps access | Check roles in D1 on every request; delete sessions, revoke keys and MCP tokens |
| The last owner leaves | Blocked; transfer ownership first (Stripe Connect stays in the owner's name) |

## 3. Team chat

**Build on Durable Objects:** one `ChatDO` per company (separate from the company DO so AI runs don't block messages); channel as a column; one DO per channel only for very large or customer-facing channels.
- WebSockets that sleep between messages (`ctx.acceptWebSocket` with tags, automatic ping replies, no duration billed while asleep); clients reconnect after deploys.
- SQLite (up to 10 GB): `channel`, `channel_member`, `message (thread_id, author_id, author_kind, body, tool_call, card_id)`, `reaction`, `read_state`.
- Search with FTS5; Vectorize for "ask the history" later.
- Files in R2.
- Notifications: an email digest of unread mentions first (hourly or daily, through Resend); Web Push with VAPID through a Workers-compatible library (`@pushforge/builder`) later; on iOS only after adding the web app to the Home Screen (iOS 16.4+).
- Cost: incoming WebSocket messages billed 20:1 as requests ($0.15 per million after 1M): fractions of a cent per small team per month.

**The AI as a full member.** Agents are channel members; an @mention or a DM to an agent starts a run whose context is the thread and whose rights are the lowest of the people in it and the agent. Tool calls show as collapsible lines ("deployed site to preview"). Cards become messages: a `#needs-you` channel plus the card inline in the thread where it came up, with buttons that respect `required_permission`. The AI doesn't read channels or DMs it isn't a member of.

**Embedding instead (compared):** Matrix/Element (AGPL, Python + Postgres), Mattermost (AGPL/MIT, Go + Postgres), Rocket.Chat (MIT, Meteor), Zulip (Apache, Python + Postgres; good thread model to copy), Campfire (MIT, Rails + SQLite; a UI reference) don't run on Workers. Stream Chat (free to 1k MAU, $399/mo at 10k), Sendbird ($349/mo from 5k MAU) and Liveblocks (better for comments on documents) are SaaS with per-user costs and data at a third party. Build: M for v1 (channels, threads, DMs, mentions, the AI member, search, files, digest: about 1.5–2 weeks); push notifications and mobile polish +S.

**Slack and Teams bridge (route B, later).** Don't mirror channels: since 29 May 2025, apps not in the Slack Marketplace get `conversations.history`/`replies` at 1 request a minute, 15 messages each, and Slack's API terms (10 Oct 2025) forbid training LLMs on API data and persistent indexes of real-time search data. Instead, a Slack app that brings the OpenPolsia agent into Slack (mentions and DMs through the Events API, cards with Block Kit buttons, nothing kept beyond the thread). Teams: a bot plus Graph change notifications. Effort M, impact 2–3.

## 4. Meetings

| | Cloudflare RealtimeKit | Daily | LiveKit Cloud | Whereby Embedded |
|---|---|---|---|---|
| Video per participant-minute | $0.002 (audio $0.0005), 10k free a month | $0.004, 10k free | $50/mo incl. 150k, then $0.0005 | $10.99/mo incl. 2k, then $0.0042 |
| Recording per minute | $0.010 (100 free), straight to our R2 | $0.0135 + storage | $0.02 | $0.01 |
| Transcription | Workers AI: Whisper v3 Turbo $0.0005/min (no speaker separation, unverified); Nova-3 $0.0052 with speaker separation | $0.0043–0.0059 | $0.0048 | from $0.0065 |
| Fit | Same account and billing; webhooks for recordings, transcripts and summaries; presets as roles | Mature | Best for voice agents | Simplest embed |

- Example: a 30-minute meeting with 4 people after the free minutes: video $0.24, recording $0.30, transcript $0.16, under $1. Without recording, about $0.02.
- RealtimeKit's post-meeting transcription went GA on 8 June 2026; whether the whole product is GA is unverified. Cloudflare keeps transcripts 7 days, so we copy them into the company.
- Notetaker (build, S–M): on the transcript webhook, store it as a document, then a summary pass: summary, decisions, tasks (assignees matched to members), issues, CRM notes for outside participants, and cards for anything that sends or spends; posted in the meeting's channel or thread.
- Outside meetings: Recall.ai ($0.50/h + $0.15/h transcription, 5 hours free). Since 2 March 2026 Zoom requires bots in meetings hosted by others to use OBF, ZAK or RTMS tokens; an OBF bot stays only while its verified owner is in the meeting (fine for "my own meetings"). Alternatives: MeetingBaaS, Attendee (open source).
- Consent and law, designed to the strictest rule (everyone opts in):
  - Germany, §201 StGB: recording non-public spoken words without authorization, up to 3 years.
  - US all-party-consent states: CA, FL, IL, MD, MA, MT, NH, PA, WA, plus partial rules in NV, CT, DE, OR, MI.
  - GDPR at work: consent is rarely freely given, so Art. 6(1)(f) with a balancing test; Luxembourg's CNPD: a vote can't replace each person's consent; delete recordings once the minutes are approved.
  - EU AI Act Art. 50 (from 2 Aug 2026): the notetaker says it's an AI. Emotion recognition at work is banned (Art. 5(1)(f)): no sentiment or engagement scores per person.
  - Build: recording off by default; each participant clicks "I agree" first (decliners are muted from the recording, or recording doesn't start); a recording indicator and AI notice; the notetaker announces itself; video deleted after 30 days or once the summary is approved; transcripts follow company retention; no talk-time ranking.

## 5. Calendars

| Piece | How | Effort |
|---|---|---|
| Calendar per member and per company | Events in the company DO or a `CalendarDO`; meetings link to RealtimeKit rooms | S |
| ICS feed per member (secret URL) | Read-only subscription in Google, Apple and Outlook | S |
| Invites from the company domain (iMIP, RFC 6047) | `METHOD:REQUEST` through Resend from `name@domain`; replies read by the existing inbound mail; booking pages already on the roadmap | S–M |
| Busy times from outside calendars | The member pastes a calendar's secret iCal link and we poll it (Workspace admins can hide Google's secret address) | S |
| Google Calendar OAuth (optional) | Calendar scopes are sensitive, not restricted: brand verification and a demo video, about 10 days, no annual security assessment (CASA). Don't ask for Gmail read scopes (restricted, CASA yearly) | M + 10 days |
| Microsoft Graph calendar | Publisher verification (free); otherwise only an admin can consent | M |
| A CalDAV server (two-way sync from phones) | No mature JS server; Stalwart offers CalDAV if we ever host mail | L; skip |

Cal.com (AGPL, or $12–28 per user a month) isn't worth buying: bookings are a core path to revenue and the pieces are small.

## 6. Email per person and shared inboxes

Today: one address per company on `openpolsia.com`, plus one on the company's own domain (`mail-domain.ts`), with receiving on the own domain only when it has no MX records (a company on Google Workspace keeps its own mail). Resend inbound accepts any address on a receiving domain, so per-person addresses are routing.

| Option | IMAP / phone apps | Cost | Effort | Fit |
|---|---|---|---|---|
| A. Resend inbound per address, inbox in OpenPolsia (personal + shared, optional forward) | No (web and PWA) | Counts toward the Resend quota (Pro $20 per 50k) | M | v1 |
| B. Resend Inboxes (threads, labels, drafts) | No (API, CLI, MCP) | 3 free, then $1/inbox/mo | S–M | A buy option; check terms for many companies |
| C. Migadu | Yes | Per account, unlimited mailboxes ($9–99/mo), daily send caps; API in beta | M | Check terms and caps |
| D. Zoho Mail API | Yes | $1–4/user/mo | M | Workable; another vendor |
| E. Stalwart, self-hosted (JMAP, IMAP, CalDAV, CardDAV) | Yes | A server to run | L | One box for mail and calendars |
| F. Fastmail | Yes | €5–9/user | — | No provisioning API |

Shared inboxes (`hello@`, `support@`, `billing@`) are the existing company inbox plus an assignee (a person or an agent), a "someone is replying" lock, and AI drafts as reply cards assigned to the right member. A customer-success agent gets `support@`, never a personal address.

## 7. Employment and privacy

Principle: **the AI reads only where it's invited.** Agents are members of channels and inboxes like people. DMs between humans and private channels without an agent are never read by the AI, and not by admins either (no "export all DMs"). A "What the AI sees" page lists each agent's access.

| Topic | Rule | Design consequence |
|---|---|---|
| GDPR, employee data | Art. 6(1)(f) with a balancing test; Art. 88 lets member states set employee rules; a DPIA (Art. 35) is likely for systematic monitoring | Ship a DPIA template and an employee privacy notice with the team feature; we're processor, covered by the DPA |
| NL works council (WOR art. 27(1)(l)) | Consent needed for systems suitable for monitoring presence, behaviour or performance, whatever the intent | Chat, meetings and an audit log qualify: provide a template works-council request and settings that limit monitoring (no per-person activity reports) |
| DE works council (BetrVG §87(1) Nr. 6) | Co-determination for devices objectively suitable for monitoring (Federal Labour Court, 2022, on Office 365) | Same; the GDD "KI-Protokoll" has model text to adapt |
| AI Act, high-risk at work | Annex III 4(b): AI that allocates tasks by behaviour or traits, or monitors and evaluates performance, is high-risk; since the Digital Omnibus these obligations apply from 2 Dec 2027; Art. 26(7): inform workers' representatives first | The AI never scores, ranks or evaluates people; tasks are assigned by declared role or skill, or by a human; no sentiment analysis. This keeps OpenPolsia out of high-risk |
| Transparency | Art. 50: the AI says it's an AI | An "AI" badge on agents' messages and invites; the notetaker announces itself |
| Retention | Collect as little as possible | Per channel: forever, 1 year or 90 days; recordings 30 days; transcripts follow the channel; audit log 1 year |
| Export | Ownership promise (POSITIONING.md) | Company export (channels as JSON, mail as mbox, ICS, transcripts, audit CSV); personal export for access requests; a member who leaves becomes "former member" on messages unless the law requires otherwise |

## 8. Phased plan

S = up to 3 days, M = 1–2 weeks, L = 3 weeks or more; impact 1–5; ordered by impact against effort.

| # | Step | Effort | Impact | Buy / build |
|---|---|---|---|---|
| 1 | Members, roles, invitations (organization plugin, `requireCompany` replacing the ~20 owner checks, ownership transfer, member list) | M | 5 | Build on Better Auth |
| 2 | Attribution and audit (authors, assignees, `required_permission`/`decided_by`, `company_audit` and an Activity view, prompts say who's talking) | S–M | 5 | Build |
| 3 | Approval permissions (money cards for owners and admins with limits; `isFromMember`; tainted runs) | S | 4 | Build |
| 4 | Team chat v1 (ChatDO, channels, threads, DMs, mentions, the AI member, cards in chat, search, files, email digest) | M | 5 | Build |
| 5 | Guests and freelancers (a scoped role) + agent-proposed invitations as cards | S | 4 | Build |
| 6 | Agent identities (service accounts, scope ⊆ creator's, approval card, company keys, revocation) | M | 4 | Build (+ api-key plugin) |
| 7 | Per-person addresses and shared inboxes (Resend routing, assignees, reply lock) | M | 4 | Build on Resend |
| 8 | Calendar (events, ICS feeds, invites, secret-link busy times) = the booking item | M | 4 | Build |
| 9 | Meetings (RealtimeKit rooms, opt-in recording, transcript → summary, decisions, tasks, cards) | M | 4 | Buy video, build the notes |
| 10 | MCP for outside agents (`mcp()` + `cimd()`, consent with presets) | M | 4 (builders) | Build on Better Auth |
| 11 | Web Push and the iOS Home Screen web app | S | 3 | Build |
| 12 | Recall.ai for outside meetings | S | 3 | Buy |
| 13 | Customer shared channels (magic link, untrusted) | S–M | 3 | Build |
| 14 | Privacy kit (DPIA, works-council template, "What the AI sees", retention, export) | S | 3 (5 for EU B2B) | Build |
| 15 | Slack app (the agent in Slack, cards with buttons) | M | 2–3 | Build |
| 16 | Google and Microsoft calendar OAuth | M + verification | 3 | Build |
| 17 | IMAP mailboxes (Migadu or Stalwart) | L | 2–3 | Buy or host |
| 18 | SAML/OIDC single sign-on | S–M | 1–2 now | When a customer asks |

**Multiplayer v1 = steps 1–3 (about 2 weeks), then step 4 (about 2 weeks).** People join by invitation as admin, member or guest; everyone sees the same dashboard and AI chat with names on messages; cards go to people and are decided by permission (money: owners and admins only); everything is in an audit log; then channels, threads and DMs with the AI as a member.

**Open decisions:** seats (free members up to N on a paid company, then a price per seat; billing stays with the owner); the 15-minutes-a-day principle becomes a "Needs you" inbox per person (each card to whoever can decide it, the owner sees all); customers always outside the company (recommended).

## Sources

- Code: `src/auth.ts`, `src/types.ts`, `src/worker.ts`, `src/company-do.ts`, `src/cards.ts`, `src/inbound-mail.ts`, `src/mail-domain.ts`, `src/repos-host.ts`, `src/admin.ts`, `src/plan.ts`, `src/secrets.ts`, `src/stripe-tools.ts`, migrations 0001, 0002, 0011, 0025, `node_modules/better-auth/dist/plugins/organization` (v1.7.29).
- Better Auth: [organization](https://www.better-auth.com/docs/plugins/organization), [api-key](https://www.better-auth.com/docs/plugins/api-key), [mcp](https://www.better-auth.com/docs/plugins/mcp), [sso](https://www.better-auth.com/docs/plugins/sso), [admin](https://www.better-auth.com/docs/plugins/admin), [database](https://better-auth.com/docs/concepts/database.md), [releases](https://github.com/better-auth/better-auth/releases). [MCP authorization spec](https://modelcontextprotocol.io/specification/latest/basic/authorization). Cloudflare: [workers-oauth-provider](https://github.com/cloudflare/workers-oauth-provider), [remote MCP server](https://developers.cloudflare.com/agents/guides/remote-mcp-server/).
- Durable Objects and Workers: [WebSockets](https://developers.cloudflare.com/durable-objects/best-practices/websockets/), [limits](https://developers.cloudflare.com/durable-objects/platform/limits/), [SQLite storage](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/), [pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/), [chat agents](https://developers.cloudflare.com/agents/api-reference/chat-agents/), [Vectorize pricing](https://developers.cloudflare.com/vectorize/platform/pricing/), [PartyKit](https://github.com/cloudflare/partykit).
- Chat products: [Element](https://element.io/pricing), [Element AGPL](https://element.io/blog/element-to-adopt-agplv3/), [Mattermost](https://mattermost.com/pricing/), [Rocket.Chat](https://www.rocket.chat/pricing), [Zulip](https://zulip.com/plans/), [Stream](https://getstream.io/chat/pricing/), [Sendbird](https://sendbird.com/pricing/chat), [Liveblocks](https://liveblocks.io/pricing), [Campfire](https://github.com/basecamp/once-campfire).
- Slack, Teams, push: [Slack rate limits](https://docs.slack.dev/changelog/2025/05/29/rate-limit-changes-for-non-marketplace-apps), [Slack API terms](https://slack.com/terms-of-service/api), [Slack MCP](https://docs.slack.dev/changelog/2026/02/17/slack-mcp), [Graph subscriptions](https://learn.microsoft.com/en-us/graph/api/resources/subscription), [Web Push on iOS](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/), [pushforge](https://github.com/draphy/pushforge).
- Meetings: [RealtimeKit pricing](https://developers.cloudflare.com/realtime/realtimekit/pricing/), [webhooks](https://developers.cloudflare.com/realtime/realtimekit/webhooks/), [AI](https://developers.cloudflare.com/realtime/realtimekit/ai/), [presets](https://developers.cloudflare.com/realtime/realtimekit/concepts/preset/), [transcription GA](https://developers.cloudflare.com/changelog/post/2026-06-08-realtimekit-post-meeting-transcription-ga/), [Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/), [Nova-3](https://developers.cloudflare.com/workers-ai/models/nova-3/), [Daily](https://www.daily.co/pricing/video-sdk/), [LiveKit](https://livekit.com/pricing), [Whereby](https://whereby.com/information/embedded/pricing), [Recall.ai](https://www.recall.ai/pricing), [MeetingBaaS](https://www.meetingbaas.com/en/pricing), [Attendee](https://github.com/attendee-labs/attendee), [Deepgram](https://deepgram.com/pricing), [Zoom OBF](https://developers.zoom.us/docs/meeting-sdk/obf-faq/).
- Law: [§201 StGB](https://www.gesetze-im-internet.de/stgb/__201.html), [GDD KI-Protokoll](https://www.gdd.de/wp-content/uploads/2026/06/KI-Protokoll_Version_1_2_2026-06-09.pdf), [BAG 2022 on Office 365](https://www.hensche.de/bag-beschluss-vom-08.03.2022-1-abr-20-21-zustaendigkeit-des-gesamtbetriebsrats-bei-unternehmenseinheitlicher-nutzung-von-microsoft-office-365.html), [CNPD on recording meetings](https://cnpd.public.lu/fr/dossiers-thematiques/enregistrement-sonore-reunions.html), AI Act [Art. 50](https://artificialintelligenceact.eu/article/50/), [Art. 26](https://artificialintelligenceact.eu/article/26/), [Annex III](https://artificialintelligenceact.eu/annex/3/), [Art. 5](https://artificialintelligenceact.eu/article/5/), [Digital Omnibus (White & Case)](https://www.whitecase.com/insight-alert/eu-agrees-digital-omnibus-deal-simplify-ai-rules), [Lewis Silkin](https://lewissilkin.com/insights/2026/07/09/council-of-the-eu-gives-ai-omnibus-final-green-light-102nbb1), [US recording laws](https://www.justia.com/50-state-surveys/recording-phone-calls-and-conversations/), [Dutch works council and privacy](https://www.dirkzwager.nl/kennis/artikelen/instemmingsrecht-van-de-or-volgens-het-or-privacyboekje-van-de-ap).
- Email: [Resend receiving](https://resend.com/docs/dashboard/receiving/introduction), [Resend Inboxes](https://resend.com/blog/announcing-inboxes), [Resend pricing](https://resend.com/pricing), [Cloudflare Email Service pricing](https://developers.cloudflare.com/email-service/platform/pricing/), [Migadu pricing](https://www.migadu.com/pricing/), [Migadu API](https://migadu.com/api/), [Fastmail](https://www.fastmail.com/pricing/), [Zoho](https://www.zoho.com/mail/help/api/post-add-user-to-org.html), [Stalwart](https://github.com/stalwartlabs/stalwart).
- Calendar: [Google sensitive scopes](https://developers.google.com/identity/protocols/oauth2/production-readiness/sensitive-scope-verification), [Gmail scopes](https://developers.google.com/workspace/gmail/api/auth/scopes), [Google secret iCal address](https://support.google.com/calendar/answer/37648), [Microsoft publisher verification](https://learn.microsoft.com/en-us/entra/identity-platform/publisher-verification-overview), [RFC 6047](https://datatracker.ietf.org/doc/html/rfc6047), [RFC 4791](https://datatracker.ietf.org/doc/html/rfc4791), [Cal.com](https://cal.com/pricing).

Not verified: whether RealtimeKit as a whole is GA, whether Whisper on Workers AI separates speakers, Mattermost's per-seat price, whether Migadu's terms allow reselling, the full list of US all-party-consent states.
