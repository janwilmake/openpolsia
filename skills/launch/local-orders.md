# Orders without Stripe

For a founder whose country Stripe doesn't take yet (`setupPayments` says so). Customers can still order from the website; the money then goes straight to the founder, outside OpenPolsia. A business registered in a country Stripe does take can use Stripe: the founder picks that country on the dashboard, Get paid.

## Choose the way

One question to the founder: how do customers order or pay today? Use that. Nothing yet: the order button.

- **An order button to WhatsApp** (or SMS, a call, Messenger): the simplest, and no account to make. The link is `https://wa.me/<number>?text=<message>`: the number with its country code, digits only (no +, spaces or leading 0), the message URL-encoded and already filled in with what they order ("Hi, I'd like to order the wedding set."). The number is public on the page: use the one the founder gives for it, never one you found.
- **A payment link of their own**: from a provider that works in their country, on an account they have or make themselves. Examples: Paystack (Ivory Coast, Ghana, Kenya, Nigeria, South Africa), Paynow (Zimbabwe). Look on the provider's own site whether it takes their country and kind of business before you name it as an option. The founder makes the link there and gives it to you; never ask for their password, PIN or keys.
- **An order form**: the site's sign-up form with what they want to order, when many details are needed (sizes, dates, a photo). The founder answers with how to pay.

## Build it

1. The offer in three lines (SKILL.md, "The offer"): what, when, and the price in their own currency. A price on the page saves both sides a message.
2. One clear button per offer on the website, with under it how paying works, in the founder's words ("Pay by EcoCash or cash when you collect"). Name only ways to pay the founder confirmed.
3. `deployApp`, then `testApp` the page: the button's link has the right number and message. `screenshotPage` on desktop and phone, show the founder the preview, and ask them to press the button once on their own phone.
4. `promoteApp` with the founder's yes.

## After it

- OpenPolsia doesn't see these orders or payments: say "your customers pay you directly", and never that a payment came in. `stripeStatus` shows nothing for them.
- Ask the founder to tell you about each order; keep them in a company document ("Orders": date, what, amount, paid or not, no more about the customer than needed).
- The legal pages (legal.md) hold here too: who sells, the price, refunds.
