// R2's S3 API for a copy in parts (r2-presign.ts r2CopyUpload), as its docs
// have it: UploadPartCopy knows no conditions, complete knows If-None-Match,
// the copy's etag is one of its parts, its metadata what the upload was
// made with. For a fake bucket with objects of a size and no bytes.
import assert from "node:assert/strict";

export interface S3Store {
  get(key: string): { size: number; etag: string } | undefined;
  /** A finished copy */
  set(key: string, o: { size: number; etag: string; contentType: string; customMetadata: Record<string, string>; from: string }): void;
}
const uploads = new Map<string, { to: string; contentType: string; meta: Record<string, string>; from: string; parts: Map<number, { size: number; etag: string }> }>();
let ids = 0;
export const s3Error = (status: number, code: string) => new Response(`<Error><Code>${code}</Code></Error>`, { status });
/** Uploads begun and neither finished nor aborted */
export const openUploads = () => uploads.size;

/** Null: not a request of a copy in parts */
export function s3Parts(store: S3Store, to: string, method: string, url: URL, h: Headers, body?: string): Response | null {
  if (method === "POST" && url.searchParams.has("uploads")) {
    const id = `up"${++ids}/+=`;
    uploads.set(id, { to, contentType: h.get("content-type") || "", meta: Object.fromEntries([...h].filter(([k]) => k.startsWith("x-amz-meta-")).map(([k, v]) => [k.slice(11), v])), from: "", parts: new Map() });
    return new Response(`<InitiateMultipartUploadResult><UploadId>${id.replace(/"/g, "&quot;")}</UploadId></InitiateMultipartUploadResult>`);
  }
  const id = url.searchParams.get("uploadId");
  if (!id) return null;
  const up = uploads.get(id);
  if (!up) return s3Error(404, "NoSuchUpload");
  assert.equal(up.to, to);
  if (method === "DELETE") return uploads.delete(id), new Response(null, { status: 204 });
  if (method === "PUT") {
    for (const n of ["x-amz-copy-source", "x-amz-copy-source-range"]) assert.ok(url.searchParams.get("X-Amz-SignedHeaders")!.split(";").includes(n), n + " is signed");
    up.from = decodeURIComponent(h.get("x-amz-copy-source")!).split("/").slice(2).join("/");
    const o = store.get(up.from);
    if (!o) return s3Error(404, "NoSuchKey");
    const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(h.get("x-amz-copy-source-range")!)!.map(Number);
    if (b >= o.size) return s3Error(416, "InvalidRange");
    const etag = `p${url.searchParams.get("partNumber")}-${o.etag}`;
    up.parts.set(Number(url.searchParams.get("partNumber")), { size: b - a + 1, etag });
    return new Response(`<CopyPartResult><ETag>&quot;${etag}&quot;</ETag></CopyPartResult>`);
  }
  if (method !== "POST") return null;
  if (h.get("if-none-match") === "*" && store.get(to)) return s3Error(412, "PreconditionFailed");
  const parts = [...body!.matchAll(/<PartNumber>(\d+)<\/PartNumber><ETag>"([^"]+)"<\/ETag>/g)].map((m) => ({ n: Number(m[1]), etag: m[2] }));
  const got = parts.map((p, i) => (assert.equal(p.n, i + 1, "in order"), assert.equal(up.parts.get(p.n)?.etag, p.etag), up.parts.get(p.n)!.size));
  assert.ok(got.slice(0, -1).every((s) => s === got[0] && s >= 5 * 1024 * 1024) && got.at(-1)! <= got[0], "parts of the same size, 5 MB or more");
  uploads.delete(id);
  store.set(to, { size: got.reduce((x, y) => x + y, 0), etag: `multi${++ids}-${got.length}`, contentType: up.contentType, customMetadata: up.meta, from: up.from });
  return new Response("<CompleteMultipartUploadResult></CompleteMultipartUploadResult>");
}
