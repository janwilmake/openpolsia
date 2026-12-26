// The large tools of a cloud computer (tools/install.txt) from a cache of
// ours: http://tools.internal/<sha256>, which only a computer's way out
// answers (wayOut). Only files of tools/files.txt, each with its checksum:
// what a computer or a site sends never gets in. The first one asked for is
// read from its maker, and R2 stores it only when its checksum is right.
// Nothing in it is of a company: one copy, in the default bucket.
import { TOOLS_FOLDER } from "../../platform/region-files";
import files from "./tools/files.txt";

export const TOOLS_HOST = "tools.internal";
const FILES = new Map(
  files.split("\n").filter(Boolean).map((l) => {
    const [, sha256, size, , url] = l.split(" ");
    return [sha256, { sha256, size: Number(size), url }];
  })
);

export async function toolFile(request: Request, bucket: R2Bucket): Promise<Response> {
  const f = FILES.get(new URL(request.url).pathname.slice(1));
  if (!f || request.method !== "GET") return new Response("No such tool.", { status: 404 });
  const key = `${TOOLS_FOLDER}/${f.sha256}`;
  try {
    let o = await bucket.get(key);
    if (!o) {
      const res = await fetch(f.url);
      if (!res.ok || !res.body) throw new Error(`its maker answered ${res.status}`);
      const sized = new FixedLengthStream(f.size);
      const [, stored] = await Promise.all([res.body.pipeTo(sized.writable), bucket.put(key, sized.readable, { sha256: f.sha256 })]);
      o = stored && (await bucket.get(key));
    }
    if (!o) throw new Error("not stored");
    return new Response(o.body, { headers: { "content-length": String(f.size) } });
  } catch (e) {
    // (the computer then asks its maker itself, and checks it as well)
    console.error("computer: a tool isn't in the cache", String((e as Error)?.message || e).slice(0, 200));
    return new Response("Not here now.", { status: 502 });
  }
}
