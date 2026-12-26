// shareLinks: one link per channel to a live app (the website by default),
// tagged ?ref=<channel> so getAnalytics counts each channel as a source
// (analytics.ts referrerHost), and where the network has one, a link that
// opens its composer with the post filled in. Nothing is posted: the founder
// opens the link and posts. The launch skill (launch-day.md) uses it.
import { tool } from "ai";
import { z } from "zod/v4";
import { MAIN_APP } from "../../capabilities/hosting/apps";
import { tagUrl } from "../../platform/cards";
import { isSourceTag } from "../../capabilities/analytics/analytics";
import type { ToolContext } from "./context";

/** The channels a launch usually needs, in this order. */
export const SHARE_CHANNELS = ["x", "linkedin", "bluesky", "threads", "reddit", "facebook", "hackernews", "producthunt", "indiehackers", "whatsapp", "email"];

const enc = encodeURIComponent;

/** A link that opens the network's composer with the post (text and the
 *  tagged link) filled in, or null when the network has none. */
export function composeLink(channel: string, url: string, text: string, title: string): string | null {
  const post = text ? `${text}\n\n${url}` : url;
  switch (channel) {
    case "x":
      return `https://twitter.com/intent/tweet?text=${enc(post)}`;
    case "linkedin":
      return `https://www.linkedin.com/feed/?shareActive=true&text=${enc(post)}`;
    case "bluesky":
      return `https://bsky.app/intent/compose?text=${enc(post)}`;
    case "threads":
      return `https://www.threads.net/intent/post?text=${enc(post)}`;
    case "reddit":
      return `https://www.reddit.com/submit?url=${enc(url)}&title=${enc(title)}`;
    case "facebook":
      return `https://www.facebook.com/sharer/sharer.php?u=${enc(url)}`;
    case "hackernews":
      return `https://news.ycombinator.com/submitlink?u=${enc(url)}&t=${enc(title)}`;
    case "whatsapp":
      return `https://wa.me/?text=${enc(post)}`;
    case "sms":
      return `sms:?&body=${enc(post)}`;
    case "email":
      return `mailto:?subject=${enc(title)}&body=${enc(post)}`;
    default:
      return null;
  }
}

export function shareLinksTool(ctx: ToolContext) {
  return tool({
    description:
      "Links to share outside a post card (a bio, a newsletter, a directory, a group; a post on a network goes out with requestApproval): the live page with ?ref=<channel> per channel, and a link that opens the post filled in where a network has one. Nothing is posted. channels: any names (default x, linkedin, producthunt and more).",
    inputSchema: z.object({
      app: z.string().optional().describe('A live app (default the website, "site")'),
      path: z.string().max(200).optional().describe('A page of it, e.g. "/pricing"; default "/"'),
      text: z.string().max(2000).optional().describe("The post, without the link (added per channel)"),
      title: z.string().max(300).optional().describe("Headline for Reddit, Hacker News, email (default: first line)"),
      channels: z.array(z.string()).max(30).optional().describe("Lowercase names as analytics shows them, e.g. x, newsletter")
    }),
    execute: async ({ app, path, text, title, channels }) => {
      const apps = ctx.apps;
      const name = app || MAIN_APP;
      if (!apps?.hasApp(name)) return { error: `There is no app called ${name}.` };
      await apps.ownDomains().catch(() => null);
      const base = apps.list(ctx.companySlug).find((a) => a.name === name)?.liveUrl;
      if (!base) return { error: `${name} isn't live yet: promoteApp first, then share its live address.` };
      let url: URL;
      try {
        url = new URL(path || "/", base + "/");
      } catch {
        return { error: 'path must be a page of the app, like "/pricing".' };
      }
      if (url.origin !== new URL(base).origin || !(path || "/").startsWith("/")) return { error: 'path must be a page of the app, like "/pricing".' };
      const wanted = (channels?.length ? channels : SHARE_CHANNELS).map((c) => String(c).trim().toLowerCase());
      const bad = wanted.filter((c) => !isSourceTag(c));
      if (bad.length) return { error: `Not a channel name: ${bad.join(", ")}. Use lowercase letters, digits, ".", "_" or "-", at most 40 characters.` };
      const body = (text || "").trim();
      const head = (title || body.split("\n")[0] || ctx.companyName).trim().slice(0, 300);
      const links = [...new Set(wanted)].map((channel) => {
        const tagged = tagUrl(url.toString(), channel);
        const post = composeLink(channel, tagged, body, head);
        return { channel, url: tagged, ...(post ? { post } : {}) };
      });
      return {
        links,
        note: "url: the tagged address for that channel (bios, directories, newsletters, replies). post: opens the network with the post filled in; the founder checks it and posts. Visits show per channel in getAnalytics (sources)."
      };
    }
  });
}
