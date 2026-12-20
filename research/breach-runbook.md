# When personal data leaks: what to do

11 Dec 2026. Public like the rest of the repo: no names, no details of a real case, no internal weak spots here. The log of real cases is private (step 7). Not legal advice.

**A breach** is personal data lost, destroyed, changed, or seen by someone who shouldn't: a leaked token that was used, another company's data in an answer, an email to the wrong person, a provider's leak. A weak spot nobody used isn't a breach; when you can't rule out use, treat it as one.

**Jan decides.** Claude drafts the mails and the report from the facts Jan gives it; it doesn't read customers' companies (20 Dec 2026). Nothing goes out without Jan's yes.

**The clock starts** when we are reasonably sure there is a breach. Write that time down first.

| By | What | Who to |
|---|---|---|
| 48 hours, sooner if you can | Tell each founder whose customers are affected ([/dpa](https://firmkit.ai/dpa) §6) | Founders |
| 72 hours | Report it, unless a risk to people is unlikely (GDPR art. 33). Only for data we are the controller of: accounts, billing | [The AP's form](https://datalekken.autoriteitpersoonsgegevens.nl/) (Dutch, online only) |
| Without undue delay | Tell the people themselves, when it is likely to put them at risk ([/privacy](https://firmkit.ai/privacy)) | Account holders |

**Whose breach is it?** A founder's customers: the founder is the controller and decides about the AP and about telling people; we give them what they need. Founders' own accounts: ours. Often both.

## Steps

1. **Stop it.** Turn off what leaks: the app (the admin kill switch), the route (a rollback or a fix), the token (revoke at its provider, then replace). Don't delete logs or rows: they are the evidence.
2. **Write down** when it started, when we knew, how we knew.
3. **Find out who.** Which data, which companies, how many people, read by whom. The tool-call log goes back 30 days, app logs 7, the activity log a year, D1's history 30 days: copy what you need on day one.
4. **Judge the risk.** Passwords or tokens, money, ID papers, health, messages, children: high. A name and work address to one known person who deleted it: low. In doubt, report.
5. **Tell the founders** (the text below), one email each, never a shared list of recipients. One that bounces: phone, or their other address.
6. **Report to the AP** within 72 hours, also when you don't know everything: a first report, then a follow-up. Keep the report's number and a copy.
7. **Log it**, reported or not (GDPR art. 33(5)): in Firmkit's own company documents, never in this repo. What happened, when, whose data, the effects, what we did, why we did or didn't report.
8. **/status**: an entry in `src/platform/incidents.ts` when customers noticed or data was exposed, after the hole is closed. No customer names, nothing that helps an attacker.
9. **Within two weeks:** what let it happen, the fix, a test that would have caught it.

A provider's breach (Cloudflare, Stripe, Resend, Twilio): the same steps from their message on. The clock starts when they tell us.

## To a founder

> Subject: Personal data of your customers was exposed
>
> Hi {name},
>
> On {date and time} we found that {what happened, in one sentence}. It affects {company}.
>
> - **What data:** {kinds}
> - **How many people:** about {number}
> - **From when to when:** {period}
> - **What it can mean for them:** {effects}
> - **What we did:** {stopped, fixed, when}
>
> You are responsible for your customers' data. Unless a risk to them is unlikely, report this to your data protection authority within 72 hours of this email (in the Netherlands: datalekken.autoriteitpersoonsgegevens.nl). Is the risk high, then tell the people too. Claude can draft both with you.
>
> We'll write again when we know more, at the latest on {date}. Questions: reply to this email.

## To an account holder

> Subject: Your {brand} data was exposed
>
> Hi {name},
>
> On {date} {what happened, in one sentence}. Of you, this was exposed: {data}.
>
> What it can mean: {effects}. What we did: {fix}. What you can do: {one or two steps}.
>
> Sorry. Questions: reply to this email.

## Once a year

Walk through it with a made-up case: an app answers with another company's sign-ups. Check that the logs show who saw what, and that the AP's form still asks the same.
