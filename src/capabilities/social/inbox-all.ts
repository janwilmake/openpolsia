// Every social inbox provider (inbox-providers.ts). A new network: export
// its provider from its module (inbox-<network>.ts, no top-level side
// effects) and add it to the list below. loadInboxProviders registers them
// once; inbox.ts calls it before it looks a provider up. (A module that
// registers itself on import is a side effect esbuild can't move: with
// the Worker's two parts it wraps modules in lazy inits, and the first part
// grows: check:app-part.)
import { registerInboxProvider } from "./inbox-providers";
import { blueskyInbox } from "./inbox-bluesky";
import { facebookInbox, instagramInbox, threadsInbox } from "./inbox-meta";
import { pollThreads, threadsPolls } from "./inbox-threads-read";
import { mastodonInbox } from "./inbox-mastodon";
import { telegramInbox } from "./inbox-telegram";
import { xInbox } from "./inbox-x";
import { gbpInbox } from "./inbox-gbp";
// The founder's own accounts through Unipile (unipile.ts): unipile_linkedin, unipile_instagram, ...
import { unipileInboxProviders } from "./inbox-unipile";
import { whatsappInbox } from "./inbox-whatsapp";

let loaded = false;
export function loadInboxProviders(): void {
  if (loaded) return;
  loaded = true;
  for (const p of [blueskyInbox, mastodonInbox, telegramInbox, xInbox, gbpInbox, instagramInbox, facebookInbox, { ...threadsInbox, poll: pollThreads, polls: threadsPolls }, whatsappInbox, ...unipileInboxProviders()]) registerInboxProvider(p);
}
