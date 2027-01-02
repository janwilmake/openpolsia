// "Personal socials", on /account (id socials): somebody's own accounts
// (personal.ts), one icon per network they can be on, apart from what their
// companies connected. Connect makes a one-time link for no company
// (social-connect.ts), whose page says who can use the account before the
// network's sign-in and ends back here (the step after an invite says it
// itself, above the buttons: straight to the sign-in from there); Disconnect takes it out of every
// company. Behind a connected icon, what was posted from it: per company,
// with who asked and approved (pages/personal-socials.ts), and a switch per
// company for its comments and messages in that inbox (inbox-share.ts).
import type { Env } from "../../platform/types";
import { brandSiteHost } from "../../platform/brand";
import { reserveDailyLimit } from "../../platform/caps";
import { lastGrant, networksFor } from "../../mcp/mcp-claude";
import { setShares, sharesOf } from "./inbox-share";
import { personalPosts, personalScope, whose } from "./personal";
import {
  CONNECT_LINKS_PER_DAY,
  NETWORK_LABEL,
  SOCIAL_NETWORKS,
  accountProfile,
  accountByKey,
  companyAccounts,
  createConnectLink,
  disconnectAccount,
  isSocialNetwork,
  socialLinkOrigin,
  type SocialNetwork
} from "./social";
import { connectableByAnyone } from "../../platform/business-fit";
import { linkConnectable, whoOf } from "./social-link";

/** POST network: on to its connect page; POST key: disconnected (account-routes.ts) */
export const ACCOUNT_SOCIALS_API = "/api/account/socials";
/** Where they are shown, and where a sign-in started there ends */
export const SOCIALS_HOME = "/account#socials";
/** ... or on the step after an invite (start-flow.ts) */
export const SOCIALS_START = "/start/socials";
/** The page a sign-in started on: its link's back and back_site (migration
 *  0184), on that site only when it is one of ours (brand.ts) */
export function socialsPlace(back: string | null | undefined, site?: string | null): string {
  const host = site ? brandSiteHost(site) : null;
  return `${host ? `https://${host}` : ""}${back === "start" ? SOCIALS_START : SOCIALS_HOME}`;
}

export interface PersonalAccount {
  key: string;
  who: string;
  url: string | null;
  /** The network wants them to sign in again */
  again: boolean;
  /** The newest posts from it, per company */
  posted: { company: string; posts: { url: string; words: string | null; on: string; asked: string | null; approved: string | null }[] }[];
  /** Its comments and messages in each company's inbox; none: not on this network, or not open yet */
  shares?: { id: string; company: string; on: boolean }[];
}
/** The networks with one of their accounts, or where one can be connected now;
 *  last those only shown: they wait for the network's approval (soon) */
export type PersonalSocials = { network: string; label: string; connectable: boolean; soon: boolean; accounts: PersonalAccount[] }[];

/** The newest posts read (all accounts), and shown per account and company */
const POSTS_READ = 100;
const POSTS_SHOWN = 3;

/** Their own accounts can be connected there now. Not Bluesky while the AI they
 *  used last is Claude (mcp-claude.ts): one connected before stays. */
const connectableFor = (env: Env, last: Awaited<ReturnType<typeof lastGrant>>) => (network: SocialNetwork): boolean =>
  whose(network) !== "company" && linkConnectable(env, network) && networksFor(last ?? {}, [network]).length > 0;

/** Built, for a person's own account too, and open to everyone once the network
 *  approves our app (business-fit.ts has the statuses) */
const comingSoon = (network: SocialNetwork) => whose(network) !== "company" && !connectableByAnyone(network);

/** Four reads of our own database at once; no network is asked anything */
export async function personalSocials(env: Env, userId: string): Promise<PersonalSocials> {
  const [rows, posts, last, shares] = await Promise.all([
    companyAccounts(env.DB, personalScope(userId)),
    // (before migration 0184: none)
    personalPosts(env.DB, userId, POSTS_READ).catch(() => []),
    lastGrant(env, userId),
    sharesOf(env, { userId })
  ]);
  const connectable = connectableFor(env, last);
  const postedFrom = (network: string, key: string): PersonalAccount["posted"] => {
    const by = new Map<string, PersonalAccount["posted"][number]>();
    for (const p of posts) {
      if (p.network !== network || p.account_key !== key) continue;
      const at = by.get(p.company_id) ?? { company: p.company || "A deleted company", posts: [] };
      if (at.posts.length < POSTS_SHOWN) at.posts.push({ url: p.url, words: p.words, on: p.posted_at.slice(0, 10), asked: p.asked, approved: p.approved });
      by.set(p.company_id, at);
    }
    return [...by.values()];
  };
  const all = SOCIAL_NETWORKS.map((network) => ({
    network,
    label: NETWORK_LABEL[network],
    connectable: connectable(network),
    soon: comingSoon(network),
    accounts: rows
      .filter((r) => r.network === network)
      .map((r) => ({
        key: r.account_key,
        who: whoOf(r),
        url: accountProfile(r).profileUrl,
        // (as social.ts accessToken: a refresh token that ran out too)
        again: r.last_error === "reconnect" || (!!r.expires_at && Number(r.expires_at) <= Date.now() && (!r.refresh_enc || (!!r.refresh_expires_at && Number(r.refresh_expires_at) <= Date.now()))),
        posted: postedFrom(network, r.account_key),
        shares: shares.filter((s) => s.account.account_key === r.account_key).map((s) => ({ id: s.company, company: s.companyName, on: s.on }))
      }))
  }));
  return [
    ...all.filter((n) => n.connectable || n.accounts.length),
    ...all.filter((n) => !n.connectable && !n.accounts.length && n.soon)
  ];
}

/** A button there, for the signed-in user: where to go on */
export async function changeAccountSocials(env: Env, userId: string, origin: string, form: URLSearchParams, waitUntil: (p: Promise<unknown>) => void): Promise<{ to: string } | { error: string; status: number }> {
  const key = form.get("key");
  // Its comments and messages in a company's inbox, or every one's (company all)
  const share = form.get("share");
  if (share === "on" || share === "off") {
    const at = form.get("company");
    if (!at) return { error: "Say which company.", status: 400 };
    const user = await env.DB.prepare(`SELECT email FROM "user" WHERE id = ?`).bind(userId).first<{ email: string }>();
    await setShares(env, { id: userId, email: user?.email }, { ...(at === "all" ? {} : { company: at }), ...(key ? { key } : {}) }, share === "on", "page");
    return { to: form.get("from") === "company" && at !== "all" ? `/dashboard/${encodeURIComponent(at)}` : SOCIALS_HOME };
  }
  if (key) {
    const row = await accountByKey(env.DB, personalScope(userId), key);
    if (row) await disconnectAccount(env, env.DB, row.company_id, row, waitUntil);
    return { to: SOCIALS_HOME };
  }
  const network = String(form.get("network") || "");
  if (!isSocialNetwork(network) || !connectableFor(env, await lastGrant(env, userId))(network)) return { error: "That network can't be connected here now.", status: 400 };
  if (!(await reserveDailyLimit(env.DB, `social_connect_links:${personalScope(userId)}`, CONNECT_LINKS_PER_DAY))) return { error: "Too many tries today. Try again tomorrow.", status: 429 };
  // add: the same account again renews it, another one comes next to it
  // (never in its place). TikTok's sign-in has one site of ours: there the
  // same person signs in again, and comes back to this one.
  const at = socialLinkOrigin(origin, network);
  const link = await createConnectLink(env.DB, at, { grantId: "", companyId: personalScope(userId), network, ...(form.get("from") === "start" ? { back: "start" as const } : {}), ...(at === origin ? {} : { backSite: brandSiteHost(new URL(origin).hostname) }), add: true, personal: true });
  return { to: link.url };
}
