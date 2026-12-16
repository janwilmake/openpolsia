# Invoices and quotes

For a customer who pays after agreeing a price: services, B2B, custom work. Stripe makes the invoice (its number, a payment page and a PDF) and the customer pays it by card or another method the payment page offers. The calls are `stripeWrite` and `stripeRead`, as in payments.md. Live: each write waits for the founder's click on its confirm link, so tell them first how many (below) and give the links one at a time.

## An invoice

Amounts in cents. Do it in test mode first the first time (test mode sends no email).

1. The customer: `stripeRead` /v1/customers?email=<email>. None: `stripeWrite` POST /v1/customers {name, email, address: {line1, postal_code, city, country}}. A business buyer's VAT number: add tax_id_data: [{type: "eu_vat", value: "NL123456789B01"}].
2. The invoice: POST /v1/invoices {customer: "<cus id>", collection_method: "send_invoice", days_until_due: 14, currency: "eur", auto_advance: false, custom_fields: [{name: "VAT", value: "<the company's VAT number>"}, {name: "Reg.", value: "<register and number>"}], footer: "<legal name>, <address>"}. Stripe's own seller details come from the founder's Stripe verification; the custom fields add what an invoice in their country must show (custom_fields: at most 4).
3. The lines, all in one call: POST /v1/invoices/<in id>/add_lines {lines: [{description: "Logo design, 2 rounds", amount: 60000}, {description: "Brand guide", amount: 25000}]}.
4. VAT: a tax rate once per mode (POST /v1/tax_rates {display_name: "VAT", percentage: 21, inclusive: false, country: "NL"}), then default_tax_rates: ["<txr id>"] on the invoice (step 2). No VAT on the invoice when the founder says so (small-business scheme), and "VAT reverse-charged" in the footer for an EU business buyer in another country, only with the founder's (or their accountant's) yes.
5. Finalize: POST /v1/invoices/<in id>/finalize. The answer has its number, hosted_invoice_url (the payment page) and invoice_pdf.
6. Send it: POST /v1/invoices/<in id>/send (Stripe emails it), or, to a client who wrote to the company, paid before or contacted the founder elsewhere (contactedVia), `sendMail` a short personal note with the hosted_invoice_url (after the founder approved the text). Any other client: Stripe's email, or the founder's own mailbox.

Live, that is 4 clicks for a known customer (invoice, lines, finalize, send), 5 for a new one; 3 when the link goes in your own note. Never write anything off, void or credit an invoice without the founder's yes.

Paid? `stripeRead` /v1/invoices/<in id> (status "paid") or `stripeStatus`. An app that needs to know: the invoice.paid event (payments.md). Open invoices: `stripeRead` /v1/invoices?status=open.

## A quote

Stripe's Quotes API isn't available through OpenPolsia: the quote is an email or a page you make.

- Short and simple: the email is the quote. Draft it (what, price with and without VAT, valid until, payment terms, "reply 'I accept' to go ahead"), and after the founder's yes `sendMail` it to a client who wrote to the company or contacted the founder elsewhere (contactedVia); to anyone else it goes from the founder's own mailbox (their Google or Microsoft connection).
- Longer, or to share with others: a page at apps/site/quotes/<12 random letters>.html, with `<meta name="robots" content="noindex">`, linked from nowhere else. Anyone with the link sees it: only what the customer needs. On it: a number (Q-<year>-<nnn>), date and valid-until, the company's details (as on /imprint, legal.md), the customer, the lines (description, quantity, price, total), VAT, the total, delivery and payment terms, and how to accept: reply by email, or an "Accept and pay" button with a payment link for the total or a deposit (payments.md). Print styles (`@media print`), so the customer can save it as a PDF. `deployApp`, `testApp`, show the founder, `promoteApp` after their yes.
- Keep the document "Quotes" (`writeFile`): number, customer, amount, sent, valid until, status. Numbers go up by one.
- Accepted: the payment link was paid (`stripeStatus`), or make the invoice above with the same lines. Expired or done: on the founder's yes, `deleteFile` the page, then `deployApp` and `promoteApp` again.
- Never a discount, a lower price or a longer validity than the founder said.
