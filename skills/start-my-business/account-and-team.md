# The account, the team and moving things: the tools in detail

What the short tool descriptions leave out. The rules that keep the founder safe stay in each tool's own description too.

## Companies

- `listCompanies`: the founder's companies as their dashboard shows them: a company under another is inside that one's `companies`, not at the top. current is the company this chat works on (none in a chat without an MCP session while the founder has more than one); under is the slug of the company the founder put it under (`updateCompany` parent).
- `createCompany`: an MCP session works on the new company from then on; other chats keep theirs. Nothing runs by itself afterwards (no setup tasks, no routines): give it a name, slug and description (`updateCompany`) and put its website (apps/site/) with a sign-up form live first (SKILL.md), then work out the business with the founder.
- For someone else (a client, a friend): `createCompany` with parent (the founder's agency company) shows it under that one on the founder's own dashboard. When it is ready, `manageTeam` action "invite" with role "owner" and their email hands it over in one step: they accept, signed in, and the founder stays an admin (for-someone-else.md).
- `deleteCompany`: two calls, the second only after the founder's own yes in this chat to the list the first one gave.

## The team

- Roles: a member does the work (documents, apps and the live site with its checkout links, email, test payments, new secrets, proposing cards; apps' use counts against the company's wallet cap). An admin also has the settings, domains, social accounts, deciding cards and the team. The owner (one) also has the money (live payments, the wallet), deleting and handing over.
- Who invites whom: admins invite members; the owner invites admins too. Role member, unless the work is an admin's. `manageTeam role` changes member to admin and back (the owner only); `manageTeam revoke` withdraws an open invite, also an owner invite or a transfer to that person.
- `manageTeam invite`: we email them a link, and the answer has it too. Only that email can join with it, signed in with Google or a sign-in link we email to that address (7 days). Their own AI then finds the company with `listCompanies`.
- Before an invite: not told yet what this person should do? Ask the founder "What do you want them to do?" and wait for the answer; never make it up. why is that, in the founder's own words (the email shows it); "" when the founder doesn't want to say. task is one first message they can send to their own AI, written by you from why and what you know of the company, e.g. "Help me improve the texts on Acme's website. Start with the homepage." Show the founder both, say that this person will see the company's documents, email and app data, and invite on their word.
- Role "owner" on an invite (the owner only) is the handover in one step, e.g. for a company built for a client. To someone already in the team it is the same as `manageTeam transfer`. One handover is open at a time.
- `manageTeam transfer`: they accept on a link, signed in (7 days); the old owner stays as an admin. The wallet and live payments are each owner's own: the answer (of an owner invite too) says what moves. Live payments set up in the client's name (`setupPayments` with for) and domains bought with the client as registrant come along to them; ones in the founder's name block the handover.
- Someone in the team may pay for the company instead of the owner (when that is switched on): `manageTeam role` or `manageTeam invite` with billing true. `team` people shows who may (billing) and who pays (paidBy).
- Seats: `team` people's seats.max is how many people besides the owner the company can have now.
- `team activity`: each change made through an agent, a link or a page, kept a year. The owner and admins see everyone's, a member only their own.

## Moving to another company

`moveToCompany` moves one thing at a time to another company the founder owns. An app, its repo and its domains each move on their own; the answer says what stays behind and the exact next call. Nothing is lost: it is copied into the target and checked there, then the source's copy goes to the source's trash (7 days). A name the target already has is refused (an app or a repo: as gives it another name; a repo there with the same history counts as moved, and only the source's goes to its trash). Always `dryRun: true` first, then move on the founder's word.

- kind "domain" (name: example.com or app.example.com): the address keeps its certificate and DNS and serves the target's app from the next request, without downtime, so that app must serve there already (app: which one, default the app of the same name). It joins that app's addresses; its main address stays main. A domain bought here moves with every address on it, but not while the company's email or "*" runs on it (the answer says what to do instead). The same company as from and to, with app: one address to another app of the company.
- kind "app" (name: the app; the website is "site" and moves like any other): its versions (live, preview, rollback history), files, the documents of its folder, its data (Durable Objects, KV, D1, R2), secrets (copied, never shown), crons, sign-ups and analytics. Its data is read-only for the seconds of the copy. An app with own domains needs withDomains: true: they all move at the switch, and its main address stays main. Its users sign in again there; payments and email then run on the target company's setup. as: its name there, e.g. when the target has a "site" already, or as "site" to make it the target's website; with the same company as from and to, it only gets that name.
- kind "repo" (name: the repo): its whole history, every branch and tag, and its public flag; its page and clone address change to the target's.
- kind "phone" (name: one of the company's numbers, or "phone"): all its numbers with what is paid, the spend cap, recordings and paperwork, and the app that answers them with its data and its own domains. Calls keep working, nothing is charged twice. Not to a company that has a phone already: two phone accounts don't merge.

## The founder's account

- `account disconnect`: the assistant's access stops at once. Disconnecting this one (current) ends your own access: the founder has to connect again.
- `account token`: for a tool that can't sign in (OAuth) and only takes a fixed header, e.g. Genspark, Taskade, Vapi, Retell. The founder opens the link signed in and clicks Create; the page shows the server URL and the header "Authorization: Bearer <token>" once. The token works for a year, or until `account disconnect` revokes it.
- `account export`: their right of access and portability. One JSON file with the account, its sign-ins, connections and their tool-call log, the plan, invoices, the wallet, and every company they own (settings, domains, team, files list, apps, repos, documents, email metadata, cards, activity, ads, phone).
- `account delete`: suggest `account export` first. Nothing is deleted by the call: they open the emailed link signed in, type their email address and click Delete. blockers in the answer (a running ad campaign, a failed payment) stop it until cleared. It deletes every company they own for good (no 7 days to undo), takes them out of others' teams, ends the plan at the end of its paid period and refunds unused wallet credit; invoices are kept 7 years.
- The founder's invoices and card: `walletSettings billing` (Stripe's billing portal: invoices, the card, an old subscription still running). It is the founder's own billing, not the company's Stripe. Every answer also has their billing page at /billing on this site (card, auto-recharge, limits). Companies are free: there is no plan to subscribe to. Credit, the card and limits: `walletSettings topUp` (saveCard), `walletSettings autoRecharge`, `walletSettings limits`, and `wallet`.
- Who the founder is (`saveProfile about`, read with `whoami` founder: true): they can edit and delete it on their account page.

## Secrets (API keys)

- `uploadSecretLink`: the founder opens the link in a browser, signed in as the company's owner, and pastes the value. Or your shell sends it with the curl command in the answer (PUT), which reads the value from stdin (e.g. `printf %s "$OPENAI_API_KEY" | <curl>`), so it isn't in a command line or the shell's history. Once saved, apps that list the name in openpolsia.json get it as env.NAME (they restart with it), and `listSecrets` shows its new date.
- Levels: "company" (default), "app" with app (only that app can get it), or "account" (the owner's own, for every company they own; the owner only). The same name may be on several levels: the most specific wins (app > company > account). `manageSecret move` moves or copies one to another level later.
- names (up to 20) gives one link per name, and the request with which an old Cloudflare Worker running the move kit (npm i firmkit-move) sends its own secret values straight to them, server to server.
- For a third-party key (Stripe, OpenAI, ...) better make a new key at the provider for the app here, and revoke the old one after the switch.
