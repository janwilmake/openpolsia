# Legal pages

Four pages on the website: /terms, /privacy, /refunds and /imprint (contact and legal notice), filled in from the company's facts. These are templates, not legal advice: say so to the founder once, in one line, and suggest a lawyer or their country's business desk checks them before real sales. Never invent a fact (an address, a register number, a VAT number, a promise): what you don't know stays a visible [CONFIRM: ...] and blocks going live.

## 1. The facts

Read the company's FIRM.md (`readFile`) and the website's files. Then ask the founder for what is missing, in one message:

- Legal name and form (sole trader, BV, GmbH, Ltd ...), the people who run it (for a company), the geographic address (no PO box), email and phone or another fast contact.
- Trade register and number (KvK, Handelsregister ...) and VAT number, or why there is none (e.g. a small-business VAT scheme).
- Who buys: consumers, businesses or both. What: physical goods, digital content, a service, a subscription. Where: which countries.
- The refund policy they want (at least the legal minimum below), and the country whose law applies (normally theirs).

What you know already: hosting, visit counts and email go through OpenPolsia; payments through Stripe (`stripeStatus`), unless customers order and pay another way (local-orders.md): then say that way instead. Check the website's files for anything else that sends visitors' data elsewhere: fonts or scripts from other domains (fonts.googleapis.com, CDNs), embedded videos, maps, chat widgets, analytics tags. Prefer removing them (self-host the font); otherwise name each in the privacy page. Only say "no cookies" when the code sets none.

## 2. Build

- One page per template below, in the site's own style: apps/site/terms.html, privacy.html, refunds.html, imprint.html (served as /terms and so on). "Last updated: <date>" on each. Put `<!-- From a template, not legal advice. -->` at the top of each file.
- Footer links to all four on every page. Next to each buy button: "By buying you agree to the terms and the refund policy" with both links. On a Stripe payment link or Checkout Session, add the same line: custom_text: {submit: {message: "..."}} with both addresses.
- Sign-up forms: one line under the button: what the email is used for, and a link to /privacy.
- Selling online to EU consumers: a "Withdraw from contract here" link in the footer to /withdraw (since 19 June 2026, Directive (EU) 2023/2673; how strictly each country applies it varies). Two steps: a form (name, email, order, what to withdraw from), then a confirm button. In a worker app (a saved card with a monthly top-up or auto-recharge) it stores the request like the start-my-business skill's sign-up form; without one a mailto: link with the subject "Withdrawal". Each request gets an email the same day, confirming receipt: the app sends it itself ("email": true), or the founder answers; `sendMail` only reaches people who paid through Stripe or wrote to the company.
- `deployApp` "site", `testApp` each page, show the founder the preview with the list of [CONFIRM] items left. `promoteApp` only when none are left and the founder says yes.
- A live privacy page that names "W, Groningen" as the host: from 21 December 2026 that is Wilmake B.V. (for an account made on or after 16 December 2026 already now). Offer to change it, with both names before that date (the template's line); `promoteApp` with the founder's yes.
- No link to the EU's ODR platform: it closed on 20 July 2025.

## Terms

```text
Terms and conditions

1. Who we are
{Legal name} ({legal form}), {address}, {country}. {Register} {number}. VAT {VAT number}. Email {email}.

2. What we sell
{What the buyer gets, how and when it is delivered}. Prices are in {currency} and {include VAT | are without VAT: {reason}} [CONFIRM].

3. Ordering and payment
The contract is made when your payment is completed. Payments are handled by Stripe; we never see your card details. You get a receipt by email.

4. {Subscriptions only} Renewal and cancelling
The subscription renews every {period} at {price} until you cancel. Cancel any time {in the customer portal | by email to {email}}; it ends at the end of the paid period.

5. Withdrawal and refunds
See our refund policy: {site}/refunds.
{Prepaid credit only (an app with "open")} Credit you buy pays for calls to {app} at the price shown in its answers. Unused credit {is refunded on request | isn't refunded} [CONFIRM]; it doesn't expire [CONFIRM].

6. Liability
We deliver what we describe with care. Our liability for a purchase is limited to its price [CONFIRM], except where the law doesn't allow a limit (such as intent, gross negligence or injury). Nothing here limits your rights as a consumer.

7. Law
{Country}'s law applies. If you are a consumer, you keep the protection of the mandatory law of the country where you live.

8. Changes and contact
We may change these terms for future orders. Questions: {email}.
```

## Privacy

```text
Privacy policy

Who is responsible
{Legal name}, {address}, {email}, is the controller of the personal data on this site.

Visits
Our hosting provider counts visits without cookies: daily totals of pages, referring sites and countries, using a hash of your IP address and browser that changes every day. No IP address or browser details are stored. Totals are deleted after 90 days; server logs after 7 days. Basis: our legitimate interest in running and improving the site.

{If there is a sign-up form} Sign-ups
Your email {and name} and where you found us, to send you what you signed up for. Basis: your consent; withdraw it any time with the unsubscribe link in our emails, or by emailing {email}. Kept until you unsubscribe.

{If there are payments} Purchases
Your name, email, {billing address,} what you bought and what you paid, to deliver your order and keep the books. Basis: the contract, and our legal duty to keep records ({N} years under {country}'s tax law [CONFIRM]). Payments are processed by Stripe, which also uses payment data for its own purposes (such as fraud prevention) as a separate controller: https://stripe.com/privacy.

Email
When you email us we keep the conversation to answer you, for {period} [CONFIRM].

Who processes it for us
- OpenPolsia ({account made before 16 December 2026: until 20 December 2026 W, Groningen, the Netherlands; from 21 December 2026 }Wilmake B.V., Amsterdam, the Netherlands): hosting of this site, visit counts and our email. It uses Cloudflare (hosting, databases, receiving email{, AI models}{, calls and their recordings}) and Resend (sending email){; Google and Microsoft for "Sign in with Google" and "Sign in with Microsoft"}{; Anthropic, OpenAI or Google for the AI features}{; Twilio for phone calls and texts}. (Each app's openpolsia.json says which it uses: "meet", "auth", "ai", "phone".)
- {If payments} Stripe: payments.
- {Each other provider found in the site's code, and what it receives} [CONFIRM]
Some of them process data outside the EU, under the EU Standard Contractual Clauses or the EU-US Data Privacy Framework.

Cookies
{This site sets no cookies. | The cookies it sets, and why} [CONFIRM]. Stripe's payment page sets its own cookies on Stripe's site.

Your rights
You can ask to see, correct, delete or take out your data, and object to or limit its use: email {email}; we answer within a month. You can complain to your data protection authority ({in the Netherlands: Autoriteit Persoonsgegevens}). We don't sell your data and make no automated decisions about you.

Last updated: {date}
```

## Refunds

Fill in only the parts that apply. Consumers in the EU (and the UK) have these rights by law; a business can offer more, never less. Only promise more (a money-back guarantee, longer periods) with the founder's yes.

```text
Refund and cancellation policy

{Consumers} 14 days to change your mind
You can withdraw from your purchase within 14 days without giving a reason: for goods from the day you receive them, for services and digital content from the day you buy. Tell us by email to {email}, with the form below, or with "Withdraw from contract here" on our site. We confirm by email and refund within 14 days, with the same payment method. {Goods: we may wait until we have the goods back; you send them back within 14 days and pay the return shipping [CONFIRM].}

{Services} If you asked us to start within the 14 days and then withdraw, you pay for what we did until then. Once the service is fully done at your request, it can't be withdrawn.

{Digital content} The right to withdraw ends once the download or access starts, only if you asked for immediate delivery and confirmed that you lose the right to withdraw. [CONFIRM: the checkout asks for that; otherwise the 14 days apply.]

{Made to order} Goods made to your specifications can't be returned unless they are faulty.

{Subscriptions} Cancel any time; the subscription ends at the end of the paid period. {Refund for the unused part: yes | no} [CONFIRM].

Faulty or not as described
The legal guarantee applies: a repair or replacement, or else a price reduction or refund.

{Founder's extra promise, if any} [CONFIRM]

Model withdrawal form
(Fill in and send this form only if you want to withdraw from the contract.)
To {legal name}, {address}, {email}:
I/We (*) hereby give notice that I/We (*) withdraw from my/our (*) contract of sale of the following goods (*)/for the provision of the following service (*),
Ordered on (*)/received on (*),
Name of consumer(s),
Address of consumer(s),
Signature of consumer(s) (only if this form is notified on paper),
Date
(*) Delete as appropriate.
```

Selling only to businesses: no legal withdrawal right. Write the founder's own policy in two lines instead, and say on the page that the offer is for businesses only.

## Imprint

The legal notice the EU's e-commerce rules ask of every business website (in Germany "Impressum", § 5 DDG; in the Netherlands art. 3:15d BW). It names a real, reachable address: a home address is often required; some countries allow a business address service [CONFIRM].

```text
Imprint

{Legal name} ({legal form})
{Street and number}, {postcode} {city}, {country}
Email: {email}. Phone: {phone} [CONFIRM: Germany needs a second fast way to reach you, such as phone]
{Company} Managing director(s): {names}
{Register}: {number}
VAT: {VAT number | reason there is none}
{Regulated professions: the professional title, the country that gave it, the chamber or body, and the rules that apply}
{Germany, journalistic content only: Responsible for content under § 18 (2) MStV: {name, address}}
```
