// X's encryption for X Chat (src/vendor/chat-xdk: WebAssembly, 2 MB), in
// the one mode we use: a "connected app" (docs.x.com/xchat/chat-xdk/connected-apps).
// Loaded only when an X DM is read or sent (inbox-x-dm.ts import()s it), so
// no other request carries it.
//
// - The key is the app owner's (the X account our X app belongs to), never
//   a founder's: X clients wrap a copy of each 1:1 chat's key to it once the
//   founder allowed DMs. Whoever has it and a founder's token can read that
//   founder's X DMs: it is only in the Worker's secrets, and in memory while
//   one read or send runs (free()).
// - One session per read or send: it holds one founder's chat keys, so no
//   two companies ever share one.
// - It makes no request itself: the caller gives the two lookups (XChatLookups).
// - The kit's errors can quote what it was given: their text is never logged
//   or shown, only that it failed.
import { Chat, initSync } from "../../vendor/chat-xdk/chat_xdk_wasm.js";
import engine from "../../vendor/chat-xdk/chat_xdk_wasm_bg.wasm";
import type { XChatConfig } from "./xchat-config";

export interface XChatLookups {
  /** data of GET /2/users/{id}/public_keys, of one user */
  publicKeys(userId: string): Promise<unknown[]>;
  /** data of GET /2/chat/conversations/{id}/keys (the latest) */
  conversationKeys(conversationId: string): Promise<unknown[]>;
}

export interface XChatMessage {
  senderId: string;
  kind: string;
  text: string;
  attachments: number;
  /** The event as given, to find its row */
  encoded: string;
}

export interface XChatSend {
  conversationId: string;
  body: Record<string, unknown>;
}

let ready = false;
function start(): void {
  if (ready) return;
  initSync({ module: engine });
  ready = true;
}

export class XChatSession {
  // The kit's own types leave out the methods that say which keys are missing
  #chat: any;
  #lookups: XChatLookups;
  #asked = new Set<string>();

  constructor(cfg: XChatConfig, lookups: XChatLookups) {
    start();
    this.#lookups = lookups;
    this.#chat = new Chat();
    const keys = Uint8Array.from(atob(cfg.keys), (c) => c.charCodeAt(0));
    try {
      this.#chat.importKeys({ keys, signingKeyVersion: cfg.version });
    } finally {
      keys.fill(0);
    }
    this.#chat.setCacheKeys(true);
    this.#chat.setIdentity({ userId: cfg.ownerId, signingKeyVersion: cfg.version, clientAppId: cfg.appId });
  }

  async #addPublicKeys(ids: string[]): Promise<boolean> {
    const missing = [...new Set(ids.map(String))].filter((id) => !this.#asked.has(id));
    if (!missing.length) return false;
    const records: Record<string, unknown[]> = {};
    for (const id of missing) {
      const r = await this.#lookups.publicKeys(id);
      this.#asked.add(id);
      if (r.length) records[id] = r;
    }
    this.#chat.addPublicKeys(records);
    return Object.keys(records).length > 0;
  }

  /** Decrypt events (a chat's key changes first): the messages that opened
   *  and are signed by who sent them, or were never encrypted (X says who
   *  sent those), and the events that didn't open. */
  async read(events: string[]): Promise<{ messages: XChatMessage[]; unread: string[] }> {
    let r = this.#chat.decryptEvents({ events });
    if (await this.#addPublicKeys(this.#chat.missingPublicKeys(r))) r = this.#chat.decryptEvents({ events });
    const messages: XChatMessage[] = [];
    for (const { event, originalB64 } of r.events as any[]) {
      if (event?.type !== "message" || typeof originalB64 !== "string") continue;
      messages.push({
        senderId: String(event.senderId ?? ""),
        kind: String(event.content?.contentType ?? ""),
        text: typeof event.content?.text === "string" ? event.content.text : "",
        attachments: Array.isArray(event.content?.attachments) ? event.content.attachments.length : 0,
        encoded: originalB64
      });
    }
    return { messages, unread: Object.keys(r.errors || {}).map((i) => events[Number(i)]).filter((e) => typeof e === "string") };
  }

  /** The text, encrypted for the chat with the key it has now; null: the
   *  chat has no key we can open (older than the connection): newKey first. */
  async encrypt(conversationId: string, text: string): Promise<XChatSend | null> {
    await this.#addPublicKeys(this.#chat.missingPublicKeysFor("send", { conversationId }));
    const rest = this.#chat.needsConversationKey(conversationId, undefined);
    if (rest) {
      const records = await this.#lookups.conversationKeys(rest);
      if (!records.length) return null;
      try {
        await this.#addPublicKeys(this.#chat.missingPublicKeysForConversationKeyRecords(records));
        this.#chat.addConversationKeys(records);
      } catch {
        return null;
      }
      if (this.#chat.needsConversationKey(conversationId, undefined)) return null;
    }
    const p = this.#chat.encryptMessage({ conversationId, text });
    return { conversationId: p.restConversationId, body: p.requestBody };
  }

  /** A new key for the chat, wrapped for both people and their connected
   *  apps (ours too): post it, then encrypt uses it. */
  async newKey(conversationId: string): Promise<XChatSend> {
    await this.#addPublicKeys(this.#chat.missingPublicKeysFor("conversationKeyChange", { conversationId }));
    const p = this.#chat.prepareConversationKeyChange({ conversationId });
    return { conversationId: p.restConversationId, body: p.requestBody };
  }

  /** The keys out of memory */
  free(): void {
    this.#chat.lock();
    this.#chat.free();
  }
}
