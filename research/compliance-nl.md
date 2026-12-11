# Compliance for Dutch startups on Firmkit: GDPR (AVG), AI Act, ISO 27001, NIS2

11 Dec 2026. Read from origin/main (8cd10546); pull requests of the same day change some of it: EU storage refused instead of ignored (#459), transcripts of recordings only (#463), the AI-notice rule (#464). Question: how ready is Firmkit to carry a Dutch startup's compliance, and how much could it do for them?

Not legal advice. Marks used in part B: **[R]** the source was read, **[S]** seen only in search results (the AP's site blocks automated reading), **[K]** from general knowledge of the law, check the wording before quoting.

## Short answer

| | Ready? | Why |
|---|---|---|
| GDPR | **Partly**, the furthest along | The processor side is there: DPA, sub-processors, export, deletion, cookie-free counts, logs. The founder's own paperwork and EU-only storage are missing |
| AI Act | **Partly** | Most startups here only have transparency duties. The support chat meets the main one; other AI apps depend on the founder's AI thinking of it |
| ISO 27001 | **Not** | No certificate, no evidence pack. Useful controls exist |
| NIS2 (Cbw) | **Not needed by most founders** | Most small startups are out of scope |

## A. What Firmkit has today

Roles: for a founder's end users (visitors, customers, sign-ups) the founder's company is the **controller** and W (from 1 Feb 2027 Wilmake B.V.) the **processor**. For the founder's own account Firmkit is the controller.

### Data location

| What | Where | Source |
|---|---|---|
| Accounts, companies, billing | Cloudflare D1, "Western Europe" (no jurisdiction set that the repo shows) | `public/security.html` |
| Each company's data (documents, app databases, email, cards, activity) | Its own Durable Object, "placed where it was first used; no region pin" | `public/security.html` |
| Files | R2, "Western Europe" | `public/security.html`, `wrangler.json` (no `jurisdiction` set on D1 or R2) |
| Git repos | Cloudflare Artifacts, region not stated | `public/security.html` |
| EU-only storage | "Not yet. On the roadmap" | `public/security.html`; TODO.md "Later: … EU data residency"; TODO.md item 16 (MKB: "where the data lives (EU)") |

- Cloudflare offers a hard `eu` jurisdiction for [D1](https://developers.cloudflare.com/d1/configuration/data-location/), [R2](https://developers.cloudflare.com/r2/reference/data-location/) and [Durable Objects](https://developers.cloudflare.com/durable-objects/reference/data-location/); a location hint is only a preference. Nothing in the repo uses it. It can only be chosen when the database, bucket or object is made, so existing companies need a data move, and the jurisdiction covers storage and the object's compute, not the Workers in front. In founders' apps the runtime makes `jurisdiction()` a no-op (`src/capabilities/hosting/app-runtime.ts`: `space.jurisdiction = () => space;`), so an app that asks for EU objects silently gets unpinned ones.
- Sub-processors outside the EU: Resend, Twilio, Google, Stripe (US/Ireland), Anthropic/OpenAI/Google (only for frontier models), ad networks. Covered by SCCs or the EU-US DPF (`public/security.html`, `public/dpa.html` §9).

### DPA, sub-processors, legal pages

- **DPA (verwerkersovereenkomst)**: `/dpa` (`public/dpa.html`, updated 8 Dec 2026). Part of the terms, no signature. Covers Art. 28: instructions, confidentiality, sub-processors (30 days' email notice, right to object), help with rights requests and DPIAs, **breach notice within 48 h**, deletion at the end (backups ~30 days), audits (documentation first, an auditor once a year at the customer's cost), transfers. Still in W's name; to the BV with the move (TODO.md item 16). A signable BV version for MKB is on TODO.md.
- **Sub-processor list**: `/security` (`public/security.html`), table with what each receives and where. The 2027-02-01 privacy text adds Twilio, RealtimeKit and Turnstile (`public/privacy-2027-02-01.html`), gaps noted in `research/promises-check.md`.
- **Security page** (`/security`): location, encryption, backups, access, export, audit trail, money safeguards, vulnerability reporting, `/.well-known/security.txt` (`src/worker.ts`).
- **Privacy policy** (`/privacy`) and section 3 on founders' visitors: cookieless counts, processor role, "visitors should ask the company; we help it answer".
- **Founders' own legal pages**: the launch skill's `skills/launch/legal.md` generates /terms, /privacy, /refunds, /imprint (Art. 3:15d BW), and a /withdraw button (Directive 2023/2673). The privacy template names Firmkit and its providers per app feature (`"meet"`, `"auth"`, `"ai"`, `"phone"` in `openpolsia.json`) and tells the agent to scan the site for third-party scripts. It is a fill-in template with `[CONFIRM]` blocks, written by the founder's AI once, not kept in step with the apps, and has no processing register or DPIA. The host it names changes on 1 Feb 2027 (W to Wilmake B.V.): founders' live pages need that line changed.

### Rights, export, deletion, retention

- **Founder's account**: `exportAccount` (one JSON, link emailed to the founder only) and `deleteAccount` (confirm link, typed email) (`src/platform/account.ts`, GDPR Art. 15, 17, 20). Export leaves out secrets, email bodies, list subscribers (a count only), registrant contacts.
- **Company deletion**: deletes its data at once; `phone_compliance` and ads rows still stay (TODO.md item 15, `research/promises-check.md`). Trash 7 days.
- **End users' data** (the founder as controller): `deleteSignups` (by address or date), `queryAppDb` / `runAppScript` for app data, `readMail`/the inbox, newsletter unsubscribe. No single "find and delete/export everything about this person" across sign-ups, app databases, mail, files and the newsletter list.
- **Retention** (`public/privacy.html` §7, `public/security.html`): tool-call log 30 days, company activity 1 year, visitor totals 90 days, app logs 7 days, meeting audio/video 30 days (`skills/add-meetings/SKILL.md`), backups ~30 days, billing 7 years. App data and sign-ups: until the founder deletes them (no retention setting).

### Security, access, audit

- **Encryption**: TLS everywhere; Cloudflare at-rest encryption; secrets and tokens also AES-256-GCM with our key, bound to the company (`public/security.html`).
- **Roles**: owner / admin / member per company, one permission check (`src/platform/members.ts`); only the owner moves live money; apps see `user.team` for app auth.
- **Sign-in**: Google, Microsoft or an emailed link. No own MFA for founders (relies on the identity provider; the email link is one factor). Admin: Google + passkey, tokens 30 days, every admin call logged (`src/platform/admin.ts`).
- **Audit logs**: company activity (who, which app, what; 1 year; `members activity`), tool-call log (30 days), admin log (`admin_audit`).
- **Approvals (cards)**: live Stripe writes, social posts, email replies from meeting notes, ad campaigns, company deletion, wallet cap raises wait for the founder's click (`src/platform/cards.ts`, `public/security.html` "Money safeguards").
- **Breach notification**: the DPA promises 48 h to the founder. The privacy page has the same promise, and the steps are in [breach-runbook.md](breach-runbook.md); `/status` has an incident history (`src/platform/incidents.ts`).
- **Backups**: D1 Time Travel 30 days, app DB restore points, repo history; no restore tool for company DOs; files only the trash.
- **Open source** (AGPL-3.0): the code is auditable (DPA §8 uses it as evidence).

### Cookies, analytics, email

- **Analytics on founders' sites**: on by default, cookie-free, no third parties, a daily-salted visitor hash, no IP or user agent stored, totals 90 days (`src/capabilities/analytics/analytics.ts`). This fits the Dutch exemption for analytics with little privacy impact (B1): no banner, but it must be explained, which the privacy template does. Firmkit's own site sets `op_src` (30 days, first-party) and a session cookie.
- **No consent banner tool**: `legal.md` tells the agent to remove third-party scripts (self-host fonts) rather than add a banner.
- **Email consent**: sign-up form says what the email is for and links /privacy; newsletters need double opt-in (`skills/start-my-business/signup-form.md`, `skills/grow/list.md`); List-Unsubscribe and one-click unsubscribe; cold email capped at 20 a day, one per address in 30 days, never after a no (terms §5, `outreach.ts`); a platform-wide hashed suppression list.

### AI features and the AI Act

- **Firmkit itself** "provides no AI of our own" (terms §2): the founder's agent is their own Claude/ChatGPT.
- **AI in apps**: Workers AI (text, vision, embeddings, Whisper / Nova-3 speech-to-text) and frontier models through AI Gateway (`src/capabilities/hosting/app-ai.ts`, `app-ai-frontier.ts`, `skills/start-my-business/ai-in-apps.md`). Prompts not stored at the gateway.
- **Text-to-speech is off** until `AI_TTS` = 1, explicitly for AI Act Art. 50 marking of synthetic audio (`app-ai.ts`, TODO.md "Later"); image generation waits for "moderation and marking".
- **AI notices that exist**: the support recipe's chat says "Answers are written by AI from our own information and can be wrong" (`skills/add-support/template.md`). Meeting notes are marked as platform-written (`meet-notes.ts`). `research/multiplayer-and-team.md` §7 plans an "AI" badge, a self-announcing notetaker, no emotion recognition or people scoring (keeps out of Annex III high-risk).
- **Not there**: an AI-notice rule in `ai-in-apps.md` for every app the agent builds with `"ai": true`; a list of AI uses per company; AI literacy material.

### Recording consent

- **Meetings** (`skills/add-meetings/SKILL.md`): recording off until the host starts it; everyone sees "This call is being recorded" and anyone can stop it; transcription only with recording; audio/video deleted after 30 days. The stricter "each participant clicks I agree" design is only in `research/multiplayer-and-team.md`.
- **A gap there**: once a host turns recording on, the transcript is made from the whole call, "also what was said before" (`skills/add-meetings/template.md`, `meet-events.ts` `meterTranscript`). People are told, but only after they said it.
- **Phone** (`skills/add-phone/`): call recording off by default; when on, the caller hears "This call may be recorded" first. Voicemail is always recorded and transcribed by Twilio (US). The call log has no retention period.

### Hosting rules (DSA)

- A report form at `/report`, linked in the footer, for ads **and hosted pages**, with a receipt, a decision and statements of reasons (DSA Art. 16 and 17: `src/capabilities/ads/ads-notice.ts`, `src/worker.ts`). Pages themselves are decided by hand. `research/ads-legal.md` still lists this as missing; it is built.
- Ads carry the beneficiary and payer (Art. 26/39, `ads-meta.ts`). The current terms still say "email support"; the 2027-02-01 terms link the form.

### Planned already

- TODO.md item 16 (Trust): short-lived cookies listed, `/dpa` and `/security` to the BV, a signable BV DPA, EU data location and a checkable /security page for MKB.
- TODO.md "Later": EU data residency; TTS after Art. 50 marking; "privacy kit" in Multiplayer 4+.
- `research/multiplayer-and-team.md` §7: DPIA template and employee privacy notice with the team feature, works-council (OR, WOR art. 27) template, retention per channel, company export.

## B. What a small Dutch startup must do, December 2026

### B1. GDPR (AVG)

In force:

- **Privacy statement** (Art. 13/14): who you are, purposes and legal bases, recipients, transfers, retention, rights, the right to complain to the AP. [K, [GDPR](https://eur-lex.europa.eu/eli/reg/2016/679/oj)]
- **Register of processing** (Art. 30): under 250 staff too, if you regularly process personal data such as customer data; the government says that is most businesses. [R, [Ondernemersplein](https://ondernemersplein.overheid.nl/verwerkingsregister-bijhouden/)]
- **A contract with each processor** (Art. 28). [S, [EDPB](https://www.edpb.europa.eu/sme/learn-the-basics/data-controller-or-data-processor_en)]
- **DPIA** when the risk is likely high; the AP lists 17 kinds, such as health data, employee monitoring, location, profiling. [R, [Staatscourant 2019, 64418](https://zoek.officielebekendmakingen.nl/stcrt-2019-64418.html)]
- **Requests** from people: answer within a month, two more for complex ones. [S, [EDPB](https://www.edpb.europa.eu/sme/be-compliant/respect-individuals-rights_en)]
- **Breaches**: to the AP within 72 hours unless a risk is unlikely, through its form; keep a log of all of them. [S, [AP](https://www.autoriteitpersoonsgegevens.nl/en/themes/security/data-breaches/data-breach-this-is-what-you-have-to-do)]
- **DPO**: only when the core business is large-scale monitoring or sensitive data. [S, [Commission](https://commission.europa.eu/law/law-topic/data-protection/information-business-and-organisations/obligations_en)]
- **Cookies** (Telecommunicatiewet 11.7a): functional cookies and analytics with little privacy impact need no consent, but must be explained. [R, [Ondernemersplein](https://ondernemersplein.overheid.nl/gebruik-van-cookies-op-uw-website)]
- **Marketing email** (Tw 11.7): provable opt-in, except your own similar products to existing customers with an opt-out each time. [S, older [ACM](https://www.acm.nl/sites/default/files/old_publication/publicaties/13601_beslissing-op-bezwaar-daisycon-2014-11-07.pdf) source]
- **Recording calls**: tell people at the start; a line on the website isn't enough. Consent isn't always needed if another legal basis fits. [S, [AP](https://www.autoriteitpersoonsgegevens.nl/en/themes/internet-and-smart-devices/advertising/telemarketing)]

Coming, not law yet:

- **Register exemption** (Omnibus IV): under 1,000 staff, a register only for high-risk processing or where a DPO is needed. Parliament voted on 24 Nov 2026; no Council adoption or publication found. [R, [Council document](https://data.consilium.europa.eu/doc/document/ST-16409-2026-INIT/en/pdf)] So **don't sell the register as the main feature**: many founders may soon not need one. The data map behind it stays useful for the privacy statement and for requests.
- **Digital Omnibus** (GDPR and cookies): the Council agreed its position on 21 Oct 2026, Parliament hadn't by 20 Nov. [R, [Legislative Train](https://www.europarl.europa.eu/legislative-train/spotlight-JD26/file-digital-package)] The Council wants 96 hours, only for high-risk breaches. [R, [Council text](https://data.consilium.europa.eu/doc/document/ST-14532-2026-INIT/en/pdf)] Until then: 72 hours.

### B2. EU AI Act

The AI omnibus is law: Regulation (EU) 2026/1744, published 24 July 2026. [R, [Legislative Train](https://www.europarl.europa.eu/legislative-train/package-digital-package/file-digital-omnibus-on-ai)] Dates after it [R, [Art. 113](https://ai-act-service-desk.ec.europa.eu/en/ai-act/article-113)]:

| Since / from | What |
|---|---|
| 2 Feb 2025 | Banned uses (Art. 5), AI literacy (Art. 4) |
| 2 Aug 2026 | Most rules, including transparency (Art. 50) |
| 2 Dec 2026 | End of the delay for marking output (Art. 50(2)) of systems already on the market before 2 Aug 2026 [R, [Art. 111](https://ai-act-service-desk.ec.europa.eu/en/ai-act/article-111)] |
| 2 Dec 2027 | High-risk uses, Annex III (hiring, education, credit, biometrics) |
| 2 Aug 2028 | High-risk AI in regulated products, Annex I |

- **Role**: who builds an AI system, or has it built, and offers it under their own name is its **provider**; who uses one at work is a **deployer** (Art. 3) [K]. So a founder whose app has a branded chatbot on someone else's model may well be a provider. The model's maker stays responsible for the model.
- **Art. 50** [R, [text](https://ai-act-service-desk.ec.europa.eu/en/ai-act/article-50)]. Provider: tell people they are dealing with AI unless it's obvious (1); mark generated audio, images, video **and text** machine-readably, as far as technically feasible, not for assistive standard editing (2). Deployer: disclose deepfakes, and AI text that informs the public on matters of public interest, unless a person reviewed it and someone carries editorial responsibility (4). At the latest at first contact (5).
- **Code of practice** on marking and labelling: final since June 2026, voluntary. [S, [Commission](https://digital-strategy.ec.europa.eu/en/policies/code-practice-ai-generated-content)]
- **AI literacy**: take measures to support your staff's knowledge of AI; no set level. [R, [Art. 4](https://ai-act-service-desk.ec.europa.eu/en/ai-act/article-4)]
- **Fines**: up to €15M or 3% for Art. 50; for SMEs the lower of the two. [S, [Art. 99](https://ai-act-service-desk.ec.europa.eu/en/ai-act/article-99)]
- **Dutch supervisor**: AP and RDI, in a draft bill of April 2026; no sign that it passed. [R, [Rijksoverheid](https://www.rijksoverheid.nl/actueel/nieuws/2026/04/20/kabinet-zet-stap-met-toezicht-op-europese-ai-regels)]

### B3. ISO 27001

- Voluntary. Usually a customer asks for it. An ISMS needs a scope, a risk assessment, a Statement of Applicability, an internal audit and a management review [K, [ISO](https://www.iso.org/standard/27001)]; Annex A has 93 controls (37 organisational, 8 people, 14 physical, 34 technological) [S, [Drata](https://drata.com/grc-central/iso-27001/controls)].
- Cost: the sources conflict. €2,000–4,000 for the external audit [S, [Ondernemersplein](https://ondernemersplein.overheid.nl/iso-en-nen-certificering-voor-uw-bedrijf/)]; €20,000–80,000 for the first year all-in, says a vendor [S, [Orbiq](https://www.orbiqhq.com/nl/compliance-automatisering/iso-27001-certificering-verkrijgen)]. A few months to over a year [S, [LRQA](https://www.lrqa.com/nl-be/iso-27001/procedure-duur-kosten/)].
- Suppliers' certificates are evidence about the supplier, not a certificate for you. Cloudflare has ISO 27001:2022, 27701 and 27018 [R, [Cloudflare](https://www.cloudflare.com/trust-hub/compliance-resources/iso-certifications/)]; Stripe has PCI Level 1 and yearly SOC 1 and 2 reports [R, [Stripe](https://docs.stripe.com/security)]. They help with physical, data centre and network controls. Access, code, settings, staff, suppliers and incidents stay the founder's. Firmkit sits in between **without a certificate**, so an auditor will look at it as a supplier.

### B4. NIS2: the Cyberbeveiligingswet (Cbw)

- In force since 15 Aug 2026. [R, [RDI](https://www.rdi.nl/actueel/nieuws/2026/08/15/de-cyberbeveiligingswet-treedt-in-werking)]
- In a covered sector from 50 staff, or above €10M. At any size: DNS providers, TLD registries, trust services, public electronic communications networks and services. [R, [NCSC](https://www.ncsc.nl/cyberbeveiligingswet-nis2/valt-mijn-organisatie-onder-de-cyberbeveiligingswet-nis2)] Founders can check with the [self-assessment](https://regelhulpenvoorbedrijven.nl/NIS-2-NL/).
- A small startup usually feels it only through customers in scope, who pass requirements on to suppliers. [S, [NCSC](https://www.ncsc.nl/cyberbeveiligingswet-nis2/de-cyberbeveiligingswet-en-toeleveranciers)]

### B5. Also relevant

- **Website details** (BW 3:15d): name, address, email, KvK and VAT number. [S, [Ondernemersplein](https://ondernemersplein.overheid.nl/wetten-en-regels/regels-voor-online-verkoop/)]
- **DSA**: every host of other people's content needs notice and action, at any size [R, [Art. 16](https://www.springlex.eu/en/packages/dsa/dsa-regulation/article-16/)]: Firmkit, and a founder whose app shows users' content.
- **Accessibility Act**: service companies under 10 staff and up to €2M are exempt. [S, [Taylor Wessing](https://www.taylorwessing.com/en/insights-and-events/insights/2025/09/european-accessibility-act-requirements-for-e-commerce-services)]
- **Cyber Resilience Act**: vulnerability reporting since 11 Sep 2026, the rest from 11 Dec 2027 [R, [Commission](https://digital-strategy.ec.europa.eu/en/policies/cra-summary)]. For products with digital elements; a purely hosted service is generally not one, a downloadable app can be [S, [guidance](https://eur-lex.europa.eu/eli/C/2026/6013/oj/eng)].

## C. Obligation by obligation

Legend: **Covered** = Firmkit does it today. **Auto (S/M)** = the platform or agent could do it for the founder with little work (S up to 3 days, M 1–2 weeks). **Founder** = stays the founder's job; Firmkit can at most remind or give a template.

### GDPR / AVG

| Obligation | Status | Today | What Firmkit could add |
|---|---|---|---|
| Processor agreement with Firmkit (Art. 28) | **Covered** | `/dpa`, part of the terms | Signable PDF as the BV with the founder's company name filled in (TODO.md item 16) — S |
| Processor agreements with the founder's other processors (Stripe, own tools) | Partly | Stripe's DPA is part of Stripe's terms | List them in the register (below) with links to each provider's DPA — S |
| Sub-processor list | **Covered** | `/security` | Keep it in sync with the 2027-02-01 text (Twilio, RealtimeKit, Turnstile) |
| Privacy statement (Art. 13/14) | Partly | `legal.md` template, filled by hand with `[CONFIRM]` | **Generate it from the company's real data flows**: apps' `openpolsia.json` features (`ai`, `meet`, `phone`, `auth`, `email`), sign-up forms and their fields, Stripe on/off, newsletter, analytics, third-party scripts found in the site; regenerate on deploy when a flow changes — M |
| Register of processing (Art. 30; may soon fall away for most, B1) | **Not** | – | **Generate it** from the same data: per activity the purpose, categories of data and people, recipients (sub-processors), transfers, retention, security measures (link to /security). A document in the company (`writeFile`) and a page — S |
| Recording and transcribing meetings | Partly | Off by default, everyone sees it | Only transcribe from the moment recording starts, or say it when people join — S–M |
| Data subject requests (access, deletion, copy; 1 month) | Partly | Founder's own data self-serve; end users' data tool by tool (`deleteSignups`, `queryAppDb`, mail, files) | **One tool `personData(email)`**: find, export (JSON) and delete everything about one address across sign-ups, app databases (tables with an email column), mail, newsletter list, files index, meeting notes; plus a request log with the one-month deadline as a card — M |
| Retention limits (Art. 5(1)(e)) | Partly | Platform data has periods; app data and sign-ups none | A retention setting per app table / sign-ups ("delete after N months") run by the daily upkeep alarm — S–M |
| Security of processing (Art. 32) | Mostly | Encryption, roles, audit, backups, `/security` | MFA (passkey) for founders and members; restore tool for company DOs — M |
| Breach: processor tells controller without delay | **Covered** (48 h in the DPA) | [breach-runbook.md](breach-runbook.md) | An incident flag that emails every affected owner — S |
| Breach: controller reports to the AP within 72 h, tells people if high risk, keeps a breach log | **Founder** | – | A breach-log document and a pre-filled AP meldloket draft when Firmkit's notice lands (agent fills what happened, data, people affected) — S |
| DPIA when required | **Founder** | DPA promises the information | DPIA template pre-filled for the risky features Firmkit offers (call recording/transcription, AI on customer data, employee monitoring with teams) — S per template |
| Data location / transfers | Partly | D1 and R2 in Western Europe, company objects unpinned, US sub-processors with SCCs/DPF | **EU jurisdiction** for D1, R2 and company DOs (new companies; existing ones by a move), honour `jurisdiction("eu")` in apps; an EU-only switch that also keeps frontier models off — L |
| Cookies (Tw 11.7a) | **Covered** for Firmkit's analytics | Cookieless counts; `legal.md` removes third-party scripts | A check on deploy that flags third-party scripts/fonts in a site — S |
| Email consent (Tw 11.7) | **Covered** | Double opt-in, unsubscribe, cold-email limits, suppression | – |
| DPO | **Founder** (rarely needed) | – | – |

### AI Act

| Obligation | Status | Today | What Firmkit could add |
|---|---|---|---|
| Art. 50(1): people know they talk to an AI (chatbots, phone/voice agents) | Partly | Support chat notice; nothing general | **A rule in `ai-in-apps.md`**: an app that talks to people says it's AI before the first answer; an eval checks it — S |
| Art. 50(2): machine-readable marking of synthetic audio/image/video/text | **Partly** | Audio and images: not offered (TTS off, no image generation). **Text: apps can already generate it, unmarked** | A marker on AI text an app returns (a header or a data attribute, following the code of practice); decide first which apps need it (support answers, not standard editing). When TTS and images open: marking by the platform on every output — S, then M |
| Art. 50(4): disclose deepfakes; AI text published on matters of public interest | Mostly | Posts and replies wait for the founder's approval (human editorial control) | Ads/creatives rule: realistic AI people or scenes are labelled (in `research/ads-legal.md`, not yet in the skill) — S |
| Art. 4: AI literacy of staff | **Founder** | – | A one-page "AI use in this company" doc and a 15-minute briefing, generated from the company's AI uses — S |
| Inventory of AI uses (good practice, needed to know one's role) | **Not** | – | Listed in the register: which app uses which model, for what, provider vs deployer — S (same generator) |
| High-risk (Annex III: hiring, credit, education, etc.) | **Founder** | No features that score people | Keep it out by design (`research/multiplayer-and-team.md` §7); warn in `businessFit` when a founder's business is in an Annex III area — S |
| Prohibited practices (Art. 5) | **Founder**; nothing built in does this | No emotion recognition or scoring in our own features; founders' apps are theirs | Prompt rule + eval — S |

### ISO 27001

| Need | Status | Firmkit could |
|---|---|---|
| ISMS: scope, risk assessment, Statement of Applicability, policies, internal audit, management review | **Founder** | Starter ISMS pack: scope text, risk register pre-filled with Firmkit-hosted risks, SoA marking which Annex A controls are inherited from Firmkit/Cloudflare/Stripe — M |
| Evidence for inherited controls | Partly | `/security`, `/dpa`, open source, activity log | A per-company **evidence export**: members and roles, activity log, tool-call log, backups, sub-processors, Cloudflare/Stripe certificates links — S |
| Firmkit's own certification | **Not** | – | Only when MKB/B2B customers ask; not before the BV and some revenue |

### NIS2 (Cyberbeveiligingswet)

| Need | Status | Firmkit could |
|---|---|---|
| Scope check | **Founder** | A 3-question check in `businessFit` (sector, staff, turnover) — S |
| Supply-chain questions from in-scope customers | Partly | `/security`, `/dpa` | The same evidence export and a filled security questionnaire — S |

## D. What to do, in order

Effort is my estimate from reading the code, not a plan: S up to 3 days, M 1–2 weeks, L 3 weeks or more.

**For founders, value against effort**

| # | What | Value | Effort |
|---|---|---|---|
| 1 | AI notice rule and eval in `ai-in-apps.md` | High: a duty since 2 Aug 2026, for every AI app | S |
| 2 | **Compliance pack**, a skill: reads the company's apps, forms and providers; writes the privacy statement, the register, the list of AI uses, a breach log and a DPIA check as company documents | High: the thing a founder would notice | M (a first version as a skill only: S) |
| 3 | DPA to download and sign, in the BV's name | High for B2B: the first thing a customer's IT or legal asks | S |
| 4 | Transcribe only what is said after recording starts, or say so at the door | Medium to high: recordings are sensitive | S–M |
| 5 | Evidence export: members, roles, activity, backups, sub-processors and their certificates | Medium: security questionnaires, ISO, NIS2 supply chain | S–M |
| 6 | Everything about one person: find, export, delete across sign-ups, apps, mail, files | Medium now, grows with customers | M |
| 7 | Retention setting for sign-ups and app data | Medium | S–M |
| 8 | EU storage for new companies (`jurisdiction: "eu"`) | High for MKB and government, low for most first founders | L: company objects, files and platform database each need a new home |
| 9 | Passkeys for founders | Medium | M |
| 10 | ISO 27001 for the BV | Low until a customer pays for it | L, plus yearly cost |

EU storage alone doesn't make it "EU only": Resend, Twilio, Google and the US AI models stay outside. Don't promise that.

**The founder keeps**: choosing purposes and legal bases, checking the texts, deciding on and reporting breaches to the AP, the DPIA's judgement, the ISMS itself, contracts with tools outside Firmkit. Never say "compliant" on the site: say "the paperwork drafted from your real data".

## E. Not checked

- Whether the live D1 and R2 were made with a jurisdiction: not visible in the repo. `/security` says EU-only storage isn't there.
- The AP's pages, in a browser: the [S] items. Omnibus IV's publication date. The state of the Dutch AI bill.
