# Texting assistants already open Firmkit to phone founders

7 December 2026. A founder who lives on their phone can use Firmkit today in two ways. They can text it through **Pally** or **Poke**, or they can talk to it in the **Claude** app, including voice mode. A founder has already run Firmkit through Pally. Pally signs in as a CIMD client ([Pally OAuth client doc](https://agent.pally.com/integrations/mcp/oauth-client.json)). Poke documents that DCR servers "work automatically" ([Poke: MCP Servers](https://poke.com/docs/mcp-servers)). Claude takes a custom connector on every plan, Free included (one connector). It syncs to the iOS and Android apps and to voice mode ([Claude Help](https://support.claude.com/en/articles/11175166-getting-started-with-custom-connectors-using-remote-mcp), [Claude voice mode](https://support.claude.com/en/articles/11101966-using-voice-mode)). Several more take Firmkit by URL with no approval from anyone: Notis, Lindy (iMessage and SMS), Manus, Gemini (US only), Le Chat and most no-code agent builders. ChatGPT is the big gap. You can add a custom server on the web only, and only Business and Enterprise users get write access, so most phone users will only reach Firmkit once it is in the ChatGPT directory. Voice devices are not ready yet. Alexa+ and Meta AI take MCP only through developer previews. Siri has no MCP. Firmkit's choice of OAuth 2.1 with both DCR and CIMD covers every client that documents its sign-in. Four gaps remain. Firmkit does not advertise `offline_access`. It has no long-lived static token for header-only clients. It has no phone-specific guide pages. And it has no "Add to Poke" button.

How to read this report: "(per Pally)" marks a claim from Pally's comparison pages about its competitors. "Unverified" means the research found no primary source. Firmkit's address is `https://firmkit.cc/mcp`.

## Texting assistants: four take any MCP server, and Poke pays for recipes

There are now dozens of texting assistants. Five let a user add an outside MCP server: Pally, Poke, Notis, Town and Instinct (Instinct per Read AI's guide, not its own docs; correction of 7 Dec, see the table). Folk claims it but does not say how. Tab shows no MCP. WhatsApp is the hard channel. Meta's Business API terms have barred general-purpose AI assistants since 15 Jan 2026 ([TechCrunch](https://techcrunch.com/2025/10/18/whatssapp-changes-its-terms-to-bar-general-purpose-chatbots-from-its-platform/)). So Pally links the user's own WhatsApp account instead, and Poke offers WhatsApp only "in some markets".

**Pally** is the proven path. You add a server by texting its address, or by naming a well-known app. Since 27 Oct 2026 the changelog reads: "Connect a custom MCP server by its address in chat, and Pally uses the tools it offers." Pally asks for a key when a server needs one, and it strips any key you paste into chat ([Pally changelog](https://pally.com/changelog.md)). Its OAuth client is a CIMD document: the `client_id` is its own URL, it is a public client with PKCE, and it asks for refresh tokens ([Pally OAuth client doc](https://agent.pally.com/integrations/mcp/oauth-client.json)). There is no add-server deep link and no developer program. The nearest thing to a listing is that Pally connects "by name for well-known apps" ([Pally changelog](https://pally.com/changelog.md)).

**Poke** is the easiest to build a button for. Its form `https://poke.com/integrations/new` takes `name`, `url` and `apiKey` as query parameters. A DCR server connects by OAuth with no extra steps ([Poke: MCP Servers](https://poke.com/docs/mcp-servers)). Poke's **Kitchen** lets anyone publish a Recipe: onboarding context, a first message and the MCP servers it needs, behind a share link `poke.com/r/<code>`. Published recipes are "eligible for payouts" by unique users, paid via Venmo ([Poke: Creating Recipes](https://poke.com/docs/creating-recipes)). No other texting assistant has a self-serve, consumer-facing listing like this.

| Assistant | What it is | Channel | Custom MCP and how to add | Sign-in | Directory for us | Audience and stage | Price | Contact or partner route |
|---|---|---|---|---|---|---|---|---|
| **Pally** | General personal assistant ([Pally facts](https://pally.com/ai)) | iMessage/RCS, SMS fallback, WhatsApp (own account), Telegram, calls, email, web dashboard | **Yes.** Text the server address, or name the app ([changelog](https://pally.com/changelog.md)) | **CIMD** client, PKCE, refresh tokens ([client doc](https://agent.pally.com/integrations/mcp/oauth-client.json)). DCR fallback unverified. Key or "secure page" for API keys | None. "By name for well-known apps" is the closest | Consumers. YC-backed; $5.2M seed, Aug 2026 ([dealroom](https://dealroom.co/news/143591-pally-raises-5-2m-seed-for-an-ai-assistant-that-lives-in-your-texts/)). Waitlist when full since Dec 2026 ([changelog](https://pally.com/changelog.md)) | Free; Cloud Mac $95/mo; VIP $1,000/mo ([pricing](https://pally.com/pricing)) | No developer email or form. Public co-founders: Haz Hubble, Wyatt Lansford ([runtimewire](https://runtimewire.com/article/pally-raised-5-2-million-ai-assistant-text-messages)) |
| **Poke** | Personal assistant, owned by Cognition since Jul 2026 ([TechCrunch](https://techcrunch.com/2026/07/24/why-cognition-bought-poke-ai-personality-is-becoming-a-competitive-advantage/)) | iMessage, SMS, Telegram, WhatsApp in some markets, RCS ([llms.txt](https://poke.com/llms.txt)) | **Yes.** Web form, prefilled link, or `npx poke@latest mcp add` ([docs](https://poke.com/docs/mcp-servers)) | **DCR** automatic. OAuth without DCR needs a client id. API key as Bearer. CIMD not mentioned | **Kitchen Recipes**, share link plus payouts ([docs](https://poke.com/docs/creating-recipes)) | Consumers; "hundreds of thousands" of users, 100M+ messages in 3 months ([TechCrunch](https://techcrunch.com/2026/07/24/why-cognition-bought-poke-ai-personality-is-becoming-a-competitive-advantage/)) | Free; Pro $19; Ultra $199 (third-party, unverified on poke.com) ([OpenAssistant](https://openassistant.us/blog/best-ai-assistants-you-can-text)) | Self-serve Kitchen. No developer email found |
| **Notis** | "AI intern" with 2,000+ Composio apps ([llms.txt](https://www.notis.ai/llms.txt)) | WhatsApp, iMessage, Telegram, Slack, email | **Yes.** Portal: Integrations > Add MCP, or tell Notis in chat ([help](https://help.notis.ai/get-started/integrations/mcp.md)) | OAuth only if the server lets apps "set themselves up" (reads as **DCR**). Or headers. HTTPS, one key max | Its catalog is Composio | Prosumers | Free CLI; $20/mo, or $13/mo billed yearly ([llms.txt](https://www.notis.ai/llms.txt)) | Support chat, notis.ai/?contact=support |
| **Town** | Work assistant for founders and teams ([integrations](https://www.town.com/integrations)) | iMessage, RCS, WhatsApp replies, Telegram, Slack, email, iOS/Mac (per Pally) ([Pally vs Town](https://pally.com/compare/pally-vs-town)) | **Yes.** "Connect any MCP server from a URL" ([integrations](https://www.town.com/integrations)) | Unverified | **126-item curated directory**, mostly "official MCP server" entries | Founders and teams | Free plan, team plans | "Get in touch" / "tell us what's missing" on the integrations page |
| **Folk** | AI friend and character feed ([llms.txt](https://www.folk.com/llms.txt)) | iOS, web, iMessage, Telegram, WhatsApp by region | Claims "any MCP-compatible tool"; steps unpublished. Unverified | Unverified | None found | Consumers | Free; Pro $9.99/mo (per Pally) ([Pally vs Folk](https://pally.com/compare/pally-vs-folk)) | None found |
| **Lindy** | "AI employee" and executive assistant ([docs](http://docs.lindy.ai/)) | iMessage, SMS, calls, Slack, email ([iMessage docs](https://docs.lindy.ai/features/imessage-sms)) | **Yes.** Integrations > + Add > MCP, paste URL ([docs](https://docs.lindy.ai/integrations/mcp)) | OAuth sign-in prompt; or bearer, header, query param | No third-party marketplace found | Professionals, teams | $29.99/mo (per Pally) ([Pally vs Lindy](https://pally.com/compare/pally-vs-lindy)) | Partner Program is referral/affiliate only ([terms](https://www.lindy.ai/partner-terms)) |
| **Fo (Wajo)** | Assistant with own inbox, number and card (per Pally) ([Pally vs Fo](https://pally.com/compare/pally-vs-fo)) | SMS/RCS, phone, Telegram, Slack ([llms.txt](https://wajo.ai/llms.txt)) | Partly. Authored connectors take API key, Bearer, Basic, client credentials. OAuth services are "platform-curated" ([llms-full](https://wajo.ai/llms-full.txt)) | **No user OAuth.** Needs a static token | Curated | Consumers; launched Aug 2026 | Fo Mini free; OG Fo invite-only (per Pally) | None found |
| **Instinct** | Invite-only assistant ([Sacra](https://sacra.com/c/instinct/)) | SMS, iMessage, RCS, WhatsApp, calls | **Yes, per Read AI**: "In Instinct, open your connected apps and add a new connection or MCP server", enter the URL, sign in ([Read AI guide](https://www.read.ai/resources/read-ai-to-instinct), seen 7 Dec 2026). Pally's comparison page says no; that is outdated or wrong. Untested with Firmkit | OAuth sign-in (per Read AI); DCR or CIMD unverified | Connected apps; no public listing route found | Reported $10B valuation ([Fortune](https://fortune.com/2026/09/30/noah-shinn-instinct-ai-assistant-meta-muse-alexandr-wang-tech-series-c-ai-agent-mark-zuckerberg/)); popular with founders | Free | None found |
| **Tab** | Assistant with own number, computer, wallet ([TechCrunch](https://techcrunch.com/2026/10/07/another-personal-ai-assistant-has-launched-meet-tab-which-emerged-from-stealth-with-a-300m-valuation/)) | iMessage, WhatsApp | No MCP found | n/a | n/a | Private beta; $300M valuation | Unknown | n/a |
| **ChatGPT Dots** | OpenAI's texting agent ([MacRumors](https://www.macrumors.com/2026/09/29/openai-launches-dots/)) | iMessage, RCS (not SMS) | Unverified whether custom MCP plugins work by text | n/a | n/a | Limited beta, US Pro only ([Digital Trends](https://www.digitaltrends.com/computing/openai-now-lets-you-text-your-chatgpt-dot-agent-to-get-things-done/)) | ChatGPT Pro | Via OpenAI |
| **Meta Muse** | Meta's assistant | Web, iOS, Android, WhatsApp | "Approved connectors only" (per Pally) ([Pally vs Muse](https://pally.com/compare/pally-vs-muse)) | Unknown | Via Meta AI Connectors (see voice section) | Limited test, US/Canada | Free (per Pally) | Meta developer preview |
| **Claude Duet** | Anthropic research preview | Own app and claude.ai, not SMS | Claude Marketplace connectors, "Partial" (per Pally) ([Pally vs Duet](https://pally.com/compare/pally-vs-claude-duet)) | As Claude | Claude directory | Waitlist, US Pro/Max | Claude plans | Via the Claude directory |

The rest have no MCP surface that the research could find. That covers Arlo, Martin, Tomo, Ohai and Sidekicks: each is marked "No" (per Pally), and none mentions MCP on its own site ([Arlo](https://www.arlo.sh/llms.txt), [Tomo](https://tomo.ai/llms.txt), [Ohai](https://ohai.ai/llms.txt), [Sidekicks](https://sidekicks.chat/llms.txt)). It also covers Kiwi (aggregator sources only, [agentplaybox](https://agentplaybox.com/news/kiwi-proactive-ai-assistant-texts-you-first/)), Carly (an MCP server, not a client, [llms.txt](https://www.usecarly.com/llms.txt)), Airbots, Ollie, Fambot, Maverick, Ask Proxy, Caddy and Orbits. TechCrunch's full list of these could not be read ([aichief mirror](https://aichief.com/news/all-the-ai-agents-that-can-live-in-your-text-messages/)). Self-hosted OpenClaw and Hermes Agent support MCP (per Pally) ([Pally vs OpenClaw](https://pally.com/compare/pally-vs-openclaw)), but they are for technical users.

## Mainstream apps: Claude is the only full path inside a phone app

Three big apps take a custom remote MCP server that then works on the phone: Claude, Gemini and ChatGPT. None lets you add a custom server inside its native app. Claude is the best fit for a non-technical founder. It works on the Free plan, worldwide, with writes, and in voice. Gemini is limited to the US. ChatGPT gives consumers no way to add a custom server.

| App | Channel | Custom MCP and how to add | Sign-in | Directory | Audience | Plans and price | Route |
|---|---|---|---|---|---|---|---|
| **Claude** | iOS, Android, web, desktop, voice, Apple Watch | **Yes.** Customize > Connectors > Add custom connector on web/desktop, then it syncs to the apps. Mobile install of connectors is beta ([Use connectors](https://support.claude.com/en/articles/11176164-use-connectors-to-extend-claude-s-capabilities)) | **CIMD, DCR** or own client. Requests `offline_access` if listed in `scopes_supported` ([Claude Help](https://support.claude.com/en/articles/11175166-getting-started-with-custom-connectors-using-remote-mcp)) | **Connectors Directory**, self-serve, auto-listed as Community, browsable on mobile ([submission](https://claude.com/docs/connectors/building/submission)) | No 2026 figure found | Free (1 custom connector), Pro, Max, Ultra, Team, Enterprise. Team/Enterprise: owners add | Directory submission. **Firmkit already submitted** (see `research/distribution-plan.md`) |
| **ChatGPT** | iOS, Android, web, voice | **Web only.** Plugins > + > Add custom MCP server. Pro: read/fetch only. Full MCP: Business, Enterprise/Edu admins ([OpenAI Help](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)) | OAuth; needs refresh tokens and `offline_access`. Prefers CIMD, DCR works (secondary source) ([DEV](https://dev.to/kinzarra/chatgpt-mcp-how-to-add-an-mcp-server-now-that-developer-mode-is-gone-4ia)) | **Plugin directory**, reviewed, 14 to 90 days reported ([community](https://community.openai.com/t/app-review-process-timelines-for-chatgpt-app-store/1378947)) | ~900M weekly users, Feb 2026 ([Wikipedia](https://en.wikipedia.org/wiki/ChatGPT)) | Free/Plus cannot add custom servers | platform.openai.com/plugins ([guidelines](https://developers.openai.com/plugins/plugin-guidelines)). Firmkit waits on the ID check and a reviewer login |
| **Gemini** | Android, iOS, web | **Yes**, in the web app, also in a phone browser at gemini.google.com > Settings > Connected Apps > Add a custom app. Then works in the mobile app ([Gemini Help](https://support.google.com/gemini/answer/17209137?hl=en&co=GENIE.Platform%3DAndroid)) | **DCR**; manual credentials as fallback. CIMD not mentioned | Connected Apps Platform, apply to a preview ([LaunchList](https://getlaunchlist.com/directories/mcp-directories)) | 1B+ monthly users, Aug 2026 ([Google](https://blog.google/innovation-and-ai/products/gemini-app/one-billion-monthly-users/)) | US, 18+, personal account, English only; no paid plan named | Apply; no reply seen in 2 weeks by one applicant |
| **Le Chat / Vibe** (Mistral) | Web, iOS, Android | **Yes.** Connectors > + Add Connector > Custom MCP Connector ([Mistral docs](https://docs.mistral.ai/le-chat/knowledge-integrations/connectors/mcp-connectors)). Use on mobile unverified | OAuth 2.1 with **DCR**, bearer, basic | Curated directory; BD conversation ([Tallyfy](https://tallyfy.com/how-to-list-mcp-server-mistral-le-chat)) | Not found | Free, Pro, Student: owner is admin | Mistral BD; a sign-up flow exists per its terms ([terms](https://legal.mistral.ai/terms/connectors-terms)) |
| **Grok** | Web; apps "soon" (unverified) | **Yes.** grok.com/connectors > New Connector > Custom ([Grok docs](https://docs.grok.com/grok/connectors)) | "Complete any required authentication"; no detail | Catalog; no public submission. Grok Bot Marketplace listed as dofollow ([LaunchList](https://getlaunchlist.com/directories/mcp-directories)) | Not found | All users | **Firmkit already submitted** |
| **Perplexity / Comet** | Web, Mac, Windows; Comet on iOS/Android | **Yes** on web/desktop: Plugins > Add custom > Remote ([Perplexity Help](https://www.perplexity.ai/help-center/en/articles/13915507-adding-custom-remote-connectors)). Comet mobile conflicting | OAuth or API key | Curated | Not found | Pro, Max, Enterprise (vendor docs) ([Grain](https://support.grain.com/en/articles/16225125-perplexity)) | No public route |
| **Manus** | Web, desktop, iOS, Android | **Yes.** Connectors > Create > Add MCP by URL ([Manus docs](https://manus.im/docs/integrations/connectors)) | OAuth on first tool call ([Apify](https://docs.apify.com/integrations/manus)) | Catalog; route unknown | Not found | MCP on all plans, Free included | Business Partner Program is for resellers ([partner.manus.im](https://partner.manus.im/)) |
| **Copilot (consumer), Meta AI app, DeepSeek, Samsung** | Apps | **No** documented custom MCP ([Miloworks](https://www.miloworks.ai/ai-tools/microsoft-copilot/connectors)) | n/a | M365 Connectors Gallery is enterprise only | n/a | n/a | n/a |

Small iOS apps also act as MCP clients. **MCP Agent** takes "any remote MCP server" with OAuth 2.1 and works through Siri Shortcuts. You bring your own model key ([App Store](https://apps.apple.com/ai/app/mcp-agent/id6784016652?platform=mac)). Joey MCP Client and the Systemprompt client support OAuth too ([Joey](https://apps.apple.com/us/app/-/id6759186174), [Systemprompt](https://apps.apple.com/app/id6746670168)). They are for tinkerers, not our audience.

## No-code agent apps: most take a URL, few reach a phone

Most agent builders now take a remote MCP URL and run the OAuth sign-in themselves. So Firmkit works there without anyone's approval. Few have a phone surface that matters, and several are team tools that need an admin. Three of the products we looked at are gone: Relay.app shut down in Sept 2026 ([relay.app](https://relay.app/)), Arc closes on 22 Dec 2026 ([Arc](https://resources.arc.net/hc/en-us/articles/44412972248471-Arc-Sunset-Key-Dates-and-What-to-Expect)), and Typedream takes no new users ([Grigora](https://www.grigora.co/alternatives/typedream-alternative)).

| Product | Phone surface | How to add | Sign-in | Listing route | Audience |
|---|---|---|---|---|---|
| **Zapier** (MCP Client, beta) | Zapier mobile not researched | URL, Streamable HTTP or SSE, OAuth yes/no ([Zapier Help](https://help.zapier.com/hc/en-us/articles/38777069364109-Connect-remote-MCP-servers-to-Zapier-using-MCP-Client)) | OAuth | A public Zapier integration is native REST, not MCP; free, ~1 week review ([Zapier](https://docs.zapier.com/integrations/publish/public-integration)) | No-code builders |
| **Make** (MCP Client) | None found | "+ New MCP Server", URL ([Make docs](https://apps.make.com/c5ZhYquO55e90hoCJ0rzt)) | OAuth | "Verified remote MCP servers" list; route unverified | No-code builders |
| **n8n** | None | MCP Client node ([n8n](https://docs.n8n.io/integrations/builtin/credentials/mcp)) | **CIMD** first, **DCR** otherwise | Built-in registry; route unverified | Technical builders |
| **Gumloop** | Unverified | Customize > Connectors > Add Custom MCP ([Gumloop](https://docs.gumloop.com/nodes/mcp/custom_mcp_servers)) | Detects OAuth (RFC 8414) | Unverified | Ops teams; any plan |
| **Dust** | Unverified | Admin: Spaces > Tools > Add MCP server ([Dust](https://docs.dust.tt/docs/user-documentation/admins/tools-management/adding-an-mcp-server)) | **CIMD** if `client_id_metadata_document_supported`, else **DCR** | Unverified | Company teams |
| **Notion Custom Agents** | Agents usable on mobile; set up on desktop ([Notion](https://www.notion.com/help/mobile-custom-agents)) | Admin enables custom MCP; Business/Enterprise only ([Notion](https://www.notion.com/help/mcp-connections-for-custom-agents)) | OAuth or header | Pre-configured list; route unverified | Teams |
| **Relevance AI** | iOS and Android chat app ([docs](https://relevanceai.com/docs/get-started/chat/mobile-app)) | Agent > Tools > Add MCP > Connect my own ([docs](https://relevanceai.com/docs/integrations/mcp/mcp-client)) | Auth details | Presets; route unverified | Business teams |
| **Shortwave** | Mobile MCP unverified | AI integrations > Remote MCP server ([Shortwave](https://www.shortwave.com/docs/how-tos/using-mcp)) | OAuth | Unverified | Email power users |
| **Opera Neon** | Browser | Neon Do only ([Opera](https://www.operaneon.com/news/connect-opera-neon-to-mcp-servers)) | OAuth | n/a | Browser users |
| **Genspark** | Android, 5M+ downloads ([Play](https://play.google.com/store/apps/details?id=ai.mainfunc.genspark&hl=en)) | "Add new MCP server" form ([Help](https://www.genspark.ai/helpcenter/connectors-and-integrations)) | **Header only** for custom servers (no OAuth shown) | Catalog; some need allowlist | Consumers, prosumers |
| **Taskade** | Unverified | MCP Client in automations ([Taskade](https://www.taskade.com/learn/connect/mcp-client-integration)) | **Optional bearer only** | n/a | Small teams; every plan |
| **Agent.ai** | Unverified | MCP tab ([docs](https://docs.agent.ai/user/integrations)) | Unverified | n/a | Builders |

Two patterns matter for Firmkit. First, the CIMD-first clients (n8n, Dust) and the DCR-only clients (Poke, Notis, Gemini, Le Chat) both exist, so dropping either method would cut someone off. Second, Genspark, Taskade and Wajo take only a header token. Without a long-lived Firmkit token they cannot connect.

## Voice: Claude voice works now; Alexa and Meta need partner work

**Claude voice mode** is the one voice surface where Firmkit works for end users today. "Connected tools work the same way in voice mode as they do in text chat," on every plan, including on Apple Watch ([Claude voice mode](https://support.claude.com/en/articles/11101966-using-voice-mode)). Anthropic does not name custom connectors on that page. Community projects report that they work, and that voice gives up on a tool call after about 30 seconds. One project caps its tools at 25 seconds ([DEV](https://dev.to/honzapavel/i-wanted-to-talk-to-claude-code-on-my-runs-so-i-built-a-voice-connector-2f73), [GitHub](https://github.com/roykollensvendsen/claude-voice)). **ChatGPT Voice** gained plugin support on 23 Sep 2026. Approvals happen on screen only ([Unite.AI](https://www.unite.ai/openai-brings-plugins-to-live-voice-and-voice-to-work-in-chatgpt/)). Whether custom-URL servers run in voice is unverified, so the directory is the route. For **Gemini Live**, one secondary report says it calls MCP tools mid-conversation ([AlphaSignal](https://alphasignal.ai/news/google-s-gemini-live-gets-camera-triggered-images-and-mid-chat-app-control)). Google has not confirmed this for custom apps.

| Surface | Status | How | Sign-in | Audience | Route |
|---|---|---|---|---|---|
| **Claude voice** | **Works** | Connector added on web/desktop | As Claude | All Claude plans | None needed |
| **ChatGPT Voice** | Directory plugins likely; custom unverified | Plugins in Live voice ([Unite.AI](https://www.unite.ai/openai-brings-plugins-to-live-voice-and-voice-to-work-in-chatgpt/)) | As ChatGPT | 1.2B weekly users, Oct 2026 (third-party) ([learnaiplainly](https://learnaiplainly.net/ai-user-stats.html)) | ChatGPT directory |
| **Alexa+** | Developer preview; users cannot paste a URL | Build and certify an "MCP add-on" with the Alexa AI CLI ([Amazon](https://developer.amazon.com/docs/alexaplus/add-ons/mcp-toolkit-overview)) | **Static client only, no DCR**, PKCE S256, first `authorization_servers` entry only, `resource` must be the canonical URI; linking by QR or push ([Account linking](https://developer.amazon.com/docs/alexaplus/add-ons/mcp-toolkit-account-linking)) | 400M+ used "Alexa for Shopping" in 12 months ([Modern Retail](https://www.modernretail.co/technology/amazon-says-more-than-400m-customers-have-used-alexa-for-shopping-in-the-last-12-months/)) | developer.amazon.com/alexaplus; no application form found ([blog](https://developer.amazon.com/alexaplus/blogs/2026/07/alexa-plus-new-ways-to-build-experiences)) |
| **Meta AI Connectors** (app and glasses) | Developer preview | "Connect your service through an API or MCP server"; travels to glasses ([Meta](https://developers.meta.com/blog/meta-connect-recap/)) | Unknown | Meta AI: 1.2B monthly (third-party) ([learnaiplainly](https://learnaiplainly.net/ai-user-stats.html)) | Sign up at dev.meta.ai/products/connectors |
| **Sesame** | Preview, iOS and Android | "Users can also attach their own MCPs" ([TestingCatalog](https://www.testingcatalog.com/sesame-updates-voice-agents-with-their-own-computers/)) | Unknown | Small, new; glasses in 2027 | None found |
| **Siri** | **No** | Only via a native app with App Intents ([WWDC26](https://developer.apple.com/videos/play/wwdc2026/240/)) | n/a | n/a | n/a |
| **1-800-ChatGPT** | **No** | No account, so no connectors ([OpenAI Help](https://help.openai.com/en/articles/10193193-1-800-chatgpt-calling-and-messaging-chatgpt-with-your-phone)) | n/a | US/Canada | n/a |
| **Rabbit r1, Brilliant Labs, Bee, Friend** | **No** MCP client found ([rabbit](https://www.rabbit.tech/updates)) | n/a | n/a | Small | n/a |
| **Omi** | MCP server, not a client ([Omi](https://docs.omi.me/doc/developer/mcp/introduction)) | n/a | n/a | n/a | n/a |
| **Humane, Limitless** | Gone ([allaiwear](https://allaiwear.com/guides/humane-ai-pin-what-happened/), [CNBC](https://www.cnbc.com/2025/12/05/meta-limitless-ai-wearable.html)) | n/a | n/a | n/a | n/a |

Voice-agent platforms are a different case. Vapi, Retell and OpenAI Realtime all call remote MCP tools, but only a developer sets them up, per agent, with a static URL or header. Retell says it "doesn't run an interactive OAuth authorization flow" ([Retell](https://docs.retellai.com/build/single-multi-prompt/mcp), [Vapi](https://docs.vapi.ai/tools/mcp/configure), [OpenAI](https://openai.com/index/introducing-gpt-realtime/)). They could power a Firmkit phone number. They do not let a founder add Firmkit to an assistant they already call.

## Directories: two in-app stores matter; the rest are backlinks

The listings that put Firmkit one tap away on a phone are inside the apps. These are the **Claude Connectors Directory** and the **ChatGPT plugin directory**, plus a **Poke Recipe**. Developer registries help discovery by other tools and give a few dofollow links. Many of the backlink facts come from SEO guides that sell submission services (ToolFound, SaaSCity, LaunchList), tested Sept to Nov 2026. Treat them as soft.

| Directory | Who sees it | Cost | Link value | Notes |
|---|---|---|---|---|
| Claude Connectors Directory | Claude users, mobile install (beta) | Free; paid Claude plan to submit | Conflicting: followed on a Verified page, maybe no public Community page ([SaaSCity](https://saascity.io/mcp-server-directories), [ToolFound](https://toolfound.com/guides/mcp-server-directories)) | Auto-listed as Community after a scan ([submission](https://claude.com/docs/connectors/building/submission)). Submitted |
| ChatGPT/Codex plugin directory | ChatGPT users incl. Free/Plus | Free; ID check, test account, video | Unchecked | Rules below ([guidelines](https://developers.openai.com/plugins/plugin-guidelines)) |
| Poke Recipes | Poke texters | Free; pays out | Share link only | Self-serve ([docs](https://poke.com/docs/creating-recipes)) |
| Google Connected Apps | Gemini users | Free; apply | Dofollow per LaunchList ([LaunchList](https://getlaunchlist.com/directories/mcp-directories)) | Slow |
| Town integrations | Town users | Free; ask | Unknown | Curated ([Town](https://www.town.com/integrations)) |
| Composio | Agent builders; feeds Notis | Free; partnership form ([Composio](https://composio.dev/partnerships/toolkit)) | Unknown | Submitted |
| Official MCP Registry | Tools and other registries | Free | None (metadata) | Done: `cc.firmkit/firmkit` |
| Glama | Developers | Free | Repo link followed, others nofollow | Done |
| LobeHub | LobeChat users | Free; needs GitHub repo | **Dofollow** ([ToolFound](https://toolfound.com/guides/mcp-server-directories)) | No review gate |
| Docker MCP Catalog | Docker users | Free; PR, permissive licence | Dofollow per ToolFound | PR open |
| Cursor Marketplace / cursor.directory | Cursor users | Free | Dofollow / followed via JS ([SaaSCity](https://saascity.io/mcp-server-directories)) | Marketplace submitted |
| mcp.so | Developers | $39 for dofollow ([mcp.so](https://mcp.so/submit)) | Dofollow paid only | Submitted |
| mcpservers.org | Developers | $39 for dofollow ([submit](https://mcpservers.org/submit?type=server)) | Dofollow paid only | Submitted |
| MCP Market | Developers | $69 for remote servers ([submitmcp](https://submitmcp.com/)) | Free tier: no link | |
| MCP Bundles | Claude/ChatGPT/Cursor users | Free; claim via `/.well-known/` ([docs](https://mcpbundles.com/docs/how-to/publishing-mcp-servers)) | Unverified | |
| There's An AI For That | Broad | From $49 | Followed ([SaaSCity](https://saascity.io/mcp-server-directories)) | |
| GitHub MCP Registry | VS Code users | Free; partnerships@github.com | Nofollow | PR open |
| punkpeye awesome-remote-mcp-servers | Developers | Free; needs Glama badge | Nofollow ([MCP Lister](https://mcpserverlist.io/directories/awesome-remote-mcp-servers)) | PR open |
| Smithery, PulseMCP | n/a | Closed 31 Oct / paused 3 Sep 2026 ([MCP Listed](https://mcplisted.com/blog/mcp-directories-compared)) | n/a | Skip |

"Submitted", "PR open" and "Done" come from `research/distribution-plan.md` (6 Dec 2026).

The two in-app directories have rules that touch Firmkit's tools. **Claude** refuses software that "transfers money… without human-in-the-loop safeguards" ([policy](https://support.claude.com/en/articles/13145358-anthropic-software-directory-policy)). It wants every tool to have a `title` and a `readOnlyHint` or `destructiveHint` ([review checklist](https://claude.com/docs/connectors/building/review-criteria)). Firmkit's live Stripe writes wait for the founder's click, which should count as that safeguard. **OpenAI** says plugins "must not display subscription plans, initiate new subscriptions, or promote upgrades". It prohibits "execution of money transfers" and requires checkout on your own domain ([guidelines](https://developers.openai.com/plugins/plugin-guidelines)). A ChatGPT connection to Firmkit already hides `stripeRead`, `stripeWrite` and `billing` (`src/mcp-chatgpt.ts`).

## Tiers

**Works with Firmkit today.** "Proven" means someone has used it. "Documented" means the client's docs match Firmkit's sign-in, but we have not tested it.

| Client | Evidence | Phone? | Note |
|---|---|---|---|
| Pally | **Proven** (a founder used it) | Text, WhatsApp, Telegram, calls | CIMD |
| Claude (app, web, voice) | **Proven**; guide exists | Add on web, use in app and voice | Free: 1 connector |
| Gemini | Guide exists; DCR documented | Add in phone browser | US, 18+, personal, English only |
| Grok | Guide exists | Web; app unverified | |
| Poke | Documented (DCR) | Text | Untested |
| Notis | Documented (DCR-style) | Text, WhatsApp | Untested |
| Lindy | Documented (OAuth prompt) | iMessage, SMS, calls | Untested |
| Manus | Documented (OAuth) | iOS, Android | Free plan too |
| Le Chat / Vibe | Documented (DCR) | Mobile use unverified | |
| Perplexity | Documented | Add on web/desktop | Pro and up |
| ChatGPT (Business/Enterprise admins; Pro read-only) | Documented; guide exists | Add on web | Not a consumer path |
| Zapier, Make, n8n, Gumloop, Dust, Relevance AI, Shortwave, Opera Neon, Notion (Business+) | Documented | Mostly desktop | Builders and teams |

**Likely soon.**

| Client | What unlocks it |
|---|---|
| ChatGPT for Free/Plus, mobile and voice | Directory approval (ID check, reviewer login, video) |
| Claude one-tap install on mobile | Directory listing goes live |
| Town | Test the URL flow; sign-in unverified |
| Folk, Sesame | They publish how to add a server; then test |
| Fo/Wajo, Genspark, Taskade, Retell, Vapi | A long-lived static token from Firmkit |
| Meta AI Connectors (app, glasses, maybe Muse) | Developer preview sign-up; sign-in unknown |
| Alexa+ | Build and certify an add-on with a static OAuth client |
| Gemini outside the US | Google widens eligibility |
| ChatGPT Dots, Claude Duet | Depends on their parent directories |

**No.** Tab, Arlo, Martin, Tomo, Ohai, Sidekicks, Kiwi and the other small texting bots with no MCP. Also Siri, consumer Copilot, the Meta AI app (outside Connectors), DeepSeek, Samsung and 1-800-ChatGPT. Also Rabbit, Brilliant Labs, Bee, Friend and Omi (Omi is a server). Gone: Relay.app, Arc, Typedream, Humane, Limitless.

## What to build

**Guide pages.** Add a page per client, in this order, with Pally and Poke first. Each page has three steps, the address with a copy button, and a first message to send. Keep the text short.

| Page | What it says |
|---|---|
| `/phone` (index) | "Use Firmkit from your phone": text it (Pally, Poke), talk to it (Claude app and voice), or use an app (Gemini, Manus). One line each |
| `/pally` | Text Pally: "Connect the MCP server https://firmkit.cc/mcp?ref=pally". Tap the sign-in link it sends. No dashboard step |
| `/poke` | "Add to Poke" button and Recipe link; then text "start my business" |
| `/claude` (add a phone section) | Add the connector once at claude.ai (on a phone browser or computer), then open the Claude app. Voice mode works. Free plan: one connector. Whether claude.ai's connector page works well in a phone browser is unverified: test before you publish |
| `/gemini` (add a phone section) | Open gemini.google.com in the phone browser > Settings > Connected Apps > Add a custom app. Say it is US-only |
| `/chatgpt` (update) | Say plainly: you add it on the web only, and writes need Business/Enterprise. Point to the directory once it is live |
| `/notis`, `/lindy`, `/manus`, `/le-chat`, `/perplexity` | Their documented paths, from the tables above |
| `/zapier`, `/make`, `/n8n` | Later: for builders, not the core audience |

**"Add to X" links and buttons.**

| Client | Link |
|---|---|
| Poke | `https://poke.com/integrations/new?name=Firmkit&url=https%3A%2F%2Ffirmkit.cc%2Fmcp%3Fref%3Dpoke`. Encode the URL so `?ref=` survives. Untested |
| Poke Recipe | `poke.com/r/<code>` after publishing a "Start a business" recipe in Kitchen |
| Pally | No deep link exists. Use a "Copy message" button with the line to text |
| Claude | The directory listing page once it is live. Until then, steps |
| ChatGPT | Directory deep link once approved. OpenAI allows these "on other platforms" ([OpenAI](https://openai.com/index/developers-can-now-submit-apps-to-chatgpt/)) |
| Others | Copy-URL button with `?ref=<client>` per page, so installs show up per client in the existing `ref` count |

**Product changes.**

| Change | Why |
|---|---|
| **Add `offline_access` to `scopes_supported`** in both metadata documents (`src/mcp/mcp-oauth.ts` lists only `full` today) | Claude requests it only when listed. OpenAI says to advertise it, "otherwise users may need to re-authenticate" ([OpenAI Help](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)). Firmkit already issues refresh tokens and ignores unknown scopes, so this is a metadata change |
| **Keep both DCR and CIMD** | Pally uses CIMD. Poke, Notis, Gemini and Le Chat document DCR. Dust and n8n try CIMD first |
| **Make refresh tokens forgiving.** Today a reused refresh token revokes the whole connection, and a refresh token dies after 30 days without use | Texting assistants run background jobs, so one retry or race disconnects the founder, who then has to sign in again by text. Consider a short grace window for the previous token and a longer idle lifetime. This comes from reading our code, not from client docs. It needs security review |
| **Long-lived static token** per connection: one company, revocable, shown once, listed under connections | Genspark, Taskade, Wajo, Retell and Vapi take only a header. Poke, Notis, Lindy and Claude offer it as an option. Today only the trial token exists, and it expires with no refresh |
| **Tool replies within about 25 seconds.** Long jobs (deploy, test) return "started" plus a status check | Claude voice gives up after ~30 s (community reports). Texting users wait without a spinner |
| **Answers that read well aloud and by SMS**: one plain sentence first, short links | Voice reads results aloud. Pally "follows each connected MCP server's full instructions" ([changelog](https://pally.com/changelog.md)), so phone-friendly server instructions carry through |
| **Count connections by client name** (Pally, Poke, Claude …) as well as `ref` | Pally's CIMD document names itself; Poke sends `X-Poke-User-Id` ([Poke](https://poke.com/docs/mcp-servers)). Shows which phone clients bring founders |
| **Keep per-client tool filters for directory rules** | Claude: tool titles and hints; no unattended money moves. ChatGPT: no plans, upgrades, checkout or money transfers (already done) |
| **Alexa+, later**: pre-register one static client through our own `/oauth/register` with Alexa's redirect; list the plain `/mcp` (no `?ref`) as the resource | Alexa needs a static client, PKCE S256, the first authorization server only, and the canonical resource URI ([Amazon](https://developer.amazon.com/docs/alexaplus/add-ons/mcp-toolkit-account-linking)) |
| **Name recognition**: state "Firmkit MCP: https://firmkit.cc/mcp" on the home page and in `llms.txt` | Pally connects "by name for well-known apps". A plain, findable address helps assistants that look it up |

## Where to list us

In order of value for phone founders. "Cost" means money unless noted.

| # | Where | Cost | Link value | Status |
|---|---|---|---|---|
| 1 | Claude Connectors Directory | Free (paid Claude plan to submit) | One-tap install in the Claude app; backlink conflicting | Submitted; follow up, aim for Verified |
| 2 | ChatGPT plugin directory | Free; ID check, reviewer login, video; weeks to months | Only route to Free/Plus users, mobile and voice; backlink unchecked | Waiting on ID check and reviewer login |
| 3 | Poke Recipe (Kitchen) | Free; pays us | Share link; reaches texters directly | Not started; self-serve |
| 4 | Pally "by name" | Free; needs a conversation | No page; makes "connect Firmkit" work by text | Not started |
| 5 | Google Connected Apps Platform | Free; apply | Gemini users (US); dofollow per LaunchList | Not started |
| 6 | Town integrations directory | Free; ask | Founder audience | Not started |
| 7 | Meta AI Connectors preview | Free; sign up | Huge if it opens; unknown terms | Not started |
| 8 | Le Chat / Vibe directory | Free; BD | EU audience | Not started |
| 9 | LobeHub, Docker, cursor.directory | Free | Dofollow | Docker PR open; LobeHub needs the public repo |
| 10 | mcp.so, mcpservers.org | $39 each for dofollow | Dofollow, developer traffic | Submitted; decide whether to pay |
| 11 | There's An AI For That, MCP Market (remote) | $49 / $69 | Followed / no link on free | Optional |
| 12 | Composio (feeds Notis), MCP Bundles | Free | Indirect reach; link unknown | Composio submitted |

Skip Smithery and PulseMCP for now: one is closed and the other is paused.

## Outreach order

The audience is founders who are less technical and run things from their phone. They meet Firmkit inside an assistant they already text or talk to. Start where that already works and where a listing needs no gatekeeper.

| # | Who | Why now | Ask | Route |
|---|---|---|---|---|
| 1 | **Poke** | Largest known texting audience with MCP; DCR works; self-serve | None needed: publish the Recipe and the button. Later ask Cognition/Interaction to feature it | Kitchen; no contact email found |
| 2 | **Pally** | Already proven by a real founder; free; small team that ships custom-MCP fixes weekly | Make "Firmkit" connect by name; a joint "run your company by text" story (with the founder's consent, never named without it) | Public co-founders on X; no form exists |
| 3 | **Anthropic** | Claude is the only full phone path on Free, with voice | Directory review, then Verified | Directory portal |
| 4 | **OpenAI** | Biggest audience; consumers can only reach us through the directory | Finish the submission | platform.openai.com/plugins |
| 5 | **Town** | Built for founders; has a directory and a URL option | List Firmkit; confirm the OAuth flow | "Get in touch" on its integrations page |
| 6 | **Notis** | WhatsApp and iMessage; DCR fits | A catalog entry, likely via Composio | Support chat; Composio application |
| 7 | **Meta** and **Sesame** | Voice and glasses reach; both new | Join the Connectors preview; test Sesame's custom MCP | dev.meta.ai/products/connectors; no Sesame contact found |
| 8 | **Google**, **Mistral** | Real apps, slow gatekeepers, region limits | Connected Apps preview; directory listing | Application; BD |
| 9 | **Lindy**, **Manus** | Already work by URL; partner programs are resale or referral only | Guide pages, no outreach | n/a |
| 10 | **Amazon Alexa+** | Large reach but needs an add-on build and certification | Later, after the static-client work | developer.amazon.com/alexaplus |

Poke and Pally go first for a simple reason. They are the only places where a phone founder can start using Firmkit by sending one text. For Poke, it takes no one's approval. For Pally, it has already happened.
