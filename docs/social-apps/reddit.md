# Reddit: ask for access, then the app

A link or text post from the person's own Reddit account, in the one subreddit they named. Code: `src/capabilities/social/social-reddit.ts`, scopes `submit identity`, at most 5 posts a day per business or personal account (`MORE_POSTS_PER_DAY`). Off until `REDDIT_CLIENT_ID`, `REDDIT_CLIENT_SECRET` and `REDDIT_APP_OWNER` are set.

## What Reddit asks (read on its own pages, 19 December 2026)

- Every app needs Reddit's approval first, and a commercial one its explicit written approval ([Responsible Builder Policy](https://support.reddithelp.com/hc/en-us/articles/42728983564564-Responsible-Builder-Policy)).
- One request per use case: several requests or accounts for the same one break the policy. So send it once, complete.
- Reddit answers only when the proposal meets its criteria. No answer is a no.
- Never: the same or nearly the same post in several subreddits, or automated posts that are spam.
- Several blogs say the free API takes no new requests since 31 October 2026 and closes in March 2027. Reddit's pages above don't say so; the commercial form was open on 19 December.

## Jan only

1. A Reddit account for the developer name (an existing one is fine; an old one with some history looks better than a new one).
2. Send the form below, once.

## The form

[Data Access Request, commercial](https://support.reddithelp.com/hc/en-us/requests/new?ticket_form_id=14868593862164&tf_42139884615700=api_request_type_enterprise_clone)

| Field | Answer |
|---|---|
| Which role | I'm an enterprise partner/commercial developer (already chosen) |
| Email, corporate email, full name, Reddit username | Jan's own |
| Phone number | leave empty (not required) |
| Company name | Wilmake B.V. (product: Firmkit) |
| Company website | `https://firmkit.ai` |
| Company size | Small (1-50 employees) |
| Data budget | < $500 /month |

**Your current use of Reddit data**

> None. We don't use Reddit's API or data today. The Reddit part of our product is built but switched off until Reddit approves it.

**Company description, including industries served and locations**

> Wilmake B.V. is a Dutch company in Amsterdam. Our product, Firmkit, helps small businesses run their company from the AI assistant they already use: their website, email, payments and social accounts. Our customers are founders and small businesses in many industries, served online.

**What is the purpose of your product or service?**

> Firmkit lets a business owner publish a post they approved to their own social accounts. For Reddit: the owner signs in with their own Reddit account (OAuth) and names one subreddit. Their assistant prepares a post. The owner sees the exact title, text, link and subreddit, with a link to that subreddit's rules, and approves it or not. Only then do we submit that one post, from their own account.
>
> We ask for two scopes: identity (to show which account is connected) and submit (to submit the approved post). No reading of posts or comments, no votes, no messages, no comments.

**What will you deliver to your users/customers with Reddit data?**

> No Reddit data. We only read the connected account's own id and username, to show the owner which account is connected. We show the link to the post they just published. We don't collect, store, sell or analyze other people's posts, comments or profiles, and we don't use Reddit data for ads or to train AI models. When the owner disconnects, we delete the tokens and revoke them at Reddit.

**Please describe what you are planning to distribute, where it will be distributed and expected audience**

> Single posts (a link or text) that the owner approved, each in the one subreddit the owner chose, for the readers of that subreddit.
>
> Limits we build in: every Reddit post needs the owner's own approval, so automatic posting doesn't exist for Reddit; one subreddit per post (we have no way to send one post to several); at most 5 Reddit posts a day per business or personal account; Reddit's rate limits and each subreddit's refusal are respected. Posts may be drafted with an AI assistant; the owner is told that many subreddits don't allow that, or don't allow self-promotion, and is shown the rules before approving.
>
> Our requests carry a User-Agent with our app id and developer name. We are happy to lower the limits, label posts, or start with a small test group.

## After approval

1. Claude, before the keys go on: take Reddit out of the posting rule (`RULE_NETWORKS` in `post-rule.ts`, as TikTok is), because the form says every post needs the owner's own approval.
2. Jan makes the "web app" where Reddit says, with these redirect addresses: `https://firmkit.ai/connect/reddit/callback`, `https://firmkit.cc/connect/reddit/callback`, `https://openpolsia.com/connect/reddit/callback`.
3. Claude: the three keys on prod (from the clipboard), one approved post from Firmkit's own account, then Reddit in the personal socials row, the founder skill and /social.

Until then Reddit is a link: the owner posts by hand.
