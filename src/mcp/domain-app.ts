// The domain steps view (mcp-apps/domain.html, served by mcp-apps.ts): one
// domain's steps as one line, left to right (domain-progress.ts), on
// domainSteps' answers only. A host shows a tool's view on every answer of
// that tool, so no tool whose other answers have no steps carries it
// (setupDomain's records, domainStatus' prices: no empty box). It only
// reads: from a fresh answer it asks domainSteps again while on screen and
// the open step waits on us; the blocking step's button sends the
// founder's own message to their AI. Here, apart from the HTML, so the
// company's tool list (mcp-tools.ts) can name it.

// A new URI per change hosts must see (mcp-apps.ts RETIRED_URIS)
export const DOMAIN_URI = "ui://openpolsia/domain-2.html";

/** The working tools whose answers the view shows */
export const DOMAIN_VIEW_TOOLS: readonly string[] = ["domainSteps"];

export const domainViewMeta = () => ({ ui: { resourceUri: DOMAIN_URI, visibility: ["model", "app"] }, "ui/resourceUri": DOMAIN_URI });
