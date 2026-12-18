// connectSocial with nothing else (tool-surface.ts: its "show" action): the
// company's social accounts in the chat, with an MCP app (mcp-apps.ts; its
// view mcp-apps/social.html). Getting seen starts here, once the website is
// live (founder-step.ts).
//
// - A tile per network (SOCIAL_APP_NETWORKS), its logo (socialView):
//   connected (its handle), or grey with one button, or "soon" (the
//   network's app isn't open to everyone yet). One line under them: sign up
//   with the company's sign-up email (signup-codes.ts), so the codes the
//   networks send come to the company. The text has each network's own
//   sign-up (SIGN_UP).
// - The button opens the social link (social-link.ts, connectSocial link):
//   one page where the founder, on any device, or whoever they send it to,
//   signs up and connects every network, with no account here. The view
//   makes it on the first click (one link for all the rows not connected,
//   the founder's own calls: socialLink's limits and roles apply) and opens
//   it for every button after.
// - The result's text has the same rows and links, for clients without
//   apps; it tells the AI to make that link with connectSocial link.
// - Unipile (unipile-app.ts): one line under the rows when it is set up; its
//   button asks the founder's AI in the chat, which then shows the risk.
import type { Env } from "../../platform/types";
import type { McpCallAnswer, McpToolDef } from "../../mcp/mcp-tools";
import { chatGptNetworks } from "../../mcp/mcp-chatgpt";
import { companyBrand } from "../../platform/brand";
import { NETWORK_LABEL, companyAccounts, type AccountRow, type SocialNetwork } from "./social";
import { linkConnectable, ownAccount, whoOf } from "./social-link";
import { signupAddress } from "./signup-codes";
import { UNIPILE_LABEL, UNIPILE_OFFERED, unipileConnectOn, unipileMonthly } from "./unipile";
import { SIMPLE_ICONS } from "../../platform/pages/brand-icons";

// A new URI per change hosts must see (mcp-apps.ts RETIRED_URIS)
export const SOCIAL_URI = "ui://openpolsia/social-2.html";
/** The working tool (listed as connectSocial show, or connectSocial alone) */
export const SOCIAL_APP_NAME = "socialAccountsApp";
/** The rows: the networks a post card goes out on, as the MCP instructions name them */
export const SOCIAL_APP_NETWORKS = ["linkedin", "x", "bluesky", "tiktok", "threads", "instagram", "facebook"] as const satisfies readonly SocialNetwork[];
type AppNetwork = (typeof SOCIAL_APP_NETWORKS)[number];
const LABEL: Record<AppNetwork, string> = { ...(NETWORK_LABEL as Record<AppNetwork, string>), facebook: "Facebook Page" };
/** Each network's own sign-up page */
export const SIGN_UP: Record<AppNetwork, string> = {
  linkedin: "https://www.linkedin.com/signup",
  x: "https://x.com/i/flow/signup",
  bluesky: "https://bsky.app/",
  tiktok: "https://www.tiktok.com/signup",
  threads: "https://www.threads.com/",
  instagram: "https://www.instagram.com/accounts/emailsignup/",
  facebook: "https://www.facebook.com/pages/create"
};

export const SOCIAL_APP_TOOL: McpToolDef = {
  name: SOCIAL_APP_NAME,
  title: "Social Accounts to Connect",
  description:
    "The first step once the website is live: a panel for the founder with a tile per network (LinkedIn, X, Bluesky, TikTok, Threads, Instagram, Facebook Page), connected or not, one button each that opens the social link (one page where they, on any device, or someone they send it to, sign up and connect), and the network's own sign-up for one they have no account on. Without a panel the same rows come as text. Once one is connected: draft 3 launch posts as post cards.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  _meta: { ui: { resourceUri: SOCIAL_URI, visibility: ["model", "app"] }, "ui/resourceUri": SOCIAL_URI }
};

export interface SocialRow {
  network: AppNetwork;
  label: string;
  /** connected; connect (not yet, or again: again true); coming (in review) */
  state: "connected" | "connect" | "coming";
  who?: string;
  again?: boolean;
  signUp?: string;
}

/** The rows, pure: the checks use it */
export function socialRows(env: Partial<Env> | undefined, rows: AccountRow[]): SocialRow[] {
  return SOCIAL_APP_NETWORKS.map((network) => {
    const label = LABEL[network];
    // As the social link's page reads them: the company's own (a colleague's doesn't count)
    const acct = ownAccount(rows, network);
    if (acct) return { network, label, state: "connected", who: whoOf(acct) };
    if (!linkConnectable(env, network)) return { network, label, state: "coming", signUp: SIGN_UP[network] };
    const again = rows.some((r) => r.network === network && r.owner_kind === "founder" && r.last_error === "reconnect");
    return { network, label, state: "connect", ...(again ? { again: true } : {}), signUp: SIGN_UP[network] };
  });
}

const rowText = (r: SocialRow) =>
  r.state === "connected"
    ? `${r.label}: connected (${r.who})`
    : r.state === "coming"
      ? `${r.label}: in review at ${r.label}, not open yet (no account yet? ${r.signUp})`
      : `${r.label}: ${r.again ? "connect again" : "not connected"} (no account yet? ${r.signUp})`;

/** connectSocial with nothing else, for a company the caller may see. */
export async function socialAppCall(env: Env, x: { company: { id: string; slug: string; name: string }; panel: boolean; chatgpt?: boolean }): Promise<McpCallAnswer> {
  const all = socialRows(env, await companyAccounts(env.DB, x.company.id));
  // ChatGPT: no row to connect a network with a pasted password (mcp-chatgpt.ts)
  const rows = x.chatgpt ? all.filter((r) => r.state === "connected" || chatGptNetworks([r.network]).length) : all;
  const signup = await signupAddress(env.DB, { id: x.company.id, slug: x.company.slug }, await companyBrand(env.DB, x.company.id)).catch(() => null);
  const open = rows.filter((r) => r.state === "connect").map((r) => r.network);
  const connected = rows.filter((r) => r.state === "connected").length;
  const unipile = unipileConnectOn(env) ? { networks: UNIPILE_OFFERED.map((n) => UNIPILE_LABEL[n]), price: `${unipileMonthly()} a month per account` } : null;
  const link = open.length ? `connectSocial link with companies ["${x.company.slug}"] and networks ${JSON.stringify(open)}` : null;
  const next = connected
    ? "Next, once the founder says they're done here: draft 3 launch posts about the business as post cards (requestApproval kind post), one per message, each with the website's link (it gets ?ref=<network> by itself)."
    : "Once one is connected: draft 3 launch posts as post cards (requestApproval kind post), one per message.";
  const text = [
    `Social accounts of ${x.company.name}:`,
    ...rows.map((r) => `- ${rowText(r)}`),
    ...(signup ? [`New accounts: sign up with ${signup}; the codes the networks email there show on the social link's page.`] : []),
    x.panel
      ? open.length
        ? "A panel shows the founder these rows: each button opens the social link, where they (on any device) or someone they send it to sign up and connect. Nothing to do until they say they're done; socialMedia accounts then shows what is connected."
        : "A panel shows the founder these rows."
      : link
        ? `This client shows no panel: give the founder these rows, and for the connecting the social link: ${link} (one page for all of them, on any device; they can send it to whoever sets up their accounts).`
        : "Give the founder these rows.",
    ...(unipile && !x.panel ? [`Only if the founder asks (an official connection missing or in review): their own login through Unipile (${unipile.networks.join(", ")}; unofficial, ${unipile.price}): connectUnipile.`] : []),
    next
  ].join("\n");
  return {
    content: [{ type: "text", text }],
    structuredContent: { company: { name: x.company.name, slug: x.company.slug }, networks: rows, open, ...(signup ? { signup } : {}), ...(unipile ? { own: { label: "Own login (Unipile)", ask: `Connect my own ${unipile.networks.join(" or ")} login through Unipile: tell me the risk first.` } } : {}) },
    isError: false
  };
}

/** The view with the networks' logos in it (Simple Icons, CC0): served as one file */
export const socialView = (html: string): string =>
  html.replace("{}/*ICONS*/", JSON.stringify(Object.fromEntries(SOCIAL_APP_NETWORKS.map((n) => [n, { hex: SIMPLE_ICONS[n]?.hex, path: SIMPLE_ICONS[n]?.path }]))));
