# The books app: settings

The app "books": config.js and openpolsia.json below, index.js in template-app.md. Copy them exactly; change only config.js.

## apps/books/config.js

```js
// The books' settings. Change them with the founder, then deployApp.
export default {
  business: "Acme",
  // Who may sign in and see the books (lowercase)
  admins: ["founder@example.com"],
  // The sign-in and monthly emails come from this name and address
  from: "Acme <hello@example.com>",
  // The currency of the Stripe balance and of the expenses (lowercase)
  currency: "eur",
  // VAT on sales, in percent, when the prices the buyers pay include it; null: no VAT on sales shown
  salesVatRate: null,
  // The 1st of each month: last month's CSV, one email to each (the accountant only with the founder's yes)
  monthlyTo: ["founder@example.com"],
  categories: ["Software", "Equipment", "Travel", "Marketing", "Office", "Other"]
};
```

## apps/books/openpolsia.json

```json
{ "auth": { "google": true }, "email": true, "stripe": true, "crons": [{ "name": "stripe", "schedule": "0 3 * * *" }, { "name": "monthly", "schedule": "0 6 1 * *" }] }
```
