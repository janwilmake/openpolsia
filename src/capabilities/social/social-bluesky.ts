// Bluesky posting (social.ts has its sign-in: an app password): a post
// with clickable links and images (social-images.ts) or a video (Bluesky's
// video service, before the post: sendBlueskyVideo), a card's thread as
// replies, and the inbox's answers (inbox-bluesky.ts). Its adapter:
// post-adapters.ts.
import { open } from "../../platform/secrets";
import type { Env } from "../../platform/types";
import { usedIn } from "./personal";
import { MP4, ONE_REQUEST_BYTES, passing, sentVideo, videoState, type SendContext, type SendStep } from "./video-types";
import { blueskyEmbed, postImagesOf, readImages, uploadBlueskyImage, type PostImages } from "./social-images";
import { NETWORK_LABEL, blueskyHandle, blueskySession, call, markReconnect, publicHttpsOrigin, reconnectLine, refused, tokenName, type AccountRow, type Posted } from "./social";
import { fileStream } from "./social-http";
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

const VIDEO_SERVICE = "https://video.bsky.app/xrpc/app.bsky.video";
/** The blob Bluesky's video service made on the account's server, or null */
function videoBlob(v: any): Record<string, unknown> | null {
  const link = v?.ref?.$link;
  return v?.$type === "blob" && typeof link === "string" && /^[a-z0-9]{8,200}$/.test(link) && Number(v.size) > 0 ? { $type: "blob", ref: { $link: link }, mimeType: String(v.mimeType || MP4).slice(0, 60), size: Number(v.size) } : null;
}
/** The account's session, or why not (its app password revoked: connect again) */
async function sessionOf(env: Env, row: AccountRow): Promise<{ pds: string; accessJwt: string; handle?: string } | { error: string; status?: number }> {
  const password = await open(env.BETTER_AUTH_SECRET, row.company_id, tokenName("bluesky", "token"), row.token_enc);
  const pds = publicHttpsOrigin(row.pds);
  if (!password || !pds) return { error: reconnectLine("bluesky"), status: 401 };
  const s = await blueskySession(pds, row.account_id, password);
  if (!("error" in s)) return { ...s, pds };
  if (s.status === 401) {
    await markReconnect(env.DB, row);
    return { error: `Bluesky refused the app password (revoked?): the founder connects it again (connectSocial), then approves again.`, status: 401 };
  }
  return { error: refused("bluesky", s.status), status: s.status };
}

/** One step of a video's way to Bluesky: the whole file to its video
 *  service (one request, streamed), then the job until its blob is there.
 *  data: job, blob. */
async function sendBlueskyVideo(c: SendContext): Promise<SendStep> {
  const { row, file } = c;
  const d = c.data as { job?: string };
  const answer = (status: number, json: any): SendStep => {
    const j = json?.jobStatus ?? json;
    // Also with an error: a video it knows already (already_exists) has its blob
    const blob = videoBlob(j?.blob);
    if (blob) return { data: { blob }, done: true };
    const why = `${j?.error || ""} ${j?.message || ""}`;
    if (/unconfirmed|verif.*email|email.*verif/i.test(why)) return { error: "Bluesky takes videos only from accounts with a verified email address: verify it in Bluesky (Settings, Account), then approve again." };
    if (status !== 429 && /limit|quota/i.test(why)) return { error: "This Bluesky account reached its limit of videos for today. Approve again tomorrow." };
    if (j?.state === "JOB_STATE_FAILED") return { error: `Bluesky couldn't process the video ${file.name}: use an MP4 with H.264, then approve again.`, press: true };
    const job = typeof j?.jobId === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(j.jobId) ? j.jobId : d.job;
    if (job && (status < 300 || status === 409)) return { data: { job }, part: 0.9 + 0.09 * (Math.min(100, Number(j?.progress) || 0) / 100), wait: 4_000 };
    console.log("bluesky video failed", status);
    return { error: status === 413 ? `Bluesky refused ${file.name} as too large (413).` : `Bluesky didn't take the video ${file.name} (${status || "no answer"}): nothing was posted there. Approve again to retry.`, retry: passing(status) };
  };
  if (d.job) {
    const r = await call(`${VIDEO_SERVICE}.getJobStatus?jobId=${encodeURIComponent(d.job)}`, { headers: { Accept: "application/json" } });
    return answer(r.status, r.json);
  }
  const s = await sessionOf(c.env, row);
  if ("error" in s) return { error: s.error, retry: passing(s.status ?? 0) };
  // A token for this one upload: the video service saves the result on the account's server
  const auth = await call(
    `${s.pds}/xrpc/com.atproto.server.getServiceAuth?${new URLSearchParams({ aud: `did:web:${new URL(s.pds).host}`, lxm: "com.atproto.repo.uploadBlob", exp: String(Math.floor(Date.now() / 1000) + 1800) })}`,
    { headers: { Authorization: `Bearer ${s.accessJwt}`, Accept: "application/json" } }
  );
  if (auth.status !== 200 || typeof auth.json?.token !== "string") return answer(auth.status === 200 ? 0 : auth.status, auth.json);
  const name = `${crypto.randomUUID()}.mp4`;
  const r = await call(
    `${VIDEO_SERVICE}.uploadVideo?${new URLSearchParams({ did: row.account_id, name })}`,
    { method: "POST", headers: { Authorization: `Bearer ${auth.json.token}`, "Content-Type": MP4, Accept: "application/json" }, body: fileStream(file), duplex: "half" } as RequestInit,
    300_000
  );
  return answer(r.status, r.json);
}

/** The post's embed for the video the steps before sent */
function videoEmbed(payload: Record<string, unknown>): Record<string, unknown> | null {
  const video = videoBlob(sentVideo(payload)?.blob);
  const { width, height } = videoState(payload) ?? {};
  const alt = Array.isArray(payload.alt) && typeof payload.alt[0] === "string" ? payload.alt[0].slice(0, 1000) : "";
  return video && { $type: "app.bsky.embed.video", video, ...(alt ? { alt } : {}), ...(width && height ? { aspectRatio: { width, height } } : {}) };
}

async function postBluesky(env: Env, row: AccountRow, text: string, chain?: string[], media?: PostImages, video?: Record<string, unknown> | null): Promise<Posted> {
  const imgs = media?.paths.length && !video ? await readImages(env, usedIn(row), "bluesky", media.paths, media.alt, media.docs) : [];
  if ("error" in imgs) return imgs;
  const s = await sessionOf(env, row);
  if ("error" in s) return { error: s.error };
  const { pds } = s;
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
        ...(video ? { embed: video } : blobs.length ? { embed: blueskyEmbed(blobs) } : {})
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
  publish: (env, row, text, payload, docs) => postBluesky(env, row, text, undefined, postImagesOf(payload, docs), videoEmbed(payload)),
  // app.bsky.embed.video: MP4 up to 300 MB and 10 minutes (since August 2026), in one request
  video: { limits: () => ({ types: [MP4], maxBytes: ONE_REQUEST_BYTES, maxSeconds: 10 * 60 }), send: sendBlueskyVideo },
  tooLong: blueskyTooLong,
  replyMode: () => "chain",
  reply: async (env, row, chain, text) => replyRef(NETWORK_LABEL.bluesky, await postBluesky(env, row, text, chain))
};
