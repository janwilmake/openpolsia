// Every network's posting adapter (post-adapters.ts). A new network: export
// its adapter from its module (no top-level side effects) and add it to the
// list below. postAdapter registers them once, when social.ts first asks
// (like inbox-all.ts: a module that registers itself on import is a side
// effect esbuild can't move, and the Worker's first part grows).
import { POST_ADAPTERS, registerPostAdapter, type PostAdapter } from "./post-adapters";
import { linkedInPagePost, linkedInPost } from "./social-linkedin";
import { xPost } from "./social-x";
import { blueskyPost } from "./social-bluesky";
import { tiktokPost } from "./social-tiktok";
import { facebookPost, instagramPost, threadsPost } from "./social-meta";
import { mastodonPost } from "./social-mastodon";
import { morePosts } from "./social-more";

let loaded = false;
/** How this network posts (undefined: it doesn't, here) */
export function postAdapter(network: string): PostAdapter | undefined {
  if (!loaded) {
    loaded = true;
    for (const a of [linkedInPost, linkedInPagePost, xPost, blueskyPost, tiktokPost, threadsPost, instagramPost, facebookPost, mastodonPost, ...morePosts()]) registerPostAdapter(a);
  }
  return POST_ADAPTERS[network];
}
