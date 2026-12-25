// LinkedIn posting (social.ts has its sign-in, tokens and company pages): a
// post on the member's profile (linkedin) or as the organization
// (linkedin_page), with images (social-images.ts) or a video (LinkedIn's
// Videos API, in parts before the post: sendLinkedInVideo), and a card's
// first comment on it. Its adapter: post-adapters.ts.
import type { Env } from "../../platform/types";
import { usedIn } from "./personal";
import { MP4, part, passing, sentVideo, withToken, type SendContext, type SendStep } from "./video-types";
import { linkedInContent, linkedInUploadUrl, postImagesOf, readImages, uploadLinkedInImage, type PostImages } from "./social-images";
import { LINKEDIN, NETWORK_LABEL, accessToken, call, liHeaders, markReconnect, postTooLong, reconnectLine, refused, type AccountRow, type LinkedInNetwork, type Posted } from "./social";
import { textAndImages, type PostAdapter } from "./post-adapters";

/** LinkedIn's "little text": its reserved characters escaped, or the post is cut. */
export function linkedInText(text: string): string {
  return text.replace(/[\\|{}@\[\]()<>#*_~]/g, (c) => "\\" + c);
}

const authorOf = (row: AccountRow) => (row.network === "linkedin_page" ? (/^\d{1,30}$/.test(row.account_id) ? `urn:li:organization:${row.account_id}` : "") : `urn:li:person:${row.account_id}`);

const LINKEDIN_VIDEOS = "https://api.linkedin.com/rest/videos";
const PARTS_AT_ONCE = 3;
/** Not allowed to ask how far it is: LinkedIn gets this long to process it */
const LINKEDIN_BLIND_MS = 60_000;

/** One step of a video's way to LinkedIn: the parts and addresses it asks
 *  for, each part's ETag kept, then its processing. data: urn, token, parts
 *  ([address, first byte, last byte]), tags, fin (when it was finished). */
async function sendLinkedInVideo(c: SendContext): Promise<SendStep> {
  const { env, row, file } = c;
  const label = NETWORK_LABEL[row.network];
  const d = c.data as { urn?: string; token?: string; parts?: [string, number, number][]; tags?: string[]; fin?: number };
  const no = async (status: number, what: string): Promise<SendStep> => {
    console.log("linkedin video failed", row.network, what, status);
    if (status === 401) {
      await markReconnect(env.DB, row);
      return { error: reconnectLine(row.network) };
    }
    return { error: `${label} didn't take the video ${file.name} (${status || "no answer"}): nothing was posted there. Approve again to retry.`, retry: passing(status) };
  };
  const api = (url: string, body?: unknown) =>
    withToken(c, (t) => call(url, { method: body ? "POST" : "GET", headers: { ...liHeaders(env, t), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }));
  if (!d.urn) {
    const owner = authorOf(row);
    if (!owner) return { error: reconnectLine(row.network) };
    const r = await api(`${LINKEDIN_VIDEOS}?action=initializeUpload`, { initializeUploadRequest: { owner, fileSizeBytes: file.size, uploadCaptions: false, uploadThumbnail: false } });
    if ("error" in r) return r;
    const v = r.json?.value;
    const parts = (Array.isArray(v?.uploadInstructions) ? v.uploadInstructions : []).map((p: any) => [linkedInUploadUrl(p?.uploadUrl), Number(p?.firstByte), Number(p?.lastByte)]);
    // Every byte once, in order, to LinkedIn's own addresses
    let next = 0;
    const whole = parts.every(([u, a, b]: [string | null, number, number]) => !!u && a === next && b >= a && (next = b + 1) > 0) && next === file.size;
    if (r.status !== 200 || !/^urn:li:video:[A-Za-z0-9_-]{1,200}$/.test(String(v?.video || "")) || !whole) return no(r.status === 200 ? 0 : r.status, "initialize");
    return { data: { urn: v.video, token: String(v.uploadToken || ""), parts, tags: [] } };
  }
  const parts = d.parts || [];
  const tags = d.tags || [];
  if (tags.length < parts.length) {
    const sent = await Promise.all(
      parts.slice(tags.length, tags.length + PARTS_AT_ONCE).map(async ([url, a, b]) => {
        const bytes = await part(file, a, b + 1);
        return withToken(c, (t) => call(url, { method: "PUT", headers: { Authorization: `Bearer ${t}`, "Content-Type": "application/octet-stream" }, body: bytes }, 120_000));
      })
    );
    const more: string[] = [];
    for (const r of sent) {
      if ("error" in r) return r;
      const tag = (r.headers?.get("etag") || "").replace(/^W\//, "").replace(/^"|"$/g, "");
      if ((r.status !== 200 && r.status !== 201) || !tag) {
        if (!more.length) return no(r.status < 300 ? 0 : r.status, "part");
        break;
      }
      more.push(tag);
    }
    const have = [...tags, ...more];
    return { data: { ...d, tags: have }, part: (0.98 * have.length) / parts.length };
  }
  if (!d.fin) {
    const r = await api(`${LINKEDIN_VIDEOS}?action=finalizeUpload`, { finalizeUploadRequest: { video: d.urn, uploadToken: d.token || "", uploadedPartIds: tags } });
    if ("error" in r) return r;
    return r.status === 200 ? { data: { urn: d.urn, fin: Date.now() }, part: 0.99, wait: 5_000 } : no(r.status, "finalize");
  }
  const r = await api(`${LINKEDIN_VIDEOS}/${encodeURIComponent(d.urn)}`);
  if ("error" in r) return r;
  const status = String(r.json?.status || "");
  if (status === "AVAILABLE") return { data: d, done: true };
  if (status === "PROCESSING_FAILED") return { error: `${label} couldn't process the video ${file.name}: use an MP4 with H.264, then approve again.`, press: true };
  if (r.status === 403) return Date.now() - d.fin > LINKEDIN_BLIND_MS ? { data: d, done: true } : { data: d, wait: 20_000 };
  return r.status === 200 ? { data: d, part: 0.99, wait: 10_000 } : no(r.status, "status");
}

/** A post on the member's profile (linkedin) or as the organization
 *  (linkedin_page); images through LinkedIn's Images API first. */
async function postLinkedIn(env: Env, row: AccountRow, text: string, retried = false, media?: PostImages, video?: string): Promise<Posted> {
  const network = row.network as LinkedInNetwork;
  const author = authorOf(row);
  if (!author) return { error: reconnectLine(network) };
  const imgs = media?.paths.length && !video ? await readImages(env, usedIn(row), network, media.paths, media.alt, media.docs) : [];
  if ("error" in imgs) return imgs;
  const token = await accessToken(env, row, retried);
  if (typeof token !== "string") return token;
  const uploaded: { urn: string; alt: string }[] = video ? [{ urn: video, alt: "" }] : [];
  for (const img of imgs) {
    const u = await uploadLinkedInImage(liHeaders(env, token), author, img);
    if ("status" in u) {
      if (u.status === 401 && !retried && row.refresh_enc) return postLinkedIn(env, row, text, true, media, video);
      if (u.status === 401) {
        await markReconnect(env.DB, row);
        return { error: reconnectLine(network) };
      }
      console.log("linkedin image upload failed", network, u.status);
      return { error: `${NETWORK_LABEL[network]} didn't take the image ${img.name} (${u.status || "no answer"}): nothing was posted there. Approve again to retry.` };
    }
    uploaded.push({ urn: u.urn, alt: img.alt });
  }
  const r = await call(LINKEDIN.posts, {
    method: "POST",
    headers: { ...liHeaders(env, token), "Content-Type": "application/json" },
    body: JSON.stringify({
      author,
      commentary: linkedInText(text),
      visibility: "PUBLIC",
      distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
      ...(uploaded.length ? { content: linkedInContent(uploaded) } : {}),
      lifecycleState: "PUBLISHED",
      isReshareDisabledByAuthor: false
    })
  });
  if (r.status === 401 && !retried && row.refresh_enc) return postLinkedIn(env, row, text, true, media, video);
  if (r.status === 401) {
    await markReconnect(env.DB, row);
    return { error: reconnectLine(network) };
  }
  const urn = r.headers?.get("x-restli-id") || "";
  if (r.status !== 201 || !/^urn:li:(share|ugcPost):\d{1,30}$/.test(urn)) {
    console.log("linkedin post failed", network, r.status);
    return { error: refused(network, r.status === 201 ? 0 : r.status) };
  }
  return { url: `https://www.linkedin.com/feed/update/${urn}/`, ref: urn };
}

/** A LinkedIn comment's longest text */
export const LINKEDIN_COMMENT_MAX = 1250;

/** LinkedIn: a comment on the post, as the member (w_member_social) or as
 *  the organization (a company page: w_organization_social). */
async function commentLinkedIn(env: Env, row: AccountRow, postUrn: string, text: string, retried = false): Promise<{ ref: string } | { error: string }> {
  if (!/^urn:li:(share|ugcPost):\d{1,30}$/.test(postUrn)) return { error: "LinkedIn: the post to comment on isn't known." };
  const token = await accessToken(env, row, retried);
  if (typeof token !== "string") return token;
  const r = await call(`${LINKEDIN.socialActions}/${encodeURIComponent(postUrn)}/comments`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "LinkedIn-Version": env.LINKEDIN_API_VERSION || LINKEDIN.version, "X-Restli-Protocol-Version": "2.0.0" },
    body: JSON.stringify({ actor: row.network === "linkedin_page" ? `urn:li:organization:${row.account_id}` : `urn:li:person:${row.account_id}`, object: postUrn, message: { text } })
  });
  if (r.status === 401 && !retried && row.refresh_enc) return commentLinkedIn(env, row, postUrn, text, true);
  const id = String(r.json?.id || r.headers?.get("x-restli-id")?.match(/(\d{1,30})\)?$/)?.[1] || "");
  if (r.status !== 201 || !/^\d{1,30}$/.test(id)) {
    console.log("linkedin comment failed", row.network, r.status);
    return { error: refused(row.network, r.status === 201 ? 0 : r.status) };
  }
  return { ref: `comment:${id}` };
}

const linkedInAdapter = (network: LinkedInNetwork): PostAdapter => ({
  network,
  problem: (c) => textAndImages({ ...c, network }, postTooLong(network, c.text)),
  // LinkedIn's Videos API: MP4, 75 KB to 500 MB, 3 seconds to 30 minutes
  video: { limits: () => ({ types: [MP4], maxBytes: 500_000_000, minSeconds: 3, maxSeconds: 30 * 60 }), send: sendLinkedInVideo },
  publish: (env, row, text, payload, docs) => postLinkedIn(env, row, text, false, postImagesOf(payload, docs), sentVideo(payload)?.urn),
  replyMode: () => "comment",
  reply: (env, row, chain, text) => commentLinkedIn(env, row, chain[0], text),
  // A LinkedIn comment: 1,250 characters (its Comments API)
  replyProblem: async (c) =>
    c.text.length > LINKEDIN_COMMENT_MAX ? `Too long for a LinkedIn comment: ${c.text.length} of ${LINKEDIN_COMMENT_MAX} characters. Shorten the first comment and approve again.` : null
});
export const linkedInPost = linkedInAdapter("linkedin");
export const linkedInPagePost = linkedInAdapter("linkedin_page");
