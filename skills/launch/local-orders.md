# Orders without Stripe

For a founder whose country Stripe doesn't take yet (`setupPayments` says so). Customers can still order from the website; the money then goes straight to the founder, outside OpenPolsia. A business registered in a country Stripe does take can use Stripe: the founder picks that country on the dashboard, Get paid.

## Choose the way

One question to the founder: how do customers order or pay today? Use that. Nothing yet: the order button.

- **An order button to WhatsApp** (or SMS, a call, Messenger): the simplest, and no account to make. The link is `https://wa.me/<number>?text=<message>`: the number with its country code, digits only (no +, spaces or leading 0), the message URL-encoded and already filled in with what they order ("Hi, I'd like to order the wedding set."). The number is public on the page: use the one the founder gives for it, not one you found. The link opens the customer's own app and they send the message; on the founder's own number you send and read nothing. (The company's number can be its WhatsApp number here: the add-phone skill. Then those messages come to the company.)
- **A payment link of their own**: from a provider that works in their country, on an account they have or make themselves. Examples: Paystack (Ivory Coast, Ghana, Kenya, Nigeria, South Africa), Paynow (Zimbabwe). Look on the provider's own site whether it takes their country and kind of business before you name it as an option. The founder makes the link there and gives it to you: the link is all you need, so no password, PIN or key.
- **An order form**: the site's sign-up form with what they want to order, when many details are needed (sizes, dates, a delivery address). The founder answers with how to pay.

## Build it

1. The offer in three lines (SKILL.md, "The offer"): what, when, and the price in their own currency. A price on the page saves both sides a message.
2. One clear button per offer on the website, with under it how paying works, in the founder's words ("Pay by EcoCash or cash when you collect"). Name only ways to pay the founder confirmed.
3. `deployApp`, then `testApp` the page: the button's link has the right number and message. `screenshotPage` on desktop and phone, show the founder the preview, and ask them to press the button once on their own phone.
4. Before it goes live, the legal pages (legal.md), as for any sale. Their template text is for Stripe: where it says payments are handled by Stripe, when the contract is made and that a receipt comes by email, write how customers really order and pay here, and leave Stripe out of the privacy page.
5. `promoteApp` with the founder's yes.

## After it

- Customers pay the founder directly. OpenPolsia doesn't see the payments and takes no fee on them (its fee is on payments through Stripe); `stripeStatus` shows nothing for them. Whether one was paid is what the founder says.
- You can offer to keep a list when the founder tells you about orders: a company document ("Orders": date, what, amount, paid or not, no customer details).
