// LinkedIn posting (social.ts has its sign-in, tokens and company pages): a
// post on the member's profile (linkedin) or as the organization
// (linkedin_page), with images (social-images.ts), and a card's first
// comment on it. Its adapter: post-adapters.ts.
import type { Env } from "../../platform/types";
import { usedIn } from "./personal";
import { linkedInContent, postImagesOf, readImages, uploadLinkedInImage, type PostImages } from "./social-images";
import { LINKEDIN, NETWORK_LABEL, accessToken, call, liHeaders, markReconnect, postTooLong, reconnectLine, refused, type AccountRow, type LinkedInNetwork, type Posted } from "./social";
import { textAndImages, type PostAdapter } from "./post-adapters";

/** LinkedIn's "little text": its reserved characters escaped, or the post is cut. */
export function linkedInText(text: string): string {
  return text.replace(/[\\|{}@\[\]()<>#*_~]/g, (c) => "\\" + c);
}

/** A post on the member's profile (linkedin) or as the organization
 *  (linkedin_page); images through LinkedIn's Images API first. */
async function postLinkedIn(env: Env, row: AccountRow, text: string, retried = false, media?: PostImages): Promise<Posted> {
  const network = row.network as LinkedInNetwork;
  const author = network === "linkedin_page" ? (/^\d{1,30}$/.test(row.account_id) ? `urn:li:organization:${row.account_id}` : "") : `urn:li:person:${row.account_id}`;
  if (!author) return { error: reconnectLine(network) };
  const imgs = media?.paths.length ? await readImages(env, usedIn(row), network, media.paths, media.alt, media.docs) : [];
  if ("error" in imgs) return imgs;
  const token = await accessToken(env, row, retried);
  if (typeof token !== "string") return token;
  const uploaded: { urn: string; alt: string }[] = [];
  for (const img of imgs) {
    const u = await uploadLinkedInImage(liHeaders(env, token), author, img);
    if ("status" in u) {
      if (u.status === 401 && !retried && row.refresh_enc) return postLinkedIn(env, row, text, true, media);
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
  if (r.status === 401 && !retried && row.refresh_enc) return postLinkedIn(env, row, text, true, media);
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
  publish: (env, row, text, payload, docs) => postLinkedIn(env, row, text, false, postImagesOf(payload, docs)),
  replyMode: () => "comment",
  reply: (env, row, chain, text) => commentLinkedIn(env, row, chain[0], text),
  // A LinkedIn comment: 1,250 characters (its Comments API)
  replyProblem: async (c) =>
    c.text.length > LINKEDIN_COMMENT_MAX ? `Too long for a LinkedIn comment: ${c.text.length} of ${LINKEDIN_COMMENT_MAX} characters. Shorten the first comment and approve again.` : null
});
export const linkedInPost = linkedInAdapter("linkedin");
export const linkedInPagePost = linkedInAdapter("linkedin_page");
