// Images on X, Bluesky and LinkedIn (a profile or a company page): a post
// card's payload.media (company files or image documents, as Threads,
// Mastodon and Instagram take them) and payload.alt (alt text, in the same
// order). Each network's rules (IMAGE_RULES) are checked when the card is
// proposed (proposeCard: mail.ts) and again before anything posts
// (socialPublisher's cantPost); the bytes are read and uploaded only on the
// founder's approval (social-x.ts, social-bluesky.ts, social-linkedin.ts):
// - X: POST /2/media/upload (multipart: media, media_category), the alt text
//   with /2/media/metadata, then the post's media.media_ids. Needs the
//   media.write scope: a connection made before it was asked for says to
//   connect X again.
// - Bluesky: com.atproto.repo.uploadBlob on the account's PDS, then the
//   record's app.bsky.embed.images (alt required, may be empty).
// - LinkedIn: the Images API (images?action=initializeUpload, the bytes PUT
//   to its uploadUrl), then the post's content.media (one) or
//   content.multiImage (several), with altText.
// A video instead goes in parts (social-video.ts). Images are read whole into
// memory: they are small (X 5 MB, Bluesky 1 MB, LinkedIn our own 10 MB cap: LinkedIn states
// a pixel limit, not a byte one).
import { call, mediaOf, openMedia, readAll } from "./social-http";
import { resolveMedia, type DocLookup, type MediaItem } from "./social-meta";
import type { Env } from "../../platform/types";

const MB = 1024 * 1024;

export type ImageNetwork = "x" | "bluesky" | "linkedin" | "linkedin_page";
export const isImageNetwork = (n: string): n is ImageNetwork => n === "x" || n === "bluesky" || n === "linkedin" || n === "linkedin_page";

interface Rule {
  label: string;
  types: string[];
  typesLabel: string;
  maxBytes: number;
  /** maxBytes as people say it */
  maxLabel: string;
  maxCount: number;
}
const LINKEDIN_RULE = { types: ["image/jpeg", "image/png", "image/gif"], typesLabel: "JPEG, PNG or GIF images", maxBytes: 10 * MB, maxLabel: "10 MB", maxCount: 20 };
export const IMAGE_RULES: Record<ImageNetwork, Rule> = {
  x: { label: "X", types: ["image/jpeg", "image/png", "image/gif", "image/webp"], typesLabel: "JPEG, PNG, GIF or WebP images", maxBytes: 5 * MB, maxLabel: "5 MB", maxCount: 4 },
  // app.bsky.embed.images: up to 4, each at most 1,000,000 bytes
  bluesky: { label: "Bluesky", types: ["image/jpeg", "image/png", "image/webp"], typesLabel: "JPEG, PNG or WebP images", maxBytes: 1_000_000, maxLabel: "1 MB", maxCount: 4 },
  linkedin: { label: "LinkedIn", ...LINKEDIN_RULE },
  linkedin_page: { label: "LinkedIn Page", ...LINKEDIN_RULE }
};
/** The longest alt text kept (X takes 1,000; LinkedIn and Bluesky more) */
export const MAX_ALT = 1000;
const sizeLabel = (n: number) => (n >= MB ? `${(n / MB).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/** Why these media can't go on this network (count, types, sizes), or null. */
export function imageProblem(network: ImageNetwork, items: MediaItem[]): string | null {
  const r = IMAGE_RULES[network];
  if (items.length > r.maxCount) return `${r.label} takes at most ${r.maxCount} images in a post: propose it with fewer, or without ${network === "linkedin_page" ? "linkedin_page" : network} in channels.`;
  // A video goes by its own rules (social-video.ts planVideo), alone
  const videos = items.filter((m) => m.contentType.startsWith("video/"));
  if (videos.length && items.length === 1) return null;
  if (videos.length) return `${r.label} takes one video alone, or images only: propose it again with the video by itself.`;
  for (const m of items) {
    const name = m.path.split("/").pop();
    if (!r.types.includes(m.contentType)) {
      return `${name} (${m.contentType}): ${r.label} takes ${r.typesLabel} or a video here. Leave ${network} out of channels for it, or use an image.`;
    }
    if (m.size > r.maxBytes) return `${name} is ${sizeLabel(m.size)}: ${r.label} takes images up to ${r.maxLabel}. Use a smaller image (or leave ${network} out of channels).`;
  }
  return null;
}

/** The card's media checked for a network: looked up (image documents,
 *  files), then imageProblem. Null when fine or when there are none. */
export async function imagePostProblem(env: Env, companyId: string, network: ImageNetwork, media: string[], docs?: DocLookup): Promise<string | null> {
  if (!media.length) return null;
  const r = IMAGE_RULES[network];
  if (media.length > r.maxCount) return imageProblem(network, media.map((path) => ({ path, kind: "file", contentType: "image/jpeg", size: 0 })));
  const items = await resolveMedia(env, companyId, media, docs);
  if ("error" in items) return items.error;
  return imageProblem(network, items);
}

/** A post card's images for X, Bluesky or LinkedIn: its media and their alt texts */
export interface PostImages {
  paths: string[];
  alt: string[];
  docs?: DocLookup;
}
export function postImagesOf(payload: Record<string, unknown>, docs?: DocLookup): PostImages {
  const paths = mediaOf(payload);
  return { paths, alt: altOf(payload, paths.length), docs };
}

/** A post card's alt texts (payload.alt), one per medium ("" where none) */
export function altOf(payload: Record<string, unknown>, count: number): string[] {
  const raw = Array.isArray(payload.alt) ? payload.alt : [];
  return Array.from({ length: count }, (_, i) => (typeof raw[i] === "string" ? String(raw[i]).trim().slice(0, MAX_ALT) : ""));
}

export interface Image {
  name: string;
  type: string;
  bytes: Uint8Array<ArrayBuffer>;
  alt: string;
}

/** The images' bytes, checked against the network's rules again now (a
 *  file may have changed since the card was proposed). */
export async function readImages(env: Env, companyId: string, network: ImageNetwork, media: string[], alt: string[], docs?: DocLookup): Promise<Image[] | { error: string }> {
  const r = IMAGE_RULES[network];
  if (media.length > r.maxCount) return { error: imageProblem(network, media.map((path) => ({ path, kind: "file", contentType: "image/jpeg", size: 0 })))! };
  const out: Image[] = [];
  for (const [i, path] of media.entries()) {
    const f = await openMedia(env, companyId, path, docs);
    if ("error" in f) return { error: `payload.media: ${f.error}` };
    const bad = imageProblem(network, [{ path: f.path, kind: "file", contentType: f.type, size: f.size }]);
    if (bad) return { error: bad };
    const bytes = await readAll(f, r.maxBytes, r.label);
    if ("error" in bytes) return bytes;
    out.push({ name: f.name, type: f.type, bytes, alt: alt[i] || "" });
  }
  return out;
}

// ---------- X ----------

export const X_MEDIA = {
  upload: "https://api.x.com/2/media/upload",
  metadata: "https://api.x.com/2/media/metadata"
};
/** An X connection made before images (no media.write): what to do */
export const X_MEDIA_RECONNECT =
  "Images and videos on X need X's media permission, which this X connection was made without: the founder connects X again (connectSocial x), then approves again. Or leave x out of the card's channels, or post it without them.";

/** Upload one image to X: its media id, or the status of the refusal. */
export async function uploadXImage(token: string, img: Image): Promise<{ id: string } | { status: number; what: string }> {
  const body = new FormData();
  body.append("media", new Blob([img.bytes], { type: img.type }), img.name.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 100) || "image");
  body.append("media_category", img.type === "image/gif" ? "tweet_gif" : "tweet_image");
  const r = await call(X_MEDIA.upload, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body });
  const id = r.json?.data?.id;
  if ((r.status !== 200 && r.status !== 201) || typeof id !== "string" || !/^\d{1,25}$/.test(id)) return { status: r.status === 200 || r.status === 201 ? 0 : r.status, what: "upload" };
  const state = r.json?.data?.processing_info?.state;
  if (state === "failed") return { status: 400, what: "processing" };
  if (img.alt) {
    const m = await call(X_MEDIA.metadata, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ id, metadata: { alt_text: { text: img.alt } } })
    });
    // The image posts without its alt text rather than not at all
    if (m.status < 200 || m.status > 299) console.log("x alt text failed", m.status);
  }
  return { id };
}

// ---------- Bluesky ----------

/** Upload one image as a blob to the account's PDS: the blob to embed. */
export async function uploadBlueskyImage(pds: string, accessJwt: string, img: Image): Promise<{ blob: Record<string, unknown> } | { status: number }> {
  const r = await call(`${pds}/xrpc/com.atproto.repo.uploadBlob`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessJwt}`, "Content-Type": img.type, Accept: "application/json" },
    body: img.bytes
  });
  const blob = r.json?.blob;
  const link = blob?.ref?.$link;
  if (r.status !== 200 || !blob || blob.$type !== "blob" || typeof link !== "string" || !/^[a-z0-9]{8,200}$/.test(link)) return { status: r.status === 200 ? 0 : r.status };
  return { blob: { $type: "blob", ref: { $link: link }, mimeType: String(blob.mimeType || img.type), size: Number(blob.size) || img.bytes.byteLength } };
}

/** The record's embed for the uploaded images */
export const blueskyEmbed = (images: { blob: Record<string, unknown>; alt: string }[]) => ({
  $type: "app.bsky.embed.images",
  images: images.map((i) => ({ alt: i.alt, image: i.blob }))
});

// ---------- LinkedIn ----------

export const LINKEDIN_IMAGES = "https://api.linkedin.com/rest/images?action=initializeUpload";

/** Only LinkedIn's own upload hosts get the token */
export function linkedInUploadUrl(raw: unknown): string | null {
  try {
    const u = new URL(String(raw));
    return u.protocol === "https:" && (u.hostname === "linkedin.com" || u.hostname.endsWith(".linkedin.com")) ? u.toString() : null;
  } catch {
    return null;
  }
}

/** Upload one image with LinkedIn's Images API (owner: the post's author):
 *  its urn:li:image, or the status of the refusal. */
export async function uploadLinkedInImage(headers: Record<string, string>, owner: string, img: Image): Promise<{ urn: string } | { status: number }> {
  const init = await call(LINKEDIN_IMAGES, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ initializeUploadRequest: { owner } })
  });
  const urn = String(init.json?.value?.image || "");
  const url = linkedInUploadUrl(init.json?.value?.uploadUrl);
  if (init.status !== 200 || !/^urn:li:image:[A-Za-z0-9_-]{1,200}$/.test(urn) || !url) return { status: init.status === 200 ? 0 : init.status };
  const put = await call(url, { method: "PUT", headers: { Authorization: headers.Authorization, "Content-Type": "application/octet-stream" }, body: img.bytes });
  if (put.status !== 200 && put.status !== 201) return { status: put.status };
  return { urn };
}

/** The post's content for the uploaded images: one media, or a multiImage */
export const linkedInContent = (images: { urn: string; alt: string }[]) =>
  images.length === 1
    ? { media: { id: images[0].urn, ...(images[0].alt ? { altText: images[0].alt } : {}) } }
    : { multiImage: { images: images.map((i) => ({ id: i.urn, ...(i.alt ? { altText: i.alt } : {}) })) } };
