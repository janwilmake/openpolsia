// Business fit: for each kind of business, what OpenPolsia covers, what it
// doesn't (gaps), and which other MCP server the founder can add next to it
// for each gap. The founder's AI lives in an MCP client, so a gap needn't
// stop anyone: it adds a companion server in the same client.
//
// Source: research/business-types.md (Firmkit company files) (7 Dec 2026): 57 types in 11
// categories, gaps tagged P (platform: needs our account, money, shared
// risk or infrastructure), R (recipe: the founder's AI builds it here from
// our primitives) or X (elsewhere: needs the founder's own account at
// another service), and "Companion tools": official vendor MCP servers with
// hosted URLs, each checked on the vendor's own page that day. Only those
// are here; nothing invented. Many are labelled beta by their vendors.
// Since then: handover (ownership transfer, #232) moved from the agencies'
// gaps to what is covered (8 Dec 2026); the content calendar too (scheduled
// post cards and socialMedia posts, 14 Dec 2026).
//
// The type is picked by the model from the list (businessFit without type
// returns it), never by keyword matching here. Counted per company (migration 0071): the
// type's gaps (business_fit, the latest per company) and each gap looked up
// (business_gap_hit), for /admin/metrics "Gaps founders hit". Ids only, no
// text: nothing of the conversation is stored (rows from before 13 Dec 2026
// can have a few words in note). Both go with the company
// (forgetBusinessFit, companies.ts). A missing table never fails a call.
//
// No imports but evals.ts (none of its own): the tool (mcp/tools/fit.ts),
// the public page (/works-with) and the checks use it as it is.
import { notEvalCompany } from "./evals";

export type GapKind = "platform" | "recipe" | "elsewhere";
export type Fit = "green" | "yellow" | "red";

export interface Companion {
  id: string;
  /** What to call it */
  name: string;
  vendor: string;
  /** The hosted MCP server, or null (one URL per account: the docs say) */
  url: string | null;
  /** The vendor's own page about it */
  docs: string;
  /** By the vendor itself (every one here) */
  official: true;
  /** A hosted server (every one here); local ones aren't listed */
  where: "remote";
  /** The vendor calls it beta or early access */
  beta?: true;
  /** What it does, and its catch */
  note: string;
  /** Its listing in Claude's connector directory: one click adds it
   *  (claude.com/marketplace/connectors, the "Add to Claude" link) */
  claude?: string;
  /** Its listing in Grok's marketplace (grok.com/marketplace: "Add to Grok
   *  Bot") */
  grok?: string;
}

const c = (id: string, name: string, vendor: string, url: string | null, docs: string, note: string, beta = false): Companion => ({
  id,
  name,
  vendor,
  url,
  docs,
  official: true,
  where: "remote",
  ...(beta ? { beta: true as const } : {}),
  note
});

const claudeDir = (id: string) => `https://claude.ai/directory/${id}`;
const grokMarket = (path: string) => `https://grok.com/marketplace/${path}`;

/** Each companion's listing in Claude's and Grok's own directories, where
 *  one exists: the AI sends the founder there (one click), the URL above
 *  only as a fallback. Found 16 Dec 2026 on claude.com/marketplace/connectors
 *  (each listing's "Add to Claude" link and its server URL) and
 *  grok.com/marketplace (the vendor's own plugin or connector); a vendor
 *  missing here wasn't listed. DataForSEO isn't in claude.com's list: its
 *  claude.ai plugin page came from a dogfood run. */
const LISTINGS: Record<string, { claude?: string; grok?: string }> = {
  docusign: { claude: claudeDir("a876b642-2b05-4808-a565-deeb271802fd"), grok: grokMarket("plugins/cursor/docusign") },
  pandadoc: { claude: claudeDir("56998cd4-9a3a-4f40-8aa9-5019da8bf96e"), grok: grokMarket("plugins/pandadoc/pandadoc") },
  infobip: { claude: claudeDir("c6474f8f-481d-4258-b34b-fee34f346f8d"), grok: grokMarket("plugins/infobip/infobip-mcp") },
  bird: { claude: claudeDir("d5656e8b-eb8b-4d79-ad06-9c8556f9f7f8"), grok: grokMarket("plugins/bird/bird") },
  shippo: { claude: claudeDir("983c8e05-8485-481c-b9b6-c25b291331ce") },
  sendcloud: { claude: claudeDir("c5d77c73-cb2d-4ba2-8acb-51134c335d56") },
  shopify: { claude: claudeDir("80917cb7-3071-4fca-b053-a4262d356c60"), grok: grokMarket("plugins/shopify/shopify-plugin") },
  square: { claude: claudeDir("25d61b20-3ba1-4477-b51a-a743d1ca65fb") },
  stripe: { claude: claudeDir("de127013-63f1-43d0-8dd2-b6cb5b4e5d1b"), grok: grokMarket("plugins/stripe/stripe") },
  hubspot: { claude: claudeDir("875dee50-9b3f-452b-af8c-fbc839966273"), grok: grokMarket("connector/hubspot") },
  attio: { claude: claudeDir("ae5afdb9-e3c6-4b64-a13a-420e7a8d8124"), grok: grokMarket("connector/attio") },
  calendly: { claude: claudeDir("d778b2f9-25f4-42a2-87ab-dbaa896deb1b"), grok: grokMarket("plugins/cursor/calendly") },
  "cal-com": { grok: grokMarket("plugins/cal-com/cal-com") },
  xero: { claude: claudeDir("4c1fcb68-c482-46c5-a677-659eaf2f2c85") },
  quickbooks: { claude: claudeDir("60b79824-b9a7-4604-92a2-316aead831be"), grok: grokMarket("plugins/cursor/quickbooks-online") },
  kit: { claude: claudeDir("700d102e-5a17-44c8-b715-5db9cca82105"), grok: grokMarket("plugins/kit/kit") },
  brevo: { claude: claudeDir("01a9fda6-bd91-4f02-af05-d8e4c3f4f556"), grok: grokMarket("plugins/cursor/brevo") },
  harvest: { claude: claudeDir("a913fcb9-e63d-4667-a677-c9bb0fc236cb") },
  givebutter: { claude: claudeDir("d4d95e77-c166-4ee8-b2e5-fae34743cfe3") },
  "tiktok-ads": { claude: claudeDir("d4417762-8c16-42ec-ac3a-7b903b9d7fc9"), grok: grokMarket("plugins/cursor/tiktok-for-business") },
  dataforseo: { claude: "https://claude.ai/plugins/id/plugin_019o6oNAP3Z23dpb2nksezZo" },
  semrush: { claude: claudeDir("8194f7ea-e733-4e80-bd77-e504fd4ed5e5"), grok: grokMarket("plugins/cursor/semrush") },
  canva: { claude: claudeDir("eb9240f2-e1c1-43c1-828f-0fda40c22e4c"), grok: grokMarket("plugins/canva/canva") },
  heygen: { grok: grokMarket("plugins/heygen/heygen") },
  runway: { grok: grokMarket("plugins/runway/runway") },
  webflow: { claude: claudeDir("092d0ef3-9fc6-4101-8f7e-c2b80e58a065"), grok: grokMarket("plugins/webflow/webflow") },
  "wordpress-com": { claude: claudeDir("e6fc4c18-ea48-4752-9912-7a13bf9999ed"), grok: grokMarket("plugins/wordpress/wordpress-com") },
  mux: { grok: grokMarket("plugins/mux/mux") },
  zoom: { claude: claudeDir("1ed68a66-c371-4d26-82dc-28e6c260ece8"), grok: grokMarket("plugins/cursor/zoom") },
  kajabi: { claude: claudeDir("b80d1410-c440-4d4a-9cc2-fdbe467e984b") },
  buffer: { claude: claudeDir("9e536e6c-e8bf-42be-bea4-ef8e02c4d848"), grok: grokMarket("plugins/cursor/buffer") },
  metricool: { claude: claudeDir("70ba6d62-7e98-4ef4-9073-d161d900a95f"), grok: grokMarket("plugins/cursor/metricool") },
  clickup: { claude: claudeDir("aa5a2bca-4004-49ea-bc2b-978162587a3a"), grok: grokMarket("plugins/clickup/clickup") },
  asana: { claude: claudeDir("41aefcf3-a829-45eb-8cee-d90b93912f57"), grok: grokMarket("plugins/asana/asana") },
  posthog: { claude: claudeDir("50688846-553c-4a12-bc21-df94d2173734"), grok: grokMarket("plugins/cursor/posthog-mcp") }
};

/** The companion servers, by id (Firmkit company files: research/business-types.md, "Companion
 *  tools", opened 7 Dec 2026). */
export const COMPANIONS: Record<string, Companion> = Object.fromEntries(
  [
    c("docusign", "Docusign", "Docusign", "https://mcp.docusign.com/mcp", "https://www.docusign.com/blog/developers/docusign-mcp-server-general-availability", "Envelopes from templates or files"),
    c("pandadoc", "PandaDoc", "PandaDoc", "https://mcp.pandadoc.com/v1/mcp", "https://developers.pandadoc.com/docs/use-pandadoc-mcp-server", "Proposals and signing from templates"),
    c("infobip", "Infobip", "Infobip", "https://mcp.infobip.com/sms", "https://www.infobip.com/docs/mcp/using-mcp", "SMS; WhatsApp at https://mcp.infobip.com/whatsapp. The trial sends to verified numbers only"),
    c("bird", "Bird", "Bird", "https://mcp.bird.com", "https://bird.com/docs/ai/mcp-server", "SMS, WhatsApp, email"),
    c("shippo", "Shippo", "Shippo", "https://mcp.shippo.com", "https://docs.goshippo.com/guides/mcp-server", "Rates, labels, tracking, customs"),
    c("sendcloud", "Sendcloud", "Sendcloud", "https://mcp.sendcloud.com/mcp", "https://sendcloud.dev/docs/getting-started/mcp-server", "EU; labels, returns, service points"),
    c("shopify", "Shopify", "Shopify", "https://setup.shopify.com/mcp", "https://help.shopify.com/en/manual/ai-powered-tools/connecting-ai-tools/shopify-connector-for-claude", "Products, inventory, orders, customers"),
    c("woocommerce", "WooCommerce", "WooCommerce", null, "https://woocommerce.com/document/woocommerce-ai/mcp-server", "One URL per store; needs the WooCommerce AI plugin"),
    c("square", "Square", "Square", "https://mcp.squareup.com/mcp", "https://developer.squareup.com/docs/mcp", "Payments, catalogue, inventory", true),
    c("sumup", "SumUp", "SumUp", "https://mcp.sumup.com/mcp", "https://developer.sumup.com/tools/llms/mcp-server", "Terminal payments through its Cloud API"),
    c("stripe", "Stripe (own account)", "Stripe", "https://mcp.stripe.com", "https://docs.stripe.com/mcp", "Reads Connect accounts and payouts; can't onboard sellers or pay out. Still a gap"),
    c("hubspot", "HubSpot", "HubSpot", "https://mcp.hubspot.com", "https://developers.hubspot.com/docs/build-with-ai/remote-mcp-server", "The directory connector needs no setup"),
    c("attio", "Attio", "Attio", "https://mcp.attio.com/mcp", "https://docs.attio.com/mcp/overview", "People, companies, deals, notes"),
    c("calendly", "Calendly", "Calendly", "https://mcp.calendly.com", "https://help.calendly.com/hc/en-us/articles/36734570264855-Connect-Calendly-to-your-AI-tools-with-Calendly-MCP", "All plans; books, cancels, single-use links"),
    c("cal-com", "Cal.com", "Cal.com", "https://mcp.cal.com/mcp", "https://cal.com/docs/mcp-server", "Bookings, event types, availability"),
    c("moneybird", "Moneybird", "Moneybird", "https://moneybird.com/mcp/v1/read_write", "https://developer.moneybird.com/tools/mcp", "Netherlands; read or read-write, no deletes"),
    c("xero", "Xero", "Xero", "https://mcp.xero.com/mcp", "https://developer.xero.com/documentation/guides/remote-mcp/overview", "The directory connector is read-only"),
    c("quickbooks", "QuickBooks", "Intuit", "https://mcp.quickbooks.intuit.com/mcp/smb", "https://quickbooks.intuit.com/learn-support/en-us/help-article/accounting-bookkeeping/use-quickbooks-connector-claude/L3YBlo6Ht_US_en_US", "US only"),
    c("kit", "Kit", "Kit", "https://app.kit.com/mcp", "https://developers.kit.com/mcp/kit-mcp", "Paid plans; sequences, tags; broadcasts saved as drafts"),
    c("brevo", "Brevo", "Brevo", "https://mcp.brevo.com/v1/brevo/mcp", "https://developers.brevo.com/docs/mcp-protocol", "Import, campaigns, SMS; the full server is early access", true),
    c("harvest", "Harvest", "Harvest", "https://api.harvestapp.com/mcp", "https://support.getharvest.com/hc/en-us/articles/46293697226381-Harvest-MCP", "Timers, entries, budgets"),
    c("toggl", "Toggl", "Toggl", "https://focus.toggl.com/mcp", "https://docs.toggl.com/toggl-mcp-and-cl", "All plans"),
    c("givebutter", "Givebutter", "Givebutter", "https://mcp.givebutter.com/mcp", "https://docs.givebutter.com/ai-connections/connect/overview", "Read-only", true),
    c("meta-ads", "Meta Ads", "Meta", "https://mcp.facebook.com/ads", "https://developers.facebook.com/documentation/ads-commerce/ads-ai-connectors/ads-mcp-server/ads-mcp-server-overview", "In the founder's own ad account; creates campaigns and spends money"),
    c("tiktok-ads", "TikTok Ads", "TikTok", "https://business-api.tiktok.com/open_mcp/tt-ads-mcp-flat", "https://ads.tiktok.com/resources/help/article/about-tiktok-for-business-mcp-server", "In the founder's own ad account; full campaign management"),
    c("dataforseo", "DataForSEO", "DataForSEO", "https://mcp.dataforseo.com/v3/mcp", "https://dataforseo.com/model-context-protocol", "Paid: a DataForSEO account, pay as you go; the cheapest"),
    c("semrush", "Semrush", "Semrush", "https://mcp.semrush.com/v2/mcp", "https://developer.semrush.com/api/basics/semrush-mcp", "Paid: a Semrush API plan"),
    c("canva", "Canva", "Canva", "https://mcp.canva.com/mcp", "https://www.canva.dev/docs/mcp", "Designs, brand kits, PDF, PNG, MP4"),
    c("heygen", "HeyGen", "HeyGen", "https://mcp.heygen.com/mcp/v1/", "https://developers.heygen.com/docs/mcp/overview", "Avatar videos, paid in credits"),
    c("runway", "Runway", "Runway", "https://mcp.runwayml.com/mcp", "https://help.runwayml.com/hc/en-us/articles/51931843164691-Connecting-to-Runway-MCP", "Image and video generation, credits"),
    c("webflow", "Webflow", "Webflow", "https://mcp.webflow.com/mcp", "https://developers.webflow.com/mcp/reference/overview", "CMS items, pages, roles"),
    c("wordpress-com", "WordPress.com", "Automattic", "https://public-api.wordpress.com/wpcom/v2/mcp/v1", "https://developer.wordpress.com/docs/mcp", "Free-plan access unclear after 30 Nov 2026"),
    c("mux", "Mux", "Mux", "https://mcp.mux.com", "https://www.mux.com/docs/integrations/mcp-server", "The whole API; use a read-only token"),
    c("vimeo", "Vimeo", "Vimeo", "https://mcp.vimeo.com/mcp", "https://help.vimeo.com/hc/en-us/articles/49442010684689", "Professional plan", true),
    c("zoom", "Zoom", "Zoom", "https://mcp.zoom.us/mcp/meeting/streamable", "https://developers.zoom.us/docs/mcp/zoom-meetings-mcp-server/", "Use the directory connector; transcripts"),
    c("kajabi", "Kajabi", "Kajabi", "https://mcp.kajabi.com/mcp", "https://help.kajabi.com/articles/api-integrations/connect-kajabi-to-claude-or-chatgpt", "Drafts courses, offers, pages"),
    c("circle", "Circle", "Circle", "https://app.circle.so/api/mcp", "https://help.circle.so/p/sso-and-integrations/api/get-to-know-the-circle-mcp", "Business plan"),
    c("luma", "Luma", "Luma", "https://mcp.luma.com", "https://help.luma.com/p/mcp", "Events, tickets, guests"),
    c("tito", "Tito", "Tito", "https://go.tito.io/api/mcp", "https://go.tito.io/whats-new?area=api", "Ticketing, since Nov 2026"),
    c("buffer", "Buffer", "Buffer", "https://mcp.buffer.com/mcp", "https://developers.buffer.com/guides/integrations/mcp.html", "Can publish at once: no approval card"),
    c("metricool", "Metricool", "Metricool", "https://ai.metricool.com/mcp", "https://help.metricool.com/how-to-connect-metricools-mcp-eqp9h", "Any plan, including Free"),
    c("clickup", "ClickUp", "ClickUp", "https://mcp.clickup.com/mcp", "https://developer.clickup.com/docs/connect-an-ai-assistant-to-clickups-mcp-server", "All plans"),
    c("asana", "Asana", "Asana", "https://mcp.asana.com/v2/mcp", "https://developers.asana.com/docs/using-asanas-mcp-server", "Use the directory connector (a pasted URL needs your own OAuth app)"),
    c("posthog", "PostHog", "PostHog", "https://mcp.posthog.com/mcp", "https://posthog.com/docs/model-context-protocol", "Analytics for sites hosted elsewhere"),
    c("plausible", "Plausible", "Plausible", "https://plausible.io/mcp", "https://plausible.io/docs/mcp", "Read-only")
  ].map((x) => [x.id, { ...x, ...LISTINGS[x.id] }])
);

export interface Gap {
  id: string;
  label: string;
  kind: GapKind;
  /** Where it stands on our side, when the research says (never a date) */
  status?: string;
  /** Per network, where it stands (social-networks: TODO.md "Social");
   *  ids: social.ts's network ids it covers; everyone: anyone can connect
   *  an account now (not only test accounts while a review runs): the
   *  social link's page (social-link.ts) shows the others as "coming";
   *  since: the day everyone turned true (YYYY-MM-DD), set with it: a
   *  company that posted before it isn't asked again (social-channels.ts) */
  networks?: { name: string; status: string; ids: string[]; everyone: boolean; since?: string }[];
  /** Companion ids, best first; none when the research found none */
  use: string[];
  /** What works meanwhile without another account, when there is something */
  meanwhile?: string;
}

/** Whether anyone can connect an account on this network now, by the
 *  statuses above (a network not in them: yes, once its app's keys are set:
 *  social.ts socialAvailable). */
export const connectableByAnyone = (network: string): boolean => !GAPS["social-networks"]?.networks?.some((n) => n.ids.includes(network) && !n.everyone);

/** The day a network opened to everyone here, where one is kept */
export const openSince = (network: string): string | undefined => GAPS["social-networks"]?.networks?.find((n) => n.ids.includes(network) && n.everyone)?.since;

const g = (id: string, label: string, kind: GapKind, use: string[] = [], more: { status?: string; meanwhile?: string; networks?: Gap["networks"] } = {}): Gap => ({ id, label, kind, use, ...more });

/** Every gap a type below can have (Firmkit company files: research/business-types.md). */
export const GAPS: Record<string, Gap> = Object.fromEntries(
  [
    // Selling to and serving customers
    g("customer-login", "Customer login, client portal, member or paywalled pages", "recipe", [], { status: "Google login for apps queued", meanwhile: "a magic-link login and account page: the client-work skill (portal.md)" }),
    g("cms", "Content the founder or client edits without the AI (CMS)", "recipe", ["webflow", "wordpress-com"], { meanwhile: "editable blocks behind a magic-link login: the client-work skill (cms.md)" }),
    g("e-signature", "Proposals and e-signatures", "recipe", ["docusign", "pandadoc"], { meanwhile: "a proposal with a simple e-signature: the client-work skill (proposal.md); Stripe quotes and invoices" }),
    g("qualified-signature", "Qualified e-signatures", "elsewhere", ["docusign", "pandadoc"]),
    g("shop", "Shop: catalogue, cart, stock, returns", "recipe", ["shopify", "woocommerce"], { status: "recipe batch B" }),
    g("shipping", "Shipping labels", "elsewhere", ["shippo", "sendcloud"]),
    g("print-on-demand", "Print-on-demand orders (Printful, Gelato)", "platform", ["shopify", "woocommerce"]),
    g("supplier-sync", "Supplier and stock sync (dropshipping)", "elsewhere", ["shopify", "woocommerce"]),
    g("marketplace-listings", "Marketplace listings (Etsy and similar)", "recipe", [], { meanwhile: "the AI drafts the listing, the founder pastes it" }),
    g("vat", "VAT (Stripe Tax, OSS)", "platform", ["moneybird", "xero", "quickbooks"], { status: "queued" }),
    g("in-person-payments", "In-person payments, a till", "platform", ["square", "sumup"], { meanwhile: "a QR code to a payment link" }),
    g("payouts", "Payouts to the founder's own sellers (marketplace)", "platform", ["stripe"]),
    g("delivery-slots", "Delivery slots and zones", "recipe"),
    g("reservations", "Table reservations", "recipe", [], { meanwhile: "a booking page for covers" }),
    g("delivery-platforms", "Delivery platforms (Uber Eats, Deliveroo)", "elsewhere"),
    g("stays", "Nightly stays with deposits, OTA calendars", "recipe", ["calendly", "cal-com"], { meanwhile: "booking reads iCal busy times" }),
    g("staff-scheduling", "Several staff calendars, recurring visits, job scheduling", "recipe", ["calendly", "cal-com"]),
    g("classes", "Classes with capacity, class or lesson packs, check-in", "recipe", ["calendly", "cal-com"]),
    g("tickets", "Tickets with QR and check-in", "recipe", ["luma", "tito"]),
    g("course", "Courses and memberships: gated lessons, progress, certificates", "recipe", ["kajabi", "circle"]),
    g("community", "Community: member login, roles, chat", "recipe", ["kajabi", "circle"]),
    g("galleries", "Client galleries", "recipe", [], { meanwhile: "files and download links" }),
    g("time-tracking", "Time tracking", "recipe", ["harvest", "toggl"]),
    g("donation-receipts", "Donation receipts per country, Gift Aid", "recipe", ["givebutter"]),
    g("nonprofit-fee", "A nonprofit fee rate", "platform", [], { status: "a decision" }),
    g("shifts", "Volunteer shift sign-up", "recipe"),
    g("podcast", "Podcast feed and audio hosting, directories", "recipe"),
    // Reaching customers
    g("sms", "SMS and WhatsApp messages and reminders", "platform", ["infobip", "bird"], { status: "not now" }),
    g("phone", "Phone calls", "platform", [], { status: "not now" }),
    g("google-business", "Google Business Profile and reviews", "platform", [], { status: "API access applied" }),
    // Each network's real status (Firmkit company files: plans/social-and-ads.md, 18 Dec 2026; the applications: docs/social-apps/)
    g("social-networks", "Posting on Instagram, Facebook, Threads, TikTok, YouTube, Pinterest, Reddit, LinkedIn pages", "platform", ["buffer", "metricool"], {
      status: "built; each network's approval",
      networks: [
        { name: "Instagram", ids: ["instagram"], everyone: false, status: "built (posts, comments, DMs); Meta verifies our company first, then its app review" },
        { name: "Facebook Pages", ids: ["facebook"], everyone: false, status: "built (posts, comments, Messenger); Meta verifies our company first, then its app review" },
        { name: "Threads", ids: ["threads"], everyone: false, status: "test accounts only until Meta's app review" },
        { name: "TikTok", ids: ["tiktok"], everyone: false, status: "test accounts only until TikTok's app review; then private posts until its audit" },
        { name: "YouTube", ids: ["youtube"], everyone: true, status: "up to 100 accounts until Google verifies the app; videos private until YouTube's audit" },
        { name: "Pinterest", ids: ["pinterest"], everyone: false, status: "built, tests only until Pinterest's full approval" },
        { name: "Reddit", ids: ["reddit"], everyone: false, status: "built, off until Reddit grants API access" },
        { name: "LinkedIn pages", ids: ["linkedin_page"], everyone: false, status: "built, LinkedIn's approval pending" }
      ]
    }),
    g("media-generation", "Image and video generation", "platform", ["canva", "heygen", "runway"], { status: "not now" }),
    g("ads", "Paid ads", "platform", ["meta-ads", "tiktok-ads"], { status: "first-party ads in progress" }),
    g("sequences", "Email sequences, segments, list import", "platform", ["kit", "brevo"], { meanwhile: "transactional email from apps; the newsletter (double opt-in)" }),
    g("paid-newsletter", "Paid newsletter tier and referrals", "recipe", ["kit", "brevo"]),
    g("rank-tracking", "Rank tracking, keyword volumes, competitors' rankings", "platform", ["dataforseo", "semrush"], {
      meanwhile: "free here first: read the pages and fix what testApp's seo lists, screenshotPage, getAnalytics (sources; search: the site's Google queries, clicks and positions once its own domain is verified with Google); a paid SEO data connector is an optional extra"
    }),
    g("display-ads", "Display ads on the site", "elsewhere"),
    g("linkedin-messages", "LinkedIn messages", "elsewhere"),
    // Running the company
    g("white-label", "White label (a brand per agency)", "platform"),
    g("agency-pricing", "Agency pricing for many companies", "platform", [], { status: "a decision" }),
    g("review-links", "Client review and approval of previews", "recipe", ["clickup", "asana"], { meanwhile: "comments and approval on the preview: the client-work skill (review.md)" }),
    g("client-report", "A monthly client report", "recipe", ["posthog", "plausible"], { meanwhile: "a monthly scheduled task: the client-work skill (monthly.md)" }),
    g("client-tools", "Clients' own tools by OAuth (GA4, Search Console, their CRM)", "platform", [], { meanwhile: "API keys by uploadSecretLink; the vendor's own MCP server" }),
    g("crm", "CRM views", "recipe", ["hubspot", "attio"]),
    g("accounting", "Accounting software", "elsewhere", ["moneybird", "xero", "quickbooks"]),
    g("video-room", "Video meetings and live sessions", "platform", ["zoom"]),
    g("video-hosting", "Video hosting and streaming", "platform", ["mux", "vimeo"]),
    // Building software
    g("bot-protection", "Bot protection on app forms", "platform"),
    g("api-keys", "API keys and rate limits for customers", "recipe"),
    g("docs-status", "Docs site and status page", "recipe"),
    g("queues", "Queues and long-running jobs", "platform"),
    g("vector-index", "A vector index past a few thousand passages", "platform"),
    g("document-processing", "Document processing (CVs, invoices, contracts)", "platform"),
    g("sso", "SSO for customers' teams", "platform"),
    g("customer-db", "Connecting to a customer's database", "platform"),
    g("data-rules", "EU data residency; health, legal or minors' data rules", "platform"),
    g("health-records", "Patient records", "elsewhere"),
    g("app-stores", "App store accounts and review", "elsewhere", [], { meanwhile: "an installable web app (home screen icon, offline page), and the store steps with Expo: the mobile-app skill" })
  ].map((x) => [x.id, x])
);

/** What OpenPolsia covers, by id (the live column of the research). */
export const COVERED: Record<string, string> = {
  site: "Website and apps: preview, test, live, rollback; database, files, crons",
  domain: "Own domain for the website and email",
  inbox: "Company email: inbox and replies",
  payments: "Stripe payments: checkout, payment links, subscriptions",
  invoices: "Invoices and quotes (Stripe)",
  metered: "Usage billing (Stripe meters) and the billing portal",
  downloads: "Digital downloads with licence keys",
  booking: "Booking pages, paid bookings, iCal busy times",
  "app-email": "Email from apps: confirmations, receipts",
  newsletter: "Newsletter: double opt-in sign-ups, approved sends",
  outreach: "First emails to prospects: your AI writes them, they go from your own mailbox",
  posting: "Posts on LinkedIn, X, Bluesky, Mastodon, Telegram, Discord, on approval, now or scheduled (a content calendar across networks); replies to comments, mentions and DMs on Bluesky, Mastodon and Telegram, and to mentions on X, on approval",
  ai: "AI models, PDFs and screenshots in apps",
  analytics: "Cookie-free analytics per channel, SEO basics",
  routines: "Daily ideas, approval cards",
  team: "Team: invite people by email or with a link, roles, ownership transfer (manageTeam)",
  handover: "Start a company for a client, then hand it over in one step: manageTeam invite with role owner (the start-my-business skill, for-someone-else.md)"
};

/** Every type gets these. */
const BASE = ["site", "domain", "inbox", "payments", "analytics", "routines", "team"];

export interface BusinessType {
  id: string;
  category: string;
  name: string;
  fit: Fit;
  /** When the fit depends on something (B2B or B2C) */
  fitNote?: string;
  /** COVERED ids on top of BASE */
  covers: string[];
  /** GAPS ids, biggest first */
  gaps: string[];
}

const t = (category: string) => (id: string, name: string, fit: Fit, covers: string[], gaps: string[], fitNote?: string): BusinessType => ({ id, category, name, fit, ...(fitNote ? { fitNote } : {}), covers, gaps });

const agency = t("Agencies");
const software = t("Software, SaaS, indie hackers");
const commerce = t("E-commerce and D2C");
const digital = t("Digital products and creators");
const local = t("Local services");
const pro = t("Professional services");
const food = t("Hospitality and food");
const events = t("Events and education");
const market = t("Marketplaces and communities");
const media = t("Media and publishing");
const nonprofit = t("Nonprofits and associations");

/** The 57 types (Firmkit company files: research/business-types.md, 7 Dec 2026), and "other". */
export const BUSINESS_TYPES: BusinessType[] = [
  agency("agency-web", "Web design and development agency", "yellow", ["invoices", "app-email", "handover"], ["cms", "agency-pricing", "white-label"]),
  agency("agency-ai", "AI and automation agency", "yellow", ["ai", "invoices", "handover"], ["client-tools", "queues", "vector-index", "document-processing"]),
  agency("agency-social", "Social media agency", "yellow", ["posting", "invoices"], ["social-networks", "media-generation"], "red for B2C brands that live on Instagram and TikTok"),
  agency("agency-ads", "Performance and ads agency", "red", ["invoices"], ["ads", "client-report"]),
  agency("agency-email", "Email marketing agency", "red", ["newsletter", "app-email", "invoices"], ["sequences"]),
  agency("agency-seo", "SEO and content agency", "yellow", ["invoices"], ["rank-tracking", "cms", "client-report"]),
  agency("agency-design", "Branding and design agency", "yellow", ["invoices"], ["media-generation", "review-links", "e-signature"]),

  software("saas", "Micro-SaaS (B2C or B2B)", "yellow", ["metered", "app-email", "ai"], ["customer-login", "bot-protection", "api-keys", "docs-status"]),
  software("ai-product", "AI product or wrapper", "green", ["ai", "metered", "app-email"], ["vector-index", "queues"]),
  software("dev-tool", "Developer tool or API", "yellow", ["metered", "app-email"], ["api-keys", "docs-status"]),
  software("b2b-saas", "B2B SaaS for larger customers", "red", ["metered", "app-email"], ["data-rules", "sso", "document-processing", "customer-db"]),
  software("app-or-extension", "Browser extension or mobile app (backend here)", "red", ["metered", "app-email"], ["app-stores"]),

  commerce("shop", "Own products with stock", "yellow", ["app-email", "posting"], ["shop", "shipping", "vat", "social-networks", "ads", "media-generation"]),
  commerce("print-on-demand", "Print-on-demand", "red", ["posting"], ["print-on-demand"]),
  commerce("dropshipping", "Dropshipping", "red", ["posting"], ["supplier-sync", "ads"]),
  commerce("handmade", "Handmade, Etsy-style", "yellow", ["posting", "app-email"], ["shop", "marketplace-listings"]),
  commerce("subscription-box", "Subscription box", "yellow", ["app-email"], ["shipping", "shop"]),
  commerce("local-food", "Local food: pre-orders and delivery", "green", ["app-email", "booking"], ["delivery-slots"]),

  digital("downloads", "Downloads: templates, e-books, presets, fonts", "green", ["downloads", "newsletter", "posting"], ["vat", "marketplace-listings"]),
  digital("courses", "Online courses", "yellow", ["downloads", "newsletter"], ["customer-login", "video-hosting", "course"]),
  digital("memberships", "Memberships and paid content", "yellow", ["newsletter", "app-email"], ["customer-login", "course"]),
  digital("newsletter-creator", "Newsletter creator (free and paid)", "yellow", ["newsletter"], ["sequences", "paid-newsletter"]),
  digital("paid-community", "Paid community", "yellow", ["newsletter", "app-email"], ["community"]),
  digital("sponsorships", "Sponsorships and media kit", "green", ["invoices", "posting"], []),
  digital("video-creator", "Video creator (YouTube, TikTok)", "red", ["posting"], ["social-networks", "media-generation"]),

  local("salon", "Salon, barber", "yellow", ["booking", "app-email"], ["sms", "google-business", "social-networks", "staff-scheduling", "in-person-payments"]),
  local("trades", "Trades (plumber, electrician)", "yellow", ["booking", "invoices"], ["google-business", "ads", "phone", "staff-scheduling"]),
  local("home-services", "Cleaning, home services", "yellow", ["booking", "invoices"], ["staff-scheduling", "sms"]),
  local("fitness", "Fitness or yoga studio", "yellow", ["booking", "app-email"], ["classes", "customer-login", "social-networks"]),
  local("photographer", "Photographer, wedding services", "green", ["booking", "invoices"], ["galleries", "e-signature"]),
  local("clinic", "Clinic, therapist", "red", ["booking"], ["data-rules", "sms", "health-records"]),

  pro("coach", "Coach, consultant", "green", ["booking", "invoices", "outreach", "posting", "downloads"], ["video-room", "customer-login", "e-signature"]),
  pro("freelancer", "Freelancer (design, dev, writing)", "green", ["invoices", "outreach", "posting"], ["e-signature", "time-tracking"]),
  pro("accountant", "Accountant, bookkeeper", "yellow", ["booking", "invoices"], ["customer-login", "document-processing", "accounting"]),
  pro("lawyer", "Lawyer, notary", "red", ["booking", "invoices"], ["data-rules", "qualified-signature"]),
  pro("recruiter", "Recruiter, staffing", "yellow", ["outreach", "invoices"], ["document-processing", "crm", "linkedin-messages"]),

  food("restaurant", "Restaurant, café", "yellow", ["booking"], ["cms", "reservations", "shop", "delivery-platforms", "in-person-payments", "google-business", "social-networks"]),
  food("bnb", "B&B, small hotel", "yellow", ["booking", "app-email"], ["stays"]),
  food("bakery", "Bakery, food truck", "green", ["booking", "posting"], ["social-networks", "google-business"]),

  events("workshops", "Workshops, meetups", "green", ["app-email", "ai"], ["tickets"]),
  events("conferences", "Conferences", "yellow", ["app-email", "invoices"], ["tickets", "vat"]),
  events("tutor", "Tutor, lessons", "green", ["booking"], ["classes", "video-room"]),
  events("online-school", "Cohort or online school", "yellow", ["booking", "newsletter"], ["customer-login", "video-hosting", "video-room", "course"]),
  events("school", "School or academy with staff", "red", ["booking"], ["customer-login", "data-rules"]),

  market("marketplace", "Two-sided marketplace with payouts", "red", ["app-email"], ["payouts"]),
  market("directory", "Directory with paid listings", "green", ["app-email"], []),
  market("job-board", "Job board", "green", ["newsletter", "app-email"], ["sequences"]),
  market("rental", "Peer-to-peer rental", "red", ["app-email"], ["payouts"]),
  market("member-community", "Member community", "yellow", ["newsletter", "app-email"], ["community", "customer-login"]),

  media("publication", "Newsletter publication", "yellow", ["newsletter"], ["sequences", "paid-newsletter"]),
  media("content-site", "Niche content or affiliate site", "yellow", ["posting"], ["cms", "rank-tracking", "display-ads"]),
  media("paywalled", "Paywalled publication", "yellow", ["newsletter"], ["customer-login"]),
  media("podcast", "Podcast", "yellow", ["ai", "posting"], ["podcast"]),

  nonprofit("charity", "Small charity, donations", "yellow", ["app-email", "ai"], ["donation-receipts", "nonprofit-fee"]),
  nonprofit("association", "Association or club with dues", "yellow", ["newsletter", "app-email"], ["customer-login", "sequences"]),
  nonprofit("volunteers", "Volunteer organisation", "yellow", ["newsletter", "app-email"], ["shifts", "sms"]),
  nonprofit("oss-funding", "Open-source or community funding", "green", [], [])
];

/** No type fits: the base, and gaps named with hit as they come. */
export const OTHER_TYPE = "other";

export const typeById = (id: string): BusinessType | undefined => BUSINESS_TYPES.find((x) => x.id === id);
export const gapById = (id: string): Gap | undefined => (Object.prototype.hasOwnProperty.call(GAPS, id) ? GAPS[id] : undefined);

/** What a type is covered for, as text */
export const coveredOf = (type: BusinessType | null): string[] => [...new Set([...BASE, ...(type?.covers ?? [])])].map((id) => COVERED[id]);

/** Gaps with companions, for /works-with: one row per gap that has one */
export const gapsWithCompanions = (): Gap[] => Object.values(GAPS).filter((x) => x.use.length);

// ---------- Recording (D1, migration 0071) ----------

/** At most this many hits a company per UTC day are recorded */
export const HITS_PER_DAY = 50;

/** The company's type and its gaps (the latest call wins). Never throws. */
export async function recordFit(db: D1Database, companyId: string, typeId: string, gaps: string[], now = Date.now()): Promise<boolean> {
  try {
    await db
      .prepare(`INSERT INTO business_fit (company_id, type_id, gaps, at) VALUES (?, ?, ?, ?) ON CONFLICT(company_id) DO UPDATE SET type_id = excluded.type_id, gaps = excluded.gaps, at = excluded.at`)
      .bind(companyId, typeId, gaps.join(","), new Date(now).toISOString())
      .run();
    return true;
  } catch (e) {
    console.log("business fit not recorded", String(e).slice(0, 120));
    return false;
  }
}

/** A gap looked up: its id only. At
 *  most HITS_PER_DAY a company a UTC day. Never throws. */
export async function recordHit(db: D1Database, companyId: string, gapId: string, now = Date.now()): Promise<boolean> {
  try {
    const day = new Date(now).toISOString().slice(0, 10);
    const n = await db.prepare(`SELECT COUNT(*) AS n FROM business_gap_hit WHERE company_id = ? AND at >= ?`).bind(companyId, day).first<{ n: number }>();
    if (Number(n?.n) >= HITS_PER_DAY) return false;
    await db.prepare(`INSERT INTO business_gap_hit (company_id, gap_id, at) VALUES (?, ?, ?)`).bind(companyId, gapId, new Date(now).toISOString()).run();
    return true;
  } catch (e) {
    console.log("gap hit not recorded", String(e).slice(0, 120));
    return false;
  }
}

/** Deleting a company: its records go too (companies.ts). */
export async function forgetBusinessFit(db: D1Database, companyId: string): Promise<void> {
  for (const table of ["business_fit", "business_gap_hit"]) {
    try {
      await db.prepare(`DELETE FROM ${table} WHERE company_id = ?`).bind(companyId).run();
    } catch (e) {
      if (!/no such table/i.test(String(e))) throw e;
    }
  }
}

// ---------- The report (/admin/metrics "Gaps founders hit") ----------

export interface GapRow {
  gap: string;
  label: string;
  kind: GapKind | "other";
  /** Companies whose type has this gap (businessFit, last N days) */
  inFit: number;
  /** Hits, and the companies they came from */
  hits: number;
  hitCompanies: number;
}

export interface GapReport {
  days: number;
  rows: GapRow[];
  /** Companies per type */
  types: { type: string; companies: number }[];
  /** The latest free-text hits */
  other: { note: string; at: string }[];
}

/** Gaps by how often founders' agents met them, eval companies left out. */
export async function gapReport(db: D1Database, opts: { now?: number; days?: number } = {}): Promise<GapReport> {
  const days = opts.days ?? 30;
  const since = new Date((opts.now ?? Date.now()) - days * 86400_000).toISOString();
  const fits = await db.prepare(`SELECT type_id, gaps FROM business_fit WHERE at >= ? AND ${notEvalCompany("company_id")}`).bind(since).all<{ type_id: string; gaps: string }>();
  const hits = await db
    .prepare(`SELECT gap_id, COUNT(*) AS n, COUNT(DISTINCT company_id) AS c FROM business_gap_hit WHERE at >= ? AND ${notEvalCompany("company_id")} GROUP BY gap_id`)
    .bind(since)
    .all<{ gap_id: string; n: number; c: number }>();
  const other = await db
    .prepare(`SELECT note, at FROM business_gap_hit WHERE gap_id = 'other' AND note IS NOT NULL AND at >= ? AND ${notEvalCompany("company_id")} ORDER BY at DESC LIMIT 20`)
    .bind(since)
    .all<{ note: string; at: string }>();
  const rows = new Map<string, GapRow>();
  const row = (id: string): GapRow => {
    let r = rows.get(id);
    if (!r) {
      const gap = gapById(id);
      rows.set(id, (r = { gap: id, label: gap?.label ?? (id === "other" ? "Other (free text)" : id), kind: gap?.kind ?? "other", inFit: 0, hits: 0, hitCompanies: 0 }));
    }
    return r;
  };
  const types = new Map<string, number>();
  for (const f of fits.results ?? []) {
    types.set(f.type_id, (types.get(f.type_id) ?? 0) + 1);
    for (const id of String(f.gaps || "").split(",").filter(Boolean)) row(id).inFit++;
  }
  for (const h of hits.results ?? []) {
    const r = row(h.gap_id);
    r.hits += Number(h.n);
    r.hitCompanies += Number(h.c);
  }
  return {
    days,
    rows: [...rows.values()].sort((a, b) => b.hitCompanies - a.hitCompanies || b.hits - a.hits || b.inFit - a.inFit || a.gap.localeCompare(b.gap)),
    types: [...types].map(([type, companies]) => ({ type, companies })).sort((a, b) => b.companies - a.companies || a.type.localeCompare(b.type)),
    other: (other.results ?? []).map((o) => ({ note: o.note, at: o.at }))
  };
}
