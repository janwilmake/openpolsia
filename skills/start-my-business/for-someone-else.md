# For someone else

The founder (here: the maker) starts a business for another person: a client, a friend, someone they are meeting. They hand it over later. The person it's for needs no account until they take it.

## In the meeting

1. `createCompany` (method "idea") with the other person's idea, in their words. Then step 2 of SKILL.md as usual: name, slug, description, the live page with its sign-up form.
2. Give the live address on the spot (slug.openpolsia.app): it works for anyone, no account needed. A change they ask for: `deployApp`, show the preview address, `promoteApp` after their yes.
3. Skip the trial offer of step 2: payments and a domain are the new owner's (below).

## Not in the maker's name

What is set up in the maker's name stays theirs, and it blocks the handover. Leave it for the new owner:

- No live payments (`setupPayments`): Stripe verifies the maker in person. Test mode is fine: a test checkout shows how it will work.
- No domain bought here (the buy link of `checkDomain`): the maker would be its registrant and pay its renewals. Use the free address.
- Social accounts stay with whoever connected them: the new owner connects their own (`connectSocial`) after the handover.
- Never make an account, sign in or accept terms or a consent screen for them, and don't fill in their personal details: each person does that themselves.

## The handover

When the maker says so:

1. `members` action "invite" with the other person's email. We email them a link; they join signed in with Google as that email (7 days).
2. `members` action "transfer" with the same email. They accept on the emailed link, signed in (7 days). Nothing changes until they do. The answer says what moves; when it lists blockers, say them plainly.
3. The plan: on the maker's free plan the company moves at once (the free plan's limits). On the maker's Company plan it needs a free slot on the new owner's own Company plan first (the link sends them there).
4. The maker stays an admin to keep helping. To leave: `members` action "remove" with the maker's own email.

## After the handover

The new owner opens openpolsia.com, clicks Add to Claude, and asks their AI to switch to the company (`listCompanies`, `switchCompany`). Then, in their own name: live payments (`setupPayments`), their own domain (`setupDomain`, or `checkDomain` to buy one), their social accounts (`connectSocial`).

## The message to send

Fill it in and show the maker; they send it themselves:

> Hi [name], here is the page for [the idea]: [live address]. It already collects sign-ups. When you want it, I'll hand it over: you'll get an email from OpenPolsia, sign in with Google and accept. Then it's yours, and you add payments and your own domain in your own name.

## Limits

- The transfer waits while live payments are set up or a domain was bought here in the maker's name; then only support can disconnect or move them. Hand over first.
- Coming: set up payments and buy the domain in the client's name, so they move with the handover.
- Each step needs the other person's own Google account of that email.
- What the company's apps used until the handover is paid from the maker's wallet; from the next month, the new owner's.
