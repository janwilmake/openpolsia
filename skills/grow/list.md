# Launch to your list

A list is people who asked for the company's email: they ticked the newsletter box on a sign-up form and clicked the link in OpenPolsia's confirmation email (double opt-in). There is no import: never add addresses from anywhere else, not even the founder's contacts or the sign-ups from before the box existed.

## 1. The form asks

The app must save sign-ups (start-my-business, signup-form.md: the worker app that saves sign-ups). Add the box to its form; `newsletter` is the field name OpenPolsia reads, `form` names the form in the consent record:

```html
<form method="post" action="/signup">
  <input type="email" name="email" required placeholder="you@example.com">
  <label><input type="checkbox" name="newsletter" value="yes"> Email me when it launches, and news now and then. Unsubscribe any time.</label>
  <input type="hidden" name="form" value="home-waitlist">
  <!-- Turnstile: only when listSubscribers gives a site key -->
  <div class="cf-turnstile" data-sitekey="SITE_KEY"></div>
  <button type="submit">Join the waitlist</button>
</form>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
```

- The box is never ticked in advance, and the label says what they get.
- Turnstile: `listSubscribers` shows `turnstile.siteKey` when it is on; put it in `data-sitekey`. On the company's own domain leave the widget out (it only works on the apps domain). Without a site key, leave out the div and the script.
- A ticked box: OpenPolsia emails a confirmation link from the company address. Only those who click it are on the list. The visitor sees "Check your inbox and confirm your subscription."

Test after `deployApp`: `testAppWrite` POST /signup with `email=test%40example.com&newsletter=yes`. In the preview the confirmation goes to the founder only (`appEmailLog` env preview shows it).

## 2. The postal address

Every newsletter's footer shows the company's postal address (the law asks for it). Ask the founder for it once and save it: `updateCompany` postalAddress. Without it nothing can be sent.

## 3. Write, test, send

1. `listSubscribers`: how many confirmed, from which sources. At ~20 confirmed it is worth a launch email.
2. `draftNewsletter` with a subject and a markdown body: one message, short, plain words, one link to the website (it gets ?ref=newsletter). No {{placeholders}}: everyone gets the same text. The footer and Unsubscribe are added.
3. `sendToList` {id, test: true}: a test to the founder's own address. Ask them to read it on their phone: links, the footer, anything that looks off.
4. `sendToList` {id}: a card in their approvals with the subject, the number of subscribers and the start of the text. It goes out only when they approve it (the approvals view, or `decideCard` on their word).
5. Later: `listSubscribers` shows what was sent and what still waits. Note it in the Growth log.

Limits: paid companies 5,000 a day (2,500 in the first week), free 100 (50); about 100 a minute. Bounces and spam complaints pause the company's email, so only ever write to people who asked.
