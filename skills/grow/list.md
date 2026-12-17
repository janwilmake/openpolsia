# Launch to your list

A list is people who asked for the company's email: they ticked the newsletter box on a sign-up form and clicked the link in OpenPolsia's confirmation email (double opt-in). There is no import: never add addresses from anywhere else, not even the founder's contacts or the sign-ups from before the box existed.

## 1. The postal address turns the list on

Every newsletter's footer shows the company's postal address (the law asks for it). Ask the founder for it and save it: `updateCompany` postalAddress. Until it is set, a ticked box is only kept with the sign-up and no confirmation goes out (`listSubscribers` says whether the list is on).

## 2. The form asks

The form must post to the site's own /signup (start-my-business, signup-form.md: its `subscribe` hands a ticked box to OpenPolsia). Add the box to its form (`newsletter` is the field name it reads) and put the label's exact words in index.js's CONSENT:

```html
<form method="post" action="/signup">
  <input type="email" name="email" required placeholder="you@example.com">
  <label><input type="checkbox" name="newsletter" value="yes"> Email me when it launches, and news now and then. Unsubscribe any time.</label>
  <!-- Turnstile: only when listSubscribers gives a site key -->
  <div class="cf-turnstile" data-sitekey="SITE_KEY"></div>
  <button type="submit">Join the waitlist</button>
</form>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
```

- The box is never ticked in advance, and the label says what they get. CONSENT has its exact words.
- Turnstile: `listSubscribers` shows `turnstile.siteKey` when it is on; put it in `data-sitekey`. On the company's own domain leave the widget out (it only works on the apps domain). Without a site key, leave out the div and the script. A missing check never loses the sign-up: only the newsletter waits. Without a saved card every ticked box needs the check, so the box works only on the apps-domain address with the widget; while there is no site key it does nothing yet (`subscribe` answers "no-check", the visitor sees the thanks text).
- A ticked box: OpenPolsia emails a confirmation link from the company address (now, or a few minutes later when a limit is reached). Only those who click it are on the list. The visitor sees "Check your inbox and confirm your subscription (the email may take a few minutes)."

Test after `deployApp`: `testAppWrite` POST /signup with `email=test%40example.com&newsletter=yes`. Mail to example.com is logged, not sent (`appLogs emails` env preview shows it). Without a saved card the test answers the robot text (no site key yet: the thanks text): a person ticks the widget on the live page.

## 3. Write, test, send

1. `listSubscribers`: how many confirmed, from which sources. At ~20 confirmed it is worth a launch email.
2. `sendNewsletter draft` with a subject and a Markdown body (headings, paragraphs, lists, bold, italic, links; with id it changes a draft; it sends nothing): one message, short, plain words, one link to the website (it gets ?ref=newsletter). No {{placeholders}} and no html: everyone gets the same text. The footer and Unsubscribe are added.
3. `sendNewsletter test` {id}: a test to the founder's own address. Ask them to read it on their phone: links, the footer, anything that looks off.
4. `sendNewsletter send` {id}: a card in their approvals with the subject, the number of subscribers and the start of the text. It goes out only when they approve it (the approvals view, or `decideApproval` on their word).
5. It goes to about 10% first (at most 200), and to the rest 30 minutes later only if those don't bounce or complain; otherwise it stops and the founder gets a card saying why. A company's first newsletter goes to at most 500: `sendNewsletter send` {id} again once it is out makes a card for the others. `sendNewsletter stop` {id} stops a send.
6. Later: `listSubscribers` shows what was sent and what still waits. Note it in the Growth log.

Limits: paid companies 5,000 a day (2,500 in the first week), free 100 (50); about 100 a minute. Many bounces or spam complaints stop the newsletter (and, when really bad, the apps' email), so only ever write to people who asked.
