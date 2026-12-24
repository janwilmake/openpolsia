// Bluesky posting (social.ts has its sign-in: an app password): a post
// with clickable links and images (social-images.ts), a card's thread as
// replies, and the inbox's answers (inbox-bluesky.ts). Its adapter:
// post-adapters.ts.
import { open } from "../../platform/secrets";
import type { Env } from "../../platform/types";
import { usedIn } from "./personal";
import { blueskyEmbed, postImagesOf, readImages, uploadBlueskyImage, type PostImages } from "./social-images";
import { NETWORK_LABEL, blueskyHandle, blueskySession, call, markReconnect, publicHttpsOrigin, reconnectLine, refused, tokenName, type AccountRow, type Posted } from "./social";
import { replyRef, textAndImages, tooLongLine, type PostAdapter } from "./post-adapters";

function graphemes(text: string): number {
  try {
    return [...new Intl.Segmenter().segment(text)].length;
  } catch {
    return [...text].length;
  }
}

/** Bluesky's link facets (byte offsets in UTF-8), so links are clickable. */
export function blueskyFacets(text: string): unknown[] {
  const enc = new TextEncoder();
  const out: unknown[] = [];
  for (const m of text.matchAll(/https?:\/\/[^\s<>"')\]]+/gi)) {
    const uri = m[0].replace(/[.,!?;:]+$/, "");
    const start = enc.encode(text.slice(0, m.index)).byteLength;
    out.push({ index: { byteStart: start, byteEnd: start + enc.encode(uri).byteLength }, features: [{ $type: "app.bsky.richtext.facet#link", uri }] });
  }
  return out;
}

/** A Bluesky post's ref: its at-uri and cid (a reply names both, of its root and of its parent) */
export const blueskyRef = (uri: string, cid: string) => `${uri} ${cid}`;
export function blueskyRefOf(ref: string): { uri: string; cid: string } | null {
  const [uri, cid] = ref.split(" ");
  return /^at:\/\/did:[a-z0-9:._-]{1,200}\/app\.bsky\.feed\.post\/[A-Za-z0-9._~:-]{1,512}$/.test(uri || "") && /^[a-z0-9]{8,200}$/.test(cid || "") ? { uri, cid } : null;
}

/** A reply on Bluesky from the account (the social inbox: inbox-bluesky.ts):
 *  chain is [the thread's root ref, the parent's ref] (blueskyRef). */
export const blueskyReplyPost = (env: Env, row: AccountRow, text: string, chain: string[]) => postBluesky(env, row, text, chain);

async function postBluesky(env: Env, row: AccountRow, text: string, chain?: string[], media?: PostImages): Promise<Posted> {
  const imgs = media?.paths.length ? await readImages(env, usedIn(row), "bluesky", media.paths, media.alt, media.docs) : [];
  if ("error" in imgs) return imgs;
  const password = await open(env.BETTER_AUTH_SECRET, row.company_id, tokenName("bluesky", "token"), row.token_enc);
  const pds = publicHttpsOrigin(row.pds);
  if (!password || !pds) return { error: reconnectLine("bluesky") };
  const s = await blueskySession(pds, row.account_id, password);
  if ("error" in s) {
    if (s.status === 401) {
      await markReconnect(env.DB, row);
      return { error: `Bluesky refused the app password (revoked?): the founder connects it again (connectSocial), then approves again.` };
    }
    return { error: refused("bluesky", s.status) };
  }
  const facets = blueskyFacets(text);
  // A reply: the thread's root and the post before it
  const root = chain?.length ? blueskyRefOf(chain[0]) : null;
  const parent = chain?.length ? blueskyRefOf(chain[chain.length - 1]) : null;
  if (chain?.length && (!root || !parent)) return { error: "Bluesky: the post this replies to isn't known." };
  const reply = root && parent ? { root, parent } : null;
  const blobs: { blob: Record<string, unknown>; alt: string }[] = [];
  for (const img of imgs) {
    const b = await uploadBlueskyImage(pds, s.accessJwt, img);
    if ("status" in b) {
      console.log("bluesky image upload failed", b.status);
      return { error: b.status === 413 ? `Bluesky refused ${img.name} as too large (413): use an image under 1 MB.` : `Bluesky didn't take the image ${img.name} (${b.status || "no answer"}): nothing was posted there. Approve again to retry.` };
    }
    blobs.push({ blob: b.blob, alt: img.alt });
  }
  const r = await call(`${pds}/xrpc/com.atproto.repo.createRecord`, {
    method: "POST",
    headers: { Authorization: `Bearer ${s.accessJwt}`, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      repo: row.account_id,
      collection: "app.bsky.feed.post",
      record: {
        $type: "app.bsky.feed.post",
        text,
        createdAt: new Date().toISOString(),
        ...(facets.length ? { facets } : {}),
        ...(reply ? { reply } : {}),
        ...(blobs.length ? { embed: blueskyEmbed(blobs) } : {})
      }
    })
  });
  const uri = String(r.json?.uri || "");
  const rkey = uri.startsWith(`at://${row.account_id}/app.bsky.feed.post/`) ? uri.split("/").pop() || "" : "";
  if (r.status !== 200 || !/^[A-Za-z0-9._~:-]{1,512}$/.test(rkey)) {
    console.log("bluesky post failed", r.status);
    return { error: refused("bluesky", r.status === 200 ? 0 : r.status) };
  }
  const who = s.handle || (row.handle && blueskyHandle(row.handle)) || row.account_id;
  const cid = typeof r.json?.cid === "string" && /^[a-z0-9]{8,200}$/.test(r.json.cid) ? r.json.cid : "";
  return { url: `https://bsky.app/profile/${who}/post/${rkey}`, ...(cid ? { ref: blueskyRef(uri, cid) } : {}) };
}

const blueskyTooLong = (text: string) => tooLongLine(NETWORK_LABEL.bluesky, graphemes(text), 300, "characters");

export const blueskyPost: PostAdapter = {
  network: "bluesky",
  problem: async (c) => textAndImages({ ...c, network: "bluesky" }, blueskyTooLong(c.text)),
  publish: (env, row, text, payload, docs) => postBluesky(env, row, text, undefined, postImagesOf(payload, docs)),
  tooLong: blueskyTooLong,
  replyMode: () => "chain",
  reply: async (env, row, chain, text) => replyRef(NETWORK_LABEL.bluesky, await postBluesky(env, row, text, chain))
};
