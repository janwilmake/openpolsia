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
    case "email":
      return `mailto:?subject=${enc(title)}&body=${enc(post)}`;
    default:
      return null;
  }
}

export function shareLinksTool(ctx: ToolContext) {
  return tool({
    description:
      "Share links for a launch or a post: the live address of the website (or an app, or one of its pages) with ?ref=<channel> per channel, so getAnalytics shows which channel brought visitors and sign-ups; and for networks that have one, a link that opens the post filled in (text plus the tagged link). Nothing is posted: give the founder the links, they post. Default channels: " +
      SHARE_CHANNELS.join(", ") +
      ". Any other channel name works too (a newsletter, a directory, a podcast): you get its tagged link.",
    inputSchema: z.object({
      app: z.string().optional().describe('The app; leave out for the website ("site"). It must be live.'),
      path: z.string().max(200).optional().describe('A page of it, e.g. "/pricing"; default "/"'),
      text: z.string().max(2000).optional().describe("The post, without the link (it is added, tagged per channel)"),
      title: z.string().max(300).optional().describe("A headline for Reddit, Hacker News and email; default the text's first line"),
      channels: z.array(z.string()).max(30).optional().describe("Channel names as they should show in analytics, lowercase (e.g. x, linkedin, producthunt, newsletter)")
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
