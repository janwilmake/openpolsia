// The OpenPolsia images API: POST https://openpolsia.com/api/images/transform
// with an image as the body (or multipart, the first file) and options as
// query parameters; answers the new image. Runs on the Cloudflare Images
// binding (IMAGES), so founders don't connect anything.
//
// Who may call it: the company's apps (AppGateway in apps.ts), each
// attributed to its company. From the public internet the worker answers 401.
//
// Limits: input at most 20 MB, per company per day 20 (free) / 300 (paid)
// transforms (D1 daily_cap), each recorded as usage (metrics.ts).

import { reserveDailyLimit } from "../../platform/caps";
import { recordImageTransformUsage } from "../../platform/metrics";
import { readCapped } from "../../platform/net-guard";
import { PLATFORM_DOMAINS } from "../../platform/hosts";

export const IMAGE_TRANSFORM_PATH = "/api/images/transform";
export const MAX_IMAGE_INPUT_BYTES = 20 * 1024 * 1024;
export const IMAGE_TRANSFORM_DAILY = { free: 20, paid: 300 } as const;
const MAX_DIMENSION = 8192;

const FITS = ["scale-down", "contain", "cover", "crop", "pad"] as const;
const GRAVITIES = ["auto", "face", "left", "right", "top", "bottom", "center"] as const;
const FORMATS: Record<string, "image/png" | "image/webp" | "image/jpeg" | "image/avif"> = {
  png: "image/png",
  webp: "image/webp",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  avif: "image/avif"
};
const KNOWN = new Set(["width", "height", "fit", "gravity", "rotate", "flip", "format", "quality", "blur", "background", "trim", "segment"]);

/** Is this URL the images API (openpolsia.com, firmkit.ai or their www:
 *  the texts a Firmkit founder's agent reads name firmkit.ai, brand.ts)? */
export function isImageTransformUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    const h = u.hostname.toLowerCase();
    return u.protocol === "https:" && PLATFORM_DOMAINS.some((d) => h === d || h === "www." + d) && u.pathname === IMAGE_TRANSFORM_PATH;
  } catch {
    return false;
  }
}

export interface TransformPlan {
  transform: ImageTransform;
  format?: (typeof FORMATS)[string];
  quality?: number;
  segment: boolean;
}

const json = (status: number, error: string, extra: Record<string, unknown> = {}) =>
  Response.json({ error, ...extra }, { status, headers: { "Cache-Control": "no-store" } });

/** The query parameters as a transform, or an error message. */
export function parseTransformOptions(params: URLSearchParams): TransformPlan | { error: string } {
  for (const k of params.keys()) if (!KNOWN.has(k)) return { error: `Unknown option "${k}". Options: ${[...KNOWN].join(", ")}.` };
  const t: ImageTransform = {};
  const int = (k: string, min: number, max: number): number | undefined | { error: string } => {
    const v = params.get(k);
    if (v === null || v === "") return undefined;
    const n = Number(v);
    if (!Number.isFinite(n) || n < min || n > max) return { error: `${k} must be a number from ${min} to ${max}.` };
    return Math.round(n);
  };
  for (const [k, min, max] of [["width", 1, MAX_DIMENSION], ["height", 1, MAX_DIMENSION], ["blur", 1, 250], ["quality", 1, 100]] as const) {
    const n = int(k, min, max);
    if (n && typeof n === "object") return n;
    if (typeof n === "number" && k !== "quality") (t as any)[k] = n;
  }
  const fit = params.get("fit");
  if (fit) {
    if (!(FITS as readonly string[]).includes(fit)) return { error: `fit must be one of ${FITS.join(", ")}.` };
    t.fit = fit as ImageTransform["fit"];
  }
  const gravity = params.get("gravity");
  if (gravity) {
    if (!(GRAVITIES as readonly string[]).includes(gravity)) return { error: `gravity must be one of ${GRAVITIES.join(", ")}.` };
    t.gravity = gravity as ImageTransform["gravity"];
  }
  const rotate = params.get("rotate");
  if (rotate) {
    if (!["0", "90", "180", "270"].includes(rotate)) return { error: "rotate must be 90, 180 or 270." };
    t.rotate = Number(rotate) as 0 | 90 | 180 | 270;
  }
  const flip = params.get("flip");
  if (flip) {
    if (!["h", "v", "hv"].includes(flip)) return { error: "flip must be h, v or hv." };
    t.flip = flip as "h" | "v" | "hv";
  }
  const background = params.get("background");
  if (background) {
    if (!/^(#[0-9a-f]{3,8}|[a-z]{3,20}|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*(,\s*(0|1|0?\.\d+)\s*)?\))$/i.test(background)) {
      return { error: "background must be a CSS colour, e.g. #ffffff, white or rgba(0,0,0,0)." };
    }
    t.background = background;
  }
  const trim = params.get("trim");
  if (trim) {
    if (trim === "border") t.trim = "border";
    else {
      const parts = trim.split(";").map(Number);
      if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > MAX_DIMENSION)) {
        return { error: 'trim must be "border" or four pixel counts "top;right;bottom;left", e.g. 10;0;10;0.' };
      }
      t.trim = { top: parts[0], right: parts[1], bottom: parts[2], left: parts[3] };
    }
  }
  const segment = params.get("segment");
  if (segment && segment !== "foreground") return { error: 'segment must be "foreground" (removes the background).' };
  if (segment) t.segment = "foreground";
  const formatName = (params.get("format") || "").toLowerCase();
  if (formatName && !FORMATS[formatName]) return { error: "format must be png, webp, jpeg or avif." };
  const format = formatName ? FORMATS[formatName] : undefined;
  if (segment && format === "image/jpeg") return { error: "A removed background is transparent: use format png or webp, not jpeg." };
  const q = int("quality", 1, 100);
  return { transform: t, format, quality: typeof q === "number" ? q : undefined, segment: !!segment };
}

function sniffType(b: Uint8Array): string | null {
  if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length > 12 && String.fromCharCode(...b.subarray(0, 4)) === "RIFF" && String.fromCharCode(...b.subarray(8, 12)) === "WEBP") return "image/webp";
  if (b.length > 6 && String.fromCharCode(...b.subarray(0, 4)) === "GIF8") return "image/gif";
  if (b.length > 12 && String.fromCharCode(...b.subarray(4, 12)).startsWith("ftypavi")) return "image/avif";
  return null;
}

/** The image bytes of a request: the body, or the first file of a form. */
async function inputBytes(request: Request): Promise<Uint8Array<ArrayBuffer> | Response> {
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > MAX_IMAGE_INPUT_BYTES + 64 * 1024) return json(413, `The image is larger than ${MAX_IMAGE_INPUT_BYTES / 1024 / 1024} MB.`);
  const type = (request.headers.get("content-type") || "").toLowerCase();
  // Read as a stream with a cap (an app's body has no trusted length)
  const tooLarge = new Error("too large");
  let raw: Uint8Array<ArrayBuffer>;
  try {
    raw = await readCapped(request, MAX_IMAGE_INPUT_BYTES + 64 * 1024, () => tooLarge);
  } catch (e) {
    if (e === tooLarge) return json(413, `The image is larger than ${MAX_IMAGE_INPUT_BYTES / 1024 / 1024} MB.`);
    return json(400, "Couldn't read the request body.");
  }
  let bytes: Uint8Array<ArrayBuffer>;
  if (type.startsWith("multipart/form-data")) {
    let form: FormData;
    try {
      form = await new Response(raw, { headers: { "content-type": request.headers.get("content-type") || "" } }).formData();
    } catch {
      return json(400, "Couldn't read the form. Send the image as the body (curl -T image.png ...), or as a form file (-F file=@image.png).");
    }
    const file = [...form.values()].find((v): v is File => typeof v === "object" && v !== null && "arrayBuffer" in (v as any));
    if (!file) return json(400, "The form has no file. Use -F file=@image.png.");
    bytes = new Uint8Array(await file.arrayBuffer());
  } else {
    bytes = raw;
  }
  if (bytes.byteLength > MAX_IMAGE_INPUT_BYTES) return json(413, `The image is larger than ${MAX_IMAGE_INPUT_BYTES / 1024 / 1024} MB.`);
  if (!bytes.byteLength) return json(400, "No image in the request. Send it as the body: curl -X POST -T image.png 'https://openpolsia.com/api/images/transform?width=800'.");
  return bytes;
}

export interface TransformCaller {
  companyId: string;
  tier: "free" | "paid";
  /** Where the call came from, for usage: bash or app */
  source: "app";
}

/** Answer one images API request for a company (already authenticated). */
export async function handleImageTransform(
  env: { IMAGES?: ImagesBinding; DB: D1Database },
  caller: TransformCaller,
  request: Request
): Promise<Response> {
  if (request.method !== "POST" && request.method !== "PUT") {
    return json(405, "Use POST with the image as the body, e.g. curl -X POST -T image.png 'https://openpolsia.com/api/images/transform?width=800&format=webp' -o small.webp");
  }
  if (!env.IMAGES) return json(503, "The images API isn't available right now.");
  const plan = parseTransformOptions(new URL(request.url).searchParams);
  if ("error" in plan) return json(400, plan.error);
  const input = await inputBytes(request);
  if (input instanceof Response) return input;
  const inType = sniffType(input);
  if (!inType) return json(415, "That isn't an image this API reads (PNG, JPEG, WebP, GIF or AVIF).");
  const limit = IMAGE_TRANSFORM_DAILY[caller.tier];
  if (!(await reserveDailyLimit(env.DB, `image_transform:${caller.companyId}`, limit))) {
    return json(429, `The daily limit of ${limit} image transforms is reached. Try again tomorrow.`);
  }
  // Default output: the input's type; a removed background needs transparency
  const format = plan.format || (plan.segment ? "image/png" : inType === "image/gif" || inType === "image/avif" ? "image/png" : (inType as "image/png" | "image/jpeg" | "image/webp"));
  try {
    const stream = new Response(input).body!;
    const out = await env.IMAGES.input(stream)
      .transform(plan.transform)
      .output({ format, ...(plan.quality ? { quality: plan.quality } : {}) });
    const res = out.response();
    const bytes = new Uint8Array(await res.arrayBuffer());
    await recordImageTransformUsage(env.DB, caller.companyId, caller.source);
    return new Response(bytes, {
      headers: {
        "Content-Type": out.contentType() || format,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff"
      }
    });
  } catch (e) {
    const msg = String((e as Error)?.message || e).slice(0, 300);
    console.error(JSON.stringify({ image_transform_failed: msg.slice(0, 200), company: caller.companyId, segment: plan.segment }));
    if (plan.segment && /segment/i.test(msg)) return json(501, "Background removal (segment=foreground) isn't available right now. Other options work.");
    return json(422, `The image couldn't be transformed: ${msg}`);
  }
}

/** From the public internet: refused. */
export function publicImageTransformResponse(): Response {
  return json(401, "The OpenPolsia images API is only for the AI and for apps hosted on OpenPolsia (call it from your app's code).");
}
