// The domain steps view (mcp-apps/domain.html, served by mcp-apps.ts): the
// steps of one domain and their live state (domain-progress.ts), on the
// answers of setupDomain and domainStatus (tool-surface.ts: their first
// actions' tools carry it). It polls domainStatus steps while it is open
// and runs a step's one-click action (setupEmail domain). Here, apart from
// the HTML, so the company's tool list (mcp-tools.ts) can name it.

// A new URI per change hosts must see (mcp-apps.ts RETIRED_URIS)
export const DOMAIN_URI = "ui://openpolsia/domain-1.html";

/** The working tools whose answers the view shows */
export const DOMAIN_VIEW_TOOLS: readonly string[] = ["setupDomain", "domainSteps"];

export const domainViewMeta = () => ({ ui: { resourceUri: DOMAIN_URI, visibility: ["model", "app"] }, "ui/resourceUri": DOMAIN_URI });
