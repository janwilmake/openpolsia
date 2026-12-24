# Monthly client report

A short email to the client once a month: visitors and where they came from, sign-ups, sales, what was posted and how it did, and one plan for next month. The numbers come from OpenPolsia's tools (`getAnalytics`, `socialMedia posts`, `stripeStatus`, `queryAppDb`), so this is a Claude scheduled task, not app code: an app can't read those.

## 1. The client

A document "Client" (`writeFile`): the client's name, email address, language, and what they care about (for example "bookings, not followers"). Ask the founder; never guess an address.

## 2. Once, in the chat

Run the steps of the prompt below with the founder: show the report and `sendMail` it to the client only after their yes. `sendMail` only reaches a client who wrote to the company, paid it, is in its team, or contacted the founder elsewhere (contactedVia: how, as the founder says). Else: ask the client for one email to the company's address, or the founder sends the report from their own mailbox.

## 3. Every month

A scheduled task for this client, only when the founder asks for one (how to make it in their app: clients.md of the setup-routines skill). Show them the filled-in prompt, its name and schedule; create it after their yes:

| Name | When | Prompt |
| --- | --- | --- |
| OpenPolsia client report (<slug>) | monthly, the 1st, 08:07 (cron `7 8 1 * *`, UTC) | below |

The run never emails the client itself: the report waits in the founder's approvals as a decision card (a connected agent can't make an email card). Approving it sends nothing by itself. When the founder says yes to it in a chat with you: take to, subject and body from the card as `listApprovals` shows them, `decideApproval` approve, then `sendMail` them as they are, and say it went.

```text
You run unattended as a scheduled task: the monthly client report of the company "<company name>" on OpenPolsia (id <company id>). Nobody watches this run. Never sendMail in this run: the report goes to the founder's approvals as one card.

1. Pass company "<company id>" to every OpenPolsia tool you call in this run, starting with whoami.
2. readFile the "Client" document (whoami lists it): the client's name, email address, language and what they care about. No such document, or no address in it: stop and say so.
3. The numbers, the last 30 days against the 30 before: getAnalytics app "site" range 30d (and each app the Client document names); socialMedia posts (what went out in the last 30 days, with its numbers); stripeStatus (payments and revenue); queryAppDb app "site" env production for the sign-ups of the last 30 days (SELECT COUNT(*) AS n FROM signups WHERE created_at > datetime('now', '-30 days'), the signups table of the site's own app from the signup-form recipe; a static site saves no sign-ups: say so, and offer that recipe once).
4. Write the report in the client's language, at most 10 short lines: visitors and the change, the top 3 sources, sign-ups, sales, posts and the best one, and one plan for next month. Only numbers a tool gave in this run; leave out what none gave; never estimate or round up.
5. requestApproval kind decision, title "Send the monthly report to <client name>?", body (the report, then one line: "Say yes to this in a chat with your Claude and it emails the report to <address>; approving it in the dashboard sends nothing."), payload to (the client's address), subject "<Month> report: <company name>" and body (the report). Nothing else: no other card, no email.
```
