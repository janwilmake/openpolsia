// Whether X DMs are on (inbox-x-dm.ts): the four X_CHAT_* secrets, all of
// them and well formed. On its own, so the sign-in (social.ts xScopes) can
// ask without loading the inbox or the kit.
import type { Env } from "../../platform/types";

/** The app owner's key and the app it belongs to */
export interface XChatConfig {
  /** exportKeys() of the app owner's key, base64 */
  keys: string;
  /** The version X gave that key */
  version: string;
  ownerId: string;
  /** The X app's numeric id (not its OAuth client id) */
  appId: string;
}

const ID = /^\d{1,19}$/;
const VERSION = /^\d{1,25}$/;
/** 64 bytes */
const KEYS = /^[A-Za-z0-9+/]{86}==$/;

export function xchatConfig(env: Partial<Env> | undefined): XChatConfig | null {
  const keys = env?.X_CHAT_KEYS?.trim() || "";
  const version = env?.X_CHAT_KEY_VERSION?.trim() || "";
  const ownerId = env?.X_CHAT_OWNER_ID?.trim() || "";
  const appId = env?.X_CHAT_APP_ID?.trim() || "";
  return KEYS.test(keys) && VERSION.test(version) && ID.test(ownerId) && ID.test(appId) ? { keys, version, ownerId, appId } : null;
}
