# For someone else

The founder (here: the maker) starts a business for another person: a client, a friend, someone they are meeting. They hand it over later. The person it's for needs no account until they take it.

## In the meeting

1. `createCompany` (method "idea") with the other person's idea, in their words. The maker works for clients from a company of their own (an agency): also `parent` with that company's slug, so the new one shows under it on their dashboard (only they see that; `updateCompany` `parent` moves it later). Then step 2 of SKILL.md as usual: name, slug, description, the live page with its sign-up form.
2. Give the live address on the spot (slug.openpolsia.app): it works for anyone, no account needed. A change they ask for: `deployApp`, show the preview address, `promoteApp` after their yes.
3. Skip the trial offer of step 2 unless the maker wants payments or a domain now: then in the other person's name (below).

## Not in the maker's name

What is set up in the maker's name stays theirs, and it blocks the handover. Live payments and a domain go in the other person's name, or wait for them:

- Live payments: never `setupPayments` without `for` (Stripe would verify the maker in person). With the maker's yes: first `manageTeam` action "invite" with the other person's email (as member, or as owner if the maker wants to hand it over now; exactly their Google account's, Gmail with its dots, an address they read outside OpenPolsia: not a company address here). Then `setupPayments` with `for` {email, name}: after the maker approves the card, we email them Stripe's verification; the account and payouts are theirs, the maker never sees their details, and they move with the handover. Until then the maker runs the shop (prices, refunds, checkout). Test mode is fine meanwhile.
- A domain bought here (the buy link of `domainStatus price`): on the page, under "Whose name is the domain in?", choose "The client's" and fill in their details and their own email (they click our link before the maker can pay, and the registrar's after it). It moves with the handover; their card pays the renewals from then on. In the maker's name it blocks: a company without details of its own has the maker's (`whoami` tells the owner). Or use the free address.
- No "first post" about it from the maker's own accounts, also when `nextStep` is "social": the new owner posts it from theirs after the handover. Accounts the maker did connect stop there unless they stay an admin.
- Never make an account, sign in or accept terms or a consent screen for them, and never fill in Stripe's form for them: each person does that themselves. A domain's registrant details: only the ones they gave for it.

## The handover

When the maker says so: `manageTeam` action "invite" with role "owner" and the other person's email. One step:

1. The maker confirms the answer's link with their passkey. Then we email them a link (7 days). They sign in with Google as that email and accept: they own the company at once. Nothing changes until they accept.
2. The answer says what moves (live payments, domains) and who pays from then on; the email and the page say it to them too. When it lists blockers, say them plainly.
3. Companies are free: it moves at once. The new owner needs no card to accept and pays for what it uses from then on. Until they add a card, what needs one pauses (the phone, email on its domain, apps that need a card; the page and the email name what); a phone number and email on its domain are removed after 14 days without one.
4. One handover at a time. `manageTeam` action "revoke" with their email withdraws it. Someone already in the team: the same call makes it a transfer; they accept the same way.
5. The maker stays as an admin only when the new owner ticks it on that page (ask them before they accept); else they leave the team at once. To leave later: `manageTeam` action "remove" with their own email.

## After the handover

The page after accepting leads the new owner to their own AI (Claude, ChatGPT or another): connect it, then send the message it shows. Later: openpolsia.com, Add to Claude, and ask their AI to work on the company (with more than one company, the AI passes its id from `listCompanies` as `company` to every call). A domain that came along: they add a card on the billing page before its next renewal. Not set up yet, in their own name: live payments (`setupPayments`), their own domain (`setupDomain`, or `buyDomain` to buy one), their social accounts (`connectSocial`).

## The message to send

Fill it in and show the maker; they send it themselves:

> Hi [name], here is the page for [the idea]: [live address]. It already collects sign-ups. When you want it, I'll hand it over: you'll get an email from OpenPolsia, sign in (with Google, or a link by email) and accept. Then it's yours. Payments and the domain are (or will be) in your own name.

## Limits

- The handover waits while live payments are set up or a domain was bought here in the maker's name; then only support can disconnect or move them. In the other person's name they move, but only to an account of exactly that email.
- Each step needs the other person signed in as that email: with Google, or a sign-in link the invite page emails to it.
- What the company's apps used until the handover is paid from the maker's wallet; from the next month, the new owner's.
