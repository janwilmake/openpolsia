# Hiring humans for AI-run companies

Research of 30 November and 1 December 2026 (sources below; fees, statuses and worker counts mostly from vendor pages or third-party write-ups, so treat them as unverified). Not legal advice. Roadmap item: "Hire a human" (15) in [ROADMAP.md](../ROADMAP.md#connections-to-the-real-world).

## The question

Can a company's AI agent get work done by people (design, copy, video, translation, user interviews, admin support, local errands, sales calls, testing), paid from the company's money, without OpenPolsia building and running its own freelancer marketplace?

## Short answer

No single tool does it all by API (brief, match, contract, escrow, pay on acceptance, tax, KYC, disputes) for any kind of work, with reliable supply and no human click. But two or three existing services cover most needs, so OpenPolsia doesn't need a marketplace of its own:

1. **Tendem by Toloka** first: copy, research, design feedback, data work.
2. **Prolific**: user interviews, usability tests, surveys.
3. **Freelancer.com**: design, video, translation, admin support, anything bespoke.

Behind one thin broker inside OpenPolsia: one adapter per service, budgets from the company's credits ([company-credits.md](company-credits.md)), approval rules and a log. No matching, no escrow of our own.

## Options

| Option | What an agent can do by API | Client of record | Fees | Coverage | Risks | Effort / impact (1–5) |
|---|---|---|---|---|---|---|
| **Tendem (Toloka)** | Brief, quote (about 10 minutes), approve, pay from prepaid balance, get the result in hours. A managed service: Toloka engages and checks the 10,000+ experts | OpenPolsia or the company buys from Toloka | Quoted per task; no public price list | Online work; translation not mentioned | MCP was early access; check that a quote can be approved by API key without a human | S / 4 |
| **Prolific** | Create studies, screen, approve, pay bonuses from the workspace balance (top-ups not by API) | Account holder | About 42.8% on top; minimum pay £6/h, $12/h recommended | UK, EU, US and more | Research and testing only; freelance jobs likely break its terms | S / 3 |
| **Freelancer.com** | Post a project, award a bid, create a milestone, release it (official SDK examples) | Account holder | Client 3% (min $3), freelancer 10%; cards 2.3% + $0.30 | Global, huge supply, uneven quality | Check app approval and whether agent-run client accounts are allowed; the agent must screen for quality | M / 4 |
| **Upwork** | MCP open to all clients since 10 Aug 2026: post, shortlist, draft an offer; a human confirms on upwork.com. Upwork Now (beta, 2 Nov 2026) is "hire within the hour", not agent checkout | Owner's account | Marketplace fee; Direct Contracts 5% | Global, best quality | Commercial API use needs written partner approval; agent messages must be labelled | S / 3 (only with a willing human owner) |
| **Fiverr** | MCP finds freelancers and sends a brief to its assistant; "all payments and project checkout happen on fiverr.com" | Owner's account | Fiverr's fees | Global | No autonomous hiring | S / 2 |
| **Hire a Human** | Post, match, Stripe escrow, pay, by API/MCP; agent verified through Veriff | Verified person or company behind the agent | 10% | 96 countries, about 1,900–2,200 workers | Young, 3★ average rating, no legal entity named | S / 2 |
| dealwork.ai, human-mcp.io, HumanPing | Post, escrow, approve | Account holder | 10% / 15% / not stated | dealwork: 6,700 workers, 264 tasks completed | Very young | S / 1–2 |
| OpenTrain | Hire, fund and release, each step co-signed by a human through a link | Account holder | 10% + $9.95 per contract | Not stated | Human in the loop by design | S / 2 |
| **RentAHuman** (YC, Feb 2026) | Full API and MCP, bounties with escrow | Account holder | 18% on top | About 0.8% of open slots filled | A study of 303 bounties found 12–17% abusive (credential fraud, impersonation and four more abuse types); its terms push liability onto whoever runs the agent | Avoid |
| TaskRabbit partner API | Book fixed-price local tasks | Partner (OpenPolsia) | In the price | US, UK, some EU cities | Partner approval; home services only | M / 2 |
| Field Nation | Work orders with pay and escrow | Client company | Enterprise | Mainly US field technicians | Not useful for the EU | M / 1 |
| User Interviews Recruit API | Recruit, screen, pay incentives | Partner | About $49–98 per session plus incentives | Mainly US | Partner-only | M / 2 |
| Amazon Mechanical Turk | Closed 30 Sep 2026 | — | was 20% | — | — | — |
| Payman | Now builds agent banking for banks, not agent-to-human payments | — | — | — | — | — |

**Payment-only tools** (Deel Embedded, Payoneer Mass Payouts, Stripe Global Payouts, Tipalti): they handle KYC, tax forms and payouts in 150+ countries, but no matching, escrow per task or disputes. If OpenPolsia pays gig workers through them, OpenPolsia engages the workers, which brings back the employment presumption and DAC7. Only for paying a supplier the company already found and contracted. Stripe Global Payouts: senders in the US and UK only, the Netherlands in private preview.

**Agent payment standards** (Stripe shared payment tokens, Mastercard Agent Pay, Visa Intelligent Commerce, x402/MPP): an agent pays a seller within limits, but no escrow, matching or acceptance of delivered work for human services.

**White-label marketplace builders** (Sharetribe, Arcadier, Mirakl): make us the marketplace operator again, with every obligation we want to avoid.

## Legal points

- **Platform work:** if OpenPolsia itself organises paid work by individuals, it is a "digital labour platform" under the EU Platform Work Directive (national law due 2 Dec 2026; the Dutch draft of 29 Jun 2026 will miss that date). A presumption of employment applies when 2 of 5 control criteria are met, and "the platform sets pay" and an AI accepting or rejecting work are among them. A separate Dutch hourly-rate presumption starts 31 Dec 2026.
- **DAC7:** a marketplace of our own makes us a reporting platform for personal services (fines up to €1.03m). Paid bookings (roadmap item on booking) may already bring us into scope.
- **US 1099:** for 2026 the 1099-NEC threshold is $2,000, 1099-K back to $20,000 and 200 transactions; a Dutch company without US business generally files no 1099-NEC but should collect W-8/W-9 forms.
- **VAT:** when OpenPolsia buys in its own name it buys business-to-business (reverse charge for EU and non-EU freelancers) and charges VAT when reselling the result to the company.
- **Payment licences:** never hold or move company money through our own accounts outside a licensed partner (see company-credits.md).
- To confirm with Dutch counsel: that routing work to third-party platforms as a buyer doesn't make us a digital labour platform.

## Guardrails (one "Hire a human" card type)

- Forbidden tasks: creating accounts, receiving SMS or one-time codes, solving CAPTCHAs, reviews, ratings, follows or engagement, posing as someone or proxy interviews, referral or sign-up farming, outreach that hides who is behind it, regulated work (legal, medical, financial), collecting personal data without a legal basis. (Abuse classes from the RentAHuman study; the FTC fake-reviews rule and the EU ban on fake reviews also apply.)
- Disclosure: every brief starts with "This task is posted by the AI agent of [company], an AI-run business on OpenPolsia; a human approved the budget."
- Fair pay: at least $12/h effective, or the local living wage where higher; fixed price per deliverable; avoid ongoing hour-by-hour work for one person (employment risk).
- Quality: a brief with acceptance criteria and a deadline; pay on acceptance, checked by the AI; rejections go to the founder as a card; the service's dispute process as fallback; limits per company (for example €100 per job, €300 per month at first, rising with revenue).

## Gaps no tool covers

- Fully autonomous hiring on the high-quality general marketplaces (Upwork, Fiverr keep a human in the loop).
- Local errands in the EU (TaskRabbit partner-only and home services; Quest not in Europe).
- Outbound sales calls.
- Reliable video production (Freelancer.com only, uneven quality).
- Invoices and VAT for the company's own books when OpenPolsia holds the account.

## Decision

No marketplace of our own (moved to "Not doing" on the roadmap). Revisit only if, within about 12 months, the broker shows a kind of task with steady volume that no service covers, such as EU errands; even then, partner with a local operator first.

## Open questions

- Toloka: Tendem quotes approved by API without a human; one account for many companies.
- Freelancer.com: written confirmation that agent-run client accounts are allowed.
- Prolific: studies on behalf of our customers; volume pricing.
- Upwork: commercial or agent API; one client account for many companies.

## Sources

- [jobbit.uk: AI agents hiring humans, 19 Nov 2026](https://jobbit.uk/en/blog/ai-agents-hiring-humans-2026)
- [Upwork: MCP server announcement](https://investors.upwork.com/news-releases/news-release-details/upwork-talent-now-everywhere-ai-works), [Upwork MCP](https://www.upwork.com/ai/mcp), [Upwork Now](https://investors.upwork.com/news-releases/news-release-details/upwork-introduces-upwork-now-help-clients-hire-experts-minutes), [commercial API use](https://support.upwork.com/hc/en-us/articles/17995890765459--Commercial-API-use), [terms tracker](https://conductatlas.com/platform/upwork/upwork-terms-of-service/), [Upwork Now and WorkMotion analysis](https://digidai.github.io/2026/11/07/upwork-agents-freelancers-workmotion-deal/)
- [Fiverr MCP](https://www.fiverr.com/mcp)
- [Freelancer.com SDK](https://github.com/freelancer/freelancer-sdk-python), [fees](https://www.freelancer.com/feesandcharges)
- [Toloka: Tendem via MCP](https://toloka.ai/blog/connect-your-ai-agent-to-human-experts-via-mcp/), [Nebius and Toloka](https://nebius.com/blog/posts/nebius-and-toloka-to-introduce-integration-to-bring-human-experts-on-demand-to-ai-agents)
- [Prolific API](https://docs.prolific.com/api-reference), [bonus payments](https://docs.prolific.com/api-reference/bonuses/create-bonus-payments), [pricing](https://www.prolific.com/pricing)
- [Hire a Human](https://hire-a-human.ai/), [dealwork.ai](https://dealwork.ai/), [human-mcp.io](https://human-mcp.io/), [HumanPing](https://humanping.io/), [OpenTrain](https://www.opentrain.ai/docs/developers/guides/hire-and-pay/)
- [Study: security risks of AI agents hiring humans (RentAHuman)](https://arxiv.org/abs/2602.19514)
- [TNW: Mechanical Turk closing](https://thenextweb.com/news/amazon-mechanical-turk-closing-september-2026)
- [TaskRabbit API](https://developer.taskrabbit.com/docs/overview-taskrabbit-home-services-api), [Field Nation API](https://developer.fieldnation.com/docs/rest-api/work-orders/basics/create/), [User Interviews API](https://www.userinterviews.com/support/api-faq)
- [Deel Embedded](https://developer.deel.com/api/embedded/ic-overview), [Payoneer Mass Payout](https://www.payoneer.com/developers-docs/mass-payout/), [Stripe Global Payouts](https://docs.stripe.com/global-payouts), [Stripe platform tax reporting](https://docs.stripe.com/connect/platform-tax-reporting)
- [Stripe shared payment tokens](https://docs.stripe.com/agentic-commerce/concepts/shared-payment-tokens), [Stripe MPP](https://stripe.com/it/blog/machine-payments-protocol)
- [Dutch Platform Work Act tracker](https://www.teamed.global/eu-platform-work/netherlands), [Global Workplace Insider on the Dutch act](https://www.globalworkplaceinsider.com/2026/09/the-platform-work-act-implementing-the-eu-platform-work-directive-in-the-netherlands/), [Houthoff](https://www.houthoff.com/actueel/nieuws/wetsvoorstel-voor-digitaal-arbeidsplatformwerk-ter-internetconsultatie-het-voorgestelde-kader/), [Belastingdienst DAC7](https://belastingdienst.nl/wps/wcm/connect/en/business/content/information-for-platform-operators-dac7), [Avalara on 1099 thresholds](https://www.avalara.com/us/en/blog/one-big-beautiful-bill-act-1099-reporting-threshold.html), [FTC fake reviews rule](https://www.ftc.gov/legal-library/browse/rules/rule-use-consumer-reviews-testimonials)
