// connectSocial with nothing else (tool-surface.ts: its "show" action): the
// company's social accounts in the chat, with an MCP app (mcp-apps.ts; its
// view mcp-apps/social.html). Getting seen starts here, once the website is
// live (founder-step.ts).
//
// - A tile per network (SOCIAL_APP_NETWORKS), its logo (socialView):
//   connected (its handle), or grey with one button, or "soon" (the
//   network's app isn't open to everyone yet). One line under them: no
//   account yet, sign up there first. The text has each network's own
//   sign-up (SIGN_UP).
//   A personal account counts in every company its person is in
//   (personal.ts), so a second company shows it connected at once.
// - The button opens that network's one-time link (social-connect.ts,
//   connectSocial network): its page says whose the account is, theirs or
//   the company's, before the network's sign-in. The view makes it on the
//   click (connectSocial's limits and roles apply).
// - The result's text has the same rows, for clients without apps. Someone
//   else who sets up the company's own accounts gets one page for all of
//   them, the social link (social-link.ts), when the founder asks.
// - Unipile (unipile-app.ts): one line under the rows when it is set up; its
//   button asks the founder's AI in the chat, which then shows the risk.
import type { Env } from "../../platform/types";
import type { McpCallAnswer, McpToolDef } from "../../mcp/mcp-tools";
import { networksFor } from "../../mcp/mcp-claude";
import { NETWORK_LABEL, accountPerson, usableAccounts, type AccountRow, type SocialNetwork } from "./social";
import { personalScope } from "./personal";
import { linkConnectable, ownAccount, whoOf } from "./social-link";
import { UNIPILE_LABEL, UNIPILE_OFFERED, unipileConnectOn, unipileMonthly } from "./unipile";
import { SIMPLE_ICONS } from "../../platform/pages/brand-icons";

// A new URI per change hosts must see (mcp-apps.ts RETIRED_URIS)
export const SOCIAL_URI = "ui://openpolsia/social-3.html";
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
    "A panel for the founder with a tile per network (LinkedIn, X, Bluesky, TikTok, Threads, Instagram, Facebook Page), connected or not, one button each that opens a page to connect their own account (then in every company they are in) or the company's, and the network's own sign-up for one they have no account on. Without a panel the same rows come as text.",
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
  /** A personal account: "yours", or whose */
  whose?: string;
  again?: boolean;
  signUp?: string;
}

/** The rows, pure: the checks use it. rows: those the company can use
 *  (usableAccounts); userId: who looks */
export function socialRows(env: Partial<Env> | undefined, rows: AccountRow[], userId?: string): SocialRow[] {
  const theirs = (r: AccountRow) => !!userId && r.company_id === personalScope(userId);
  return SOCIAL_APP_NETWORKS.map((network) => {
    const label = LABEL[network];
    // The company's own (a colleague's doesn't count), else theirs, else another member's
    const own = ownAccount(rows, network);
    if (own) return { network, label, state: "connected", who: whoOf(own) };
    const people = rows.filter((r) => r.network === network && r.owner_kind === "user" && r.last_error !== "reconnect");
    const person = people.find(theirs) ?? people[0];
    if (person) return { network, label, state: "connected", who: whoOf(person), whose: theirs(person) ? "yours" : accountPerson(person) || "a member" };
    if (!linkConnectable(env, network)) return { network, label, state: "coming", signUp: SIGN_UP[network] };
    const again = rows.some((r) => r.network === network && (r.owner_kind === "founder" || theirs(r)) && r.last_error === "reconnect");
    return { network, label, state: "connect", ...(again ? { again: true } : {}), signUp: SIGN_UP[network] };
  });
}

const rowText = (r: SocialRow) =>
  r.state === "connected"
    ? `${r.label}: connected (${r.who}${r.whose ? `, ${r.whose}` : ""})`
    : r.state === "coming"
      ? `${r.label}: in review at ${r.label}, not open yet (no account yet? ${r.signUp})`
      : `${r.label}: ${r.again ? "connect again" : "not connected"} (no account yet? ${r.signUp})`;

/** connectSocial with nothing else, for a company the caller may see. */
export async function socialAppCall(env: Env, x: { company: { id: string; slug: string; name: string }; userId?: string; panel: boolean; chatgpt?: boolean; claude?: boolean }): Promise<McpCallAnswer> {
  const all = socialRows(env, await usableAccounts(env.DB, x.company.id), x.userId);
  // ChatGPT and Claude: no row to connect a network they open no page for (mcp-claude.ts networksFor)
  const rows = all.filter((r) => r.state === "connected" || networksFor(x, [r.network]).length);
  const open = rows.filter((r) => r.state === "connect").map((r) => r.network);
  const connected = rows.filter((r) => r.state === "connected").length;
  const unipile = unipileConnectOn(env) ? { networks: UNIPILE_OFFERED.map((n) => UNIPILE_LABEL[n]), price: `${unipileMonthly()} a month per account` } : null;
  const next = connected
    ? "Next, once the founder says they're done here: their first post as a post card (requestApproval kind post), the one you showed them if you did, with the website's link if it is live (it gets ?ref=<network> by itself). One network is enough to start: offer a second one once a post brought visitors."
    : "Once one is connected (one is enough to start): their first post as a post card (requestApproval kind post), the one you showed them if you did.";
  const text = [
    `Social accounts of ${x.company.name}:`,
    ...rows.map((r) => `- ${rowText(r)}`),
    // Stopped working, and no button for it here (mcp-claude.ts)
    ...(x.claude ? all.filter((r) => r.again && !rows.includes(r)).map((r) => `- ${r.label}: the connection stopped working; it can be connected again with another AI app (not Claude or ChatGPT)`) : []),
    x.panel
      ? open.length
        ? "A panel shows the founder these rows: each button opens a page to connect that network, their own account or the company's. Nothing to do until they say they're done; socialMedia accounts then shows what is connected."
        : "A panel shows the founder these rows."
      : open.length
        ? "This client shows no panel: give the founder these rows and ask which one they want to connect first; connectSocial network gives its link, one at a time."
        : "Give the founder these rows.",
    ...(unipile && !x.panel ? [`Only if the founder asks (an official connection missing or in review): their own login through Unipile (${unipile.networks.join(", ")}; unofficial, ${unipile.price}): connectUnipile.`] : []),
    next
  ].join("\n");
  return {
    content: [{ type: "text", text }],
    structuredContent: { company: { name: x.company.name, slug: x.company.slug }, networks: rows, open, ...(unipile ? { own: { label: "Own login (Unipile)", ask: `Connect my own ${unipile.networks.join(" or ")} login through Unipile: tell me the risk first.` } } : {}) },
    isError: false
  };
}

/** A view with these networks' logos in it (Simple Icons, CC0): served as one file */
export const withIcons = (html: string, networks: readonly string[]): string =>
  html.replace("{}/*ICONS*/", () => JSON.stringify(Object.fromEntries(networks.map((n) => [n, { hex: SIMPLE_ICONS[n]?.hex, path: SIMPLE_ICONS[n]?.path }]))));
/** The view with the networks of this app */
export const socialView = (html: string): string => withIcons(html, SOCIAL_APP_NETWORKS);
