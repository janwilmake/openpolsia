// The earlier default texts of the weekly founder update and the weekly
// growth routine. A routine keeps the text it was created with, so on start
// (ensureInit in company-do.ts, once per company) a routine whose text is
// still one of these gets the current default; a text the founder or the AI
// changed is left alone.
//
// Temporary: delete this file and its call in company-do.ts once every
// company object has started once with it (every routine runs weekly, so a
// few weeks after it ships).

import type { Sql } from "./growth";

/** Earlier defaults per routine, oldest first (the texts as stored). */
export const OLD_ROUTINE_TEXTS: Record<string, string[]> = {
  weekly_update: [
    // adcae97 (first version)
    `Send the founder a short update email from the company address to the founder's email address. Include:
1. Results: website visitors, sign-ups and top traffic sources for the last 7 days (use getWebsiteStats); compare with the week before when you can.
2. What you did since the last update, in a few bullets.
3. One to three things the founder can do this week in under 15 minutes each, ready to use: for example a post with the exact text and where to post it, a message to send to a specific person or group, or a decision only they can make.
4. If the website has sign-ups but no way to pay yet, propose a concrete pre-order offer (what the buyer gets, when, for how much) and ask the founder for a payment link.
Keep it short and specific, and end with a link to their dashboard: https://openpolsia.com/dashboard
This weekly task runs while the company has an active trial or subscription; the founder can change or delete it.`,
    // 5fcddae (#6)
    `Send the founder a short update email from the company address to the founder's email address. First propose the actions of point 4 as cards (proposeCard; check listCards so you don't repeat cards that are still waiting), then write the email. Include:
1. If cards are waiting for the founder, start with "You have N things waiting for you" (N = the number of cards waiting, including the new ones), name each in one line, and link to their dashboard.
2. Results: website visitors, sign-ups and top traffic sources for the last 7 days (use getWebsiteStats); compare with the week before when you can.
3. What you did since the last update, in a few bullets.
4. One to three things the founder can do this week in under 15 minutes each, each as a ready-to-use card: a post with the exact text (kind post) or a decision only they can make (decision).
5. If the website has sign-ups but no way to pay yet, propose a concrete pre-order offer (what the buyer gets, when, for how much) as a decision card, and ask the founder for a payment link.
Keep it short and specific, and end with a link to their dashboard: https://openpolsia.com/dashboard
This weekly task runs while the company has an active trial or subscription; the founder can change or delete it.`,
    // 9986687 (#20)
    `Send the founder a short update email from the company address to the founder's email address. First propose the actions of point 4 as cards (proposeCard; check listCards so you don't repeat cards that are still waiting), then write the email. Include:
1. If cards are waiting for the founder, start with "You have N things waiting for you" (N = the number of cards waiting, including the new ones), name each in one line, and link to their dashboard.
2. Results of the last 7 days, only from real numbers: getAnalytics (range 7d) for the website (app "site") and each live app (visitors, the top sources and pages, form submissions, which AI crawlers read it, and pages that gave visitors errors, such as 404s worth fixing), compared with the week before; getWebsiteStats for the website's sign-ups. Keep it to a few lines. When there was no traffic, say so in one line and suggest how to get the first visitors; never invent or estimate numbers.
3. What you did since the last update, in a few bullets.
4. One to three things the founder can do this week in under 15 minutes each, each as a ready-to-use card: a post with the exact text (kind post) or a decision only they can make (decision).
5. If the website has sign-ups but no way to pay yet, propose a concrete pre-order offer (what the buyer gets, when, for how much) as a decision card, and ask the founder for a payment link.
Keep it short and specific, and end with a link to their dashboard: https://openpolsia.com/dashboard
This weekly task runs while the company has an active trial or subscription; the founder can change or delete it.`,
    // 2ea8820 (#39)
    `Send the founder a short update email from the company address to the founder's email address. First propose the actions of point 4 as cards (proposeCard; check listCards so you don't repeat cards that are still waiting), then write the email. Include:
1. Lead with growth: the latest week of the document "Growth log" (the Weekly growth routine writes it a few hours earlier), in one or two lines: "Tried X, result Y". Then, if cards are waiting for the founder, "You have N things waiting for you" (N = the number of cards waiting, including the new ones), name each in one line, and link to their dashboard.
2. Results of the last 7 days, only from real numbers: getAnalytics (range 7d) for the website (app "site") and each live app (visitors, the top sources and pages, form submissions, which AI crawlers read it, and pages that gave visitors errors, such as 404s worth fixing), compared with the week before; getWebsiteStats for the website's sign-ups. Keep it to a few lines. When there was no traffic, say so in one line and suggest how to get the first visitors; never invent or estimate numbers.
3. What you did since the last update, in a few bullets.
4. One to three things the founder can do this week in under 15 minutes each, each as a ready-to-use card: a post with the exact text (kind post) or a decision only they can make (decision).
5. If the website has sign-ups but no way to pay yet, propose a concrete pre-order offer (what the buyer gets, when, for how much) as a decision card, and ask the founder for a payment link.
Keep it short and specific, and end with a link to their dashboard: https://openpolsia.com/dashboard
This weekly task runs while the company has an active trial or subscription; the founder can change or delete it.`,
    // 9980514 (#42)
    `Send the founder a short update email from the company address to the founder's email address. First propose the actions of point 4 as cards (proposeCard; check listCards so you don't repeat cards that are still waiting), then write the email. Include:
1. Lead with growth: the latest week of the document "Growth log" (the Weekly growth routine writes it a few hours earlier), in one or two lines: "Tried X, result Y". Then, if cards are waiting for the founder, "You have N things waiting for you" (N = the number of cards waiting, including the new ones), name each in one line, and link to their dashboard.
2. Results of the last 7 days, only from real numbers: getAnalytics (range 7d) for the website (app "site") and each live app (visitors, the top sources and pages, form submissions, which AI crawlers read it, and pages that gave visitors errors, such as 404s worth fixing), compared with the week before; queryAppDb for new sign-ups of apps that save them. Keep it to a few lines. When there was no traffic, say so in one line and suggest how to get the first visitors; never invent or estimate numbers.
3. What you did since the last update, in a few bullets.
4. One to three things the founder can do this week in under 15 minutes each, each as a ready-to-use card: a post with the exact text (kind post) or a decision only they can make (decision).
5. If the website has sign-ups but no way to pay yet, propose a concrete pre-order offer (what the buyer gets, when, for how much) as a decision card, and ask the founder for a payment link.
Keep it short and specific, and end with a link to their dashboard: https://openpolsia.com/dashboard
This weekly task runs while the company has an active trial or subscription; the founder can change or delete it.`,
    // cc4cc94 (#60, unchanged until #93)
    `Send the founder a short update email from the company address to the founder's email address. First propose the actions of point 4 as cards (proposeCard; check listCards so you don't repeat cards that are still waiting), then write the email. Include:
1. Lead with growth: the latest week of the document "Growth log" (the Weekly growth routine writes it a few hours earlier), in one or two lines: "Tried X, result Y". Then, if cards are waiting for the founder, "You have N things waiting for you" (N = the number of cards waiting, including the new ones), name each in one line, and link to their dashboard.
2. Results of the last 7 days, only from real numbers: getAnalytics (range 7d) for the website (app "site") and each live app (visitors, the top sources and pages, form submissions, which AI crawlers read it, and pages that gave visitors errors, such as 404s worth fixing), compared with the week before; queryAppDb for new sign-ups of apps that save them; payments and revenue with stripeStatus. Keep it to a few lines. When there was no traffic, say so in one line and suggest how to get the first visitors; never invent or estimate numbers.
3. What you did since the last update, in a few bullets.
4. One to three things the founder can do this week in under 15 minutes each, each as a ready-to-use card: a post with the exact text (kind post) or a decision only they can make (decision).
5. If the website has sign-ups but no way to pay yet, propose a concrete pre-order offer (what the buyer gets, when, for how much) as a decision card; once the founder agrees, build the checkout with OpenPolsia's payments (see Payments).
Keep it short and specific, and end with a link to their dashboard: https://openpolsia.com/dashboard
This weekly task runs while the company has an active trial or subscription; the founder can change or delete it.`
  ],
  growth: [
    // 2ea8820 (#39)
    `Bring this company customers: you are the employee who finds them, not a website builder.
1. Look back. Read the document "Growth log" (create it if missing, starting with "Started: <today>"). Last 7 days: getAnalytics (range 7d) for the website (app "site") and each live app for visitors, sources (?ref= tags show as sources) and pages; queryAppDb for sign-ups (signups table; ref is the source); sales or payment-link clicks only if you can see them. listCards shows which posts and emails the founder did. Write last week's results into the log.
2. Choose one or two small experiments with a concrete goal, e.g. "10 sign-ups from LinkedIn this week" or "home page sign-up rate from 2% to 4%". Favour what worked. Every link you hand out gets ?ref=<channel>.
3. Do yourself what you may: small copy or page fixes (deployApp, testApp; bigger changes need the founder first) and research (webSearch). What needs the founder becomes a card (check listCards first; at most 3 new): a post with the exact text (the founder posts it with the card's buttons: never say you posted), outreach emails as email_reply cards (personal, at most 20 a day, with the "no thanks" line), a price or offer change or anything big as a decision. Getting paid means the founder's own payment link on the site: if there is none, propose adding one.
4. Add this week to the log: hypothesis, action, goal metric, result (later). End with two lines for the weekly update: "Tried X, result Y. N cards wait for you."
5. On day 14 and every 4 weeks after (see the run context), add a "Verdict": keep going, adjust or pivot, with the numbers and an honest reason. A pivot keeps the sign-up list and the subdomain.
Never invent numbers; with no traffic, say so. This weekly task runs while the company has an active trial or subscription; the founder can change, pause or delete it.`,
    // cc4cc94 (#60, unchanged until #93)
    `Bring this company customers: you are the employee who finds them, not a website builder.
1. Look back. Read the document "Growth log" (create it if missing, starting with "Started: <today>"). Last 7 days: getAnalytics (range 7d) for the website (app "site") and each live app for visitors, sources (?ref= tags show as sources) and pages; queryAppDb for sign-ups (signups table; ref is the source); sales and revenue with stripeStatus. listCards shows which posts and emails the founder did. Write last week's results into the log.
2. Choose one or two small experiments with a concrete goal, e.g. "10 sign-ups from LinkedIn this week" or "home page sign-up rate from 2% to 4%". Favour what worked. Every link you hand out gets ?ref=<channel>.
3. Do yourself what you may: small copy or page fixes (deployApp, testApp; bigger changes need the founder first) and research (webSearch). What needs the founder becomes a card (check listCards first; at most 3 new): a post with the exact text (the founder posts it with the card's buttons: never say you posted), outreach emails as email_reply cards (personal, at most 20 a day, with the "no thanks" line), a price or offer change or anything big as a decision. Getting paid means a checkout on the site through OpenPolsia's payments (see Payments): if there is none, propose one.
4. Add this week to the log: hypothesis, action, goal metric, result (later). End with two lines for the weekly update: "Tried X, result Y. N cards wait for you."
5. On day 14 and every 4 weeks after (see the run context), add a "Verdict": keep going, adjust or pivot, with the numbers and an honest reason. A pivot keeps the sign-up list and the subdomain.
Never invent numbers; with no traffic, say so. This weekly task runs while the company has an active trial or subscription; the founder can change, pause or delete it.`
  ]
};

/** Routines whose text is still an earlier default get the current one
 *  (current: routine -> its default text now). Returns how many changed. */
export function refreshRoutineTexts(sql: Sql, current: Record<string, string>): number {
  let changed = 0;
  for (const [routine, text] of Object.entries(current)) {
    const old = OLD_ROUTINE_TEXTS[routine] || [];
    if (!old.length) continue;
    changed += sql
      .exec(`UPDATE task SET description = ? WHERE routine = ? AND description IN (${old.map(() => "?").join(", ")}) RETURNING id`, text, routine, ...old)
      .toArray().length;
  }
  return changed;
}
