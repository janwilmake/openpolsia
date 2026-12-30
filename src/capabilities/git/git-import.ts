// Bring an existing Git repository into a company repo with its whole
// history (importRepo in repos.ts): every branch and tag, as they are.
//
// Two sources, one way in. Both give a list of refs and one pack with every
// object they need, and that pack goes to the Artifacts repo unchanged in
// one push (git-pack.ts pushRefs), streamed: nothing is unpacked or held in
// memory here.
// - A public https URL (GitHub, GitLab, Codeberg, ...): the refs from its
//   smart HTTP advertisement (info/refs?service=git-upload-pack), then one
//   git-upload-pack request that wants them all with no haves, which
//   answers with a full pack (no thin-pack asked) in side-band packets.
//   Artifacts' own import takes one branch only, so it isn't used.
// - A git bundle (`git bundle create x.bundle --all`, uploaded as a company
//   file with uploadLink): its header names the refs, the rest is the pack.
//   A bundle that needs commits it doesn't have (made with a range) is
//   refused: the repo would have holes.
// Only refs/heads/* and refs/tags/* come along (not GitHub's refs/pull/*).
// Limits: Artifacts takes 64 MiB and 50,000 objects per push, so a larger
// repo is refused with what to do instead (push it in parts with
// repoPushLink).
//
// Formats: gitprotocol-http.txt, gitprotocol-pack.txt (v1, side-band-64k),
// gitformat-bundle.txt (v2 and v3), gitformat-pack.txt (the pack header).

import { ByteReader } from "../../mcp/tar";
import { hostBlockReason } from "../../platform/net-guard";

const MB = 1024 * 1024;

export const IMPORT_LIMITS = {
  /** The pack: Artifacts takes 64 MiB per push, the ref updates included */
  packBytes: 62 * MB,
  /** Objects in the pack (Artifacts: 50,000 per push) */
  objects: 50_000,
  /** Branches and tags (Artifacts: 1 MiB of ref updates per push) */
  refs: 5_000,
  /** The ref update lines together (Artifacts: 1 MiB per push) */
  refUpdateBytes: 1_000_000,
  /** The source's ref advertisement */
  advertBytes: 16 * MB,
  /** A bundle's header (its list of refs) */
  bundleHeaderBytes: 2 * MB,
  /** Each call to the source */
  timeoutMs: 300_000
} as const;

export class ImportError extends Error {}
/** More than one push takes (IMPORT_LIMITS) */
export class TooLargeError extends ImportError {}

export interface SourceRef {
  /** refs/heads/<branch> or refs/tags/<tag> */
  name: string;
  sha: string;
}

export interface ImportSource {
  refs: SourceRef[];
  /** The source's default branch (refs/heads/<name>), when known */
  head: string | null;
  /** The pack, checked (header, object count) and capped as it streams */
  pack: ReadableStream<Uint8Array>;
}

const enc = new TextEncoder();
const dec = new TextDecoder();
const SHA = /^[0-9a-f]{40}$/;

/** A ref worth bringing: a branch or a tag with a sane name. */
export function wantedRef(name: string): boolean {
  if (!/^refs\/(heads|tags)\/./.test(name) || name.length > 255) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x20\x7f~^:?*[\\]|\.\.|@\{|\/\/|\/$|\.lock$|\.$/.test(name)) return false;
  return name.split("/").every((s) => s && !s.startsWith("."));
}

/** The branch the repo should open on: the source's HEAD when it is one of
 *  the branches, else main, master, or the first branch. */
export function pickDefaultBranch(refs: SourceRef[], head: string | null): string | null {
  const branches = refs.filter((r) => r.name.startsWith("refs/heads/")).map((r) => r.name);
  if (head && branches.includes(head)) return head;
  for (const b of ["refs/heads/main", "refs/heads/master"]) if (branches.includes(b)) return b;
  return branches[0] || null;
}

function checkRefs(refs: SourceRef[]): SourceRef[] {
  // One sha per ref name (an advertisement lists a ref once anyway)
  const seen = new Map<string, SourceRef>();
  for (const r of refs) if (wantedRef(r.name) && SHA.test(r.sha) && !seen.has(r.name)) seen.set(r.name, r);
  const out = [...seen.values()];
  if (!out.some((r) => r.name.startsWith("refs/heads/"))) throw new ImportError("The repository has no branches to import (it is empty).");
  // Artifacts takes 1 MiB of ref updates per push ("<old> <new> <ref>" a line)
  const updateBytes = out.reduce((n, r) => n + 90 + r.name.length, 0);
  if (out.length > IMPORT_LIMITS.refs || updateBytes > IMPORT_LIMITS.refUpdateBytes) {
    throw new ImportError(
      `The repository has ${out.length} branches and tags, more than one import can take (at most ${IMPORT_LIMITS.refs}, ${IMPORT_LIMITS.refUpdateBytes / MB} MB of names). Push the rest with repoPushLink after importing a bundle of the main branches.`
    );
  }
  return out;
}

const tooLarge = () =>
  `The repository is larger than ${Math.round(IMPORT_LIMITS.packBytes / MB)} MB packed, more than one import can take. ` +
  "Create it with createRepo and push its history in parts with repoPushLink (for example `git push <url> <older-commit>:refs/heads/main` first, then the rest).";

/** Check a pack as it streams: the "PACK" header and its object count
 *  first, then its size. Errors are ImportErrors with what to do. */
export function checkedPack(pack: ReadableStream<Uint8Array>, maxBytes: number = IMPORT_LIMITS.packBytes, maxObjects: number = IMPORT_LIMITS.objects): ReadableStream<Uint8Array> {
  let n = 0;
  let head = new Uint8Array(0);
  return pack.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, c) {
        n += chunk.byteLength;
        if (n > maxBytes) return c.error(new TooLargeError(tooLarge()));
        if (head.length < 12) {
          const h = new Uint8Array(Math.min(12, head.length + chunk.byteLength));
          h.set(head);
          h.set(chunk.subarray(0, h.length - head.length), head.length);
          head = h;
          if (head.length === 12) {
            if (dec.decode(head.subarray(0, 4)) !== "PACK") return c.error(new ImportError("The source didn't send a Git pack."));
            const v = new DataView(head.buffer);
            const version = v.getUint32(4);
            const objects = v.getUint32(8);
            if (version !== 2 && version !== 3) return c.error(new ImportError(`Unsupported pack version ${version}.`));
            if (objects > maxObjects) {
              return c.error(
                new TooLargeError(
                  `The repository has ${objects} Git objects; one import takes at most ${maxObjects}. Create it with createRepo and push its history in parts with repoPushLink.`
                )
              );
            }
          }
        }
        c.enqueue(chunk);
      },
      flush(c) {
        if (head.length < 12) c.error(new ImportError("The source sent no pack (or a broken one)."));
      }
    })
  );
}

// ---------- pkt-line ----------

/** One pkt-line from the reader: its payload, "flush" (0000) or another
 *  special packet ("delim", 0001/0002), or null at the end. */
async function readPkt(r: ByteReader): Promise<Uint8Array | "flush" | "delim" | null> {
  const len = await r.read(4);
  if (len.length === 0) return null;
  if (len.length < 4) throw new ImportError("The source's answer was cut off.");
  const n = parseInt(dec.decode(len), 16);
  if (!Number.isFinite(n) || n < 0 || !/^[0-9a-f]{4}$/i.test(dec.decode(len))) throw new ImportError("The source didn't answer as a Git server.");
  if (n === 0) return "flush";
  if (n < 4) return "delim";
  const data = await r.read(n - 4);
  if (data.length < n - 4) throw new ImportError("The source's answer was cut off.");
  return data;
}

function pkt(s: string): Uint8Array {
  const b = enc.encode(s);
  return new Uint8Array([...enc.encode((b.length + 4).toString(16).padStart(4, "0")), ...b]);
}

// ---------- From a URL ----------

/** "https://github.com/acme/shop" (or .../shop.git, or with a trailing
 *  slash): the base the smart HTTP paths go after; an error text when it
 *  isn't a public https address. */
export function sourceUrl(raw: string): string | { error: string } {
  let u: URL;
  try {
    u = new URL(String(raw || "").trim());
  } catch {
    return { error: "url must be the repository's https address, e.g. https://github.com/acme/shop" };
  }
  if (u.protocol !== "https:") return { error: "url must start with https:// (ssh and git:// addresses can't be imported; use a bundle for a private repo)." };
  if (u.username || u.password) return { error: "url must not hold a user name, password or token. For a private repo, upload a git bundle instead." };
  if (u.port && u.port !== "443") return { error: "url must use the standard https port." };
  const blocked = hostBlockReason(u.hostname);
  if (blocked) return { error: `url: ${blocked}.` };
  if (u.search || u.hash) return { error: "url must be the repository's address without ?query or #fragment." };
  // A GitHub page address (…/tree/main, …/blob/…) isn't the repository
  const path = u.pathname.replace(/\/+$/, "");
  if (u.hostname === "github.com" && path.split("/").filter(Boolean).length !== 2) return { error: "A GitHub url is https://github.com/<owner>/<repo>." };
  return `https://${u.hostname}${path}`;
}

/** The refs and pack of a public repository over smart HTTP (v1). ofsDelta:
 *  the pack may use offset deltas (the receiving server's ofs-delta
 *  capability; Artifacts has it). every: all its refs as they are, also none
 *  at all, not only the branches and tags an import takes. want and have:
 *  only what these commits need that those don't. A redirect (a renamed GitHub repo) is
 *  followed once, to another public https address. */
export async function remoteSource(base: string, opts: { fetch: typeof fetch; ofsDelta: boolean; refsOnly?: boolean; every?: boolean; want?: string[]; have?: string[]; limits?: { packBytes: number; objects: number } }): Promise<ImportSource> {
  const headers = { "User-Agent": "git/2.47.0 (firmkit-import)" };
  const signal = AbortSignal.timeout(IMPORT_LIMITS.timeoutMs);
  let res: Response;
  try {
    res = await opts.fetch(`${base}/info/refs?service=git-upload-pack`, { headers, signal, redirect: "manual" });
    const to = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
    if (to) {
      await res.body?.cancel().catch(() => {});
      const next = new URL(to, `${base}/info/refs`);
      const moved = sourceUrl(`https://${next.host}${next.pathname.replace(/\/info\/refs$/, "")}`);
      if (next.protocol !== "https:" || typeof moved !== "string") throw new ImportError("The repository's address redirects somewhere that can't be imported.");
      base = moved;
      res = await opts.fetch(`${base}/info/refs?service=git-upload-pack`, { headers, signal, redirect: "manual" });
    }
  } catch (e) {
    if (e instanceof ImportError) throw e;
    throw new ImportError("The repository's server didn't answer. Check the url and try again.");
  }
  const type = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (res.status === 401 || res.status === 403 || res.status === 404) {
    await res.body?.cancel().catch(() => {});
    throw new ImportError(
      "The repository wasn't found, or it is private. For a private repo: run `git bundle create repo.bundle --all` in it, upload repo.bundle with uploadLink (a company file), then createRepo with bundle."
    );
  }
  if (!res.ok || type !== "application/x-git-upload-pack-advertisement" || !res.body) {
    await res.body?.cancel().catch(() => {});
    throw new ImportError(`That url doesn't serve a Git repository over https (HTTP ${res.status}).`);
  }
  const advert = new ByteReader(res.body.pipeThrough(byteCap(IMPORT_LIMITS.advertBytes, "The repository lists too many refs to import.")).getReader());
  const refs: SourceRef[] = [];
  let caps = new Set<string>();
  let head: string | null = null;
  // The flush after "# service=" isn't the list's end
  let announced = false;
  try {
    for (;;) {
      const p = await readPkt(advert);
      if (p === null) throw new ImportError("The repository's list of branches was cut off.");
      if (p === "flush" || p === "delim") {
        if (!announced) break;
        announced = false;
        continue;
      }
      const line = dec.decode(p).replace(/\n$/, "");
      if (line.startsWith("# service=")) {
        announced = true;
        continue;
      }
      const [refPart, capPart] = line.split("\0");
      if (capPart !== undefined) {
        caps = new Set(capPart.trim().split(" ").filter(Boolean));
        for (const c of caps) if (c.startsWith("symref=HEAD:")) head = c.slice("symref=HEAD:".length);
      }
      if (line.startsWith("ERR ")) throw new ImportError(`The repository's server refused: ${line.slice(4, 200)}`);
      if (line.startsWith("version 2")) throw new ImportError("The server only speaks Git protocol v2, which isn't supported for imports yet.");
      const m = refPart.match(/^([0-9a-f]{40}) (.+)$/);
      if (m && !m[2].endsWith("^{}") && m[2] !== "capabilities^{}") refs.push({ name: m[2], sha: m[1] });
    }
  } finally {
    await advert
      .rest()
      .cancel()
      .catch(() => {});
  }
  const wanted = opts.every ? refs.filter((r) => r.name !== "HEAD") : checkRefs(refs);
  // Only what it points at now (a move's last check): no pack
  if (opts.refsOnly || !wanted.length) return { refs: wanted, head, pack: new ReadableStream<Uint8Array>({ start: (c) => c.close() }) };

  // One request: every ref's object (or `want`), `have` or none, done
  const want = opts.want ?? [...new Set(wanted.map((r) => r.sha))];
  const band = caps.has("side-band-64k") ? "side-band-64k" : caps.has("side-band") ? "side-band" : "";
  const asked = [band, opts.ofsDelta && caps.has("ofs-delta") ? "ofs-delta" : "", caps.has("no-progress") ? "no-progress" : "", "agent=firmkit-import"].filter(Boolean);
  const body: Uint8Array[] = [pkt(`want ${want[0]} ${asked.join(" ")}\n`), ...want.slice(1).map((s) => pkt(`want ${s}\n`)), enc.encode("0000"), ...(opts.have ?? []).map((s) => pkt(`have ${s}\n`)), pkt("done\n")];
  let packRes: Response;
  try {
    packRes = await opts.fetch(`${base}/git-upload-pack`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/x-git-upload-pack-request", Accept: "application/x-git-upload-pack-result" },
      body: new Blob(body as Uint8Array<ArrayBuffer>[]),
      signal,
      redirect: "manual"
    });
  } catch {
    throw new ImportError("The repository's server didn't answer. Try again in a minute.");
  }
  if (!packRes.ok || !packRes.body) {
    await packRes.body?.cancel().catch(() => {});
    throw new ImportError(`The repository's server refused to send it (HTTP ${packRes.status}).`);
  }
  const r = new ByteReader(packRes.body.getReader());
  try {
    // NAK (no common commits), or an error
    const ack = await readPkt(r);
    if (ack === null || ack === "flush" || ack === "delim") throw new ImportError("The repository's server sent nothing.");
    const ackText = dec.decode(ack).trim();
    if (ackText.startsWith("ERR ")) throw new ImportError(`The repository's server refused: ${ackText.slice(4, 200)}`);
    if (ackText !== "NAK" && !ackText.startsWith("ACK")) throw new ImportError("The repository's server didn't answer as expected.");
  } catch (e) {
    await r
      .rest()
      .cancel()
      .catch(() => {});
    throw e;
  }
  return { refs: wanted, head, pack: checkedPack(band ? sideBand(r) : r.rest(), opts.limits?.packBytes, opts.limits?.objects) };
}

/** The pack out of side-band packets (band 1); band 2 is progress, band 3
 *  an error. */
function sideBand(r: ByteReader): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    async pull(c) {
      for (;;) {
        const p = await readPkt(r);
        if (p === "flush") return c.close();
        if (p === null) return c.error(new ImportError("The repository's answer was cut off."));
        if (p === "delim" || p.length === 0) continue;
        if (p[0] === 1) return c.enqueue(p.subarray(1));
        if (p[0] === 3) return c.error(new ImportError(`The repository's server failed: ${dec.decode(p.subarray(1)).trim().slice(0, 200)}`));
      }
    },
    cancel(reason) {
      return r.rest().cancel(reason);
    }
  });
}

function byteCap(max: number, message: string): TransformStream<Uint8Array, Uint8Array> {
  let n = 0;
  return new TransformStream({
    transform(chunk, c) {
      n += chunk.byteLength;
      if (n > max) c.error(new ImportError(message));
      else c.enqueue(chunk);
    }
  });
}

// ---------- From a bundle ----------

async function readLine(r: ByteReader, budget: { left: number }): Promise<string | null> {
  for (let want = 128; ; want *= 2) {
    const b = await r.peek(want);
    const i = b.indexOf(10);
    if (i >= 0) {
      budget.left -= i + 1;
      if (budget.left < 0) throw new ImportError("The bundle's list of refs is too long.");
      return dec.decode(await r.read(i + 1)).slice(0, -1);
    }
    if (b.length < want) return null;
    if (want > 64 * 1024) throw new ImportError("This isn't a git bundle (a header line is too long).");
  }
}

/** The refs and pack of a git bundle (v2 or v3, SHA-1). */
export async function bundleSource(stream: ReadableStream<Uint8Array>): Promise<ImportSource> {
  const r = new ByteReader(stream.getReader());
  const budget = { left: IMPORT_LIMITS.bundleHeaderBytes };
  const fail = async (msg: string): Promise<never> => {
    await r
      .rest()
      .cancel()
      .catch(() => {});
    throw new ImportError(msg);
  };
  const sig = await readLine(r, budget);
  if (sig !== "# v2 git bundle" && sig !== "# v3 git bundle") {
    return fail("That file isn't a git bundle. Make one with `git bundle create repo.bundle --all` in the repository.");
  }
  const refs: SourceRef[] = [];
  let headSha: string | null = null;
  for (;;) {
    const line = await readLine(r, budget);
    if (line === null) return fail("The bundle is cut off (no pack after its header).");
    if (line === "") break;
    if (line.startsWith("@")) {
      // v3 capabilities: only SHA-1 and no filter (a partial bundle) are supported
      if (line === "@object-format=sha1") continue;
      if (line.startsWith("@object-format=")) return fail("The bundle uses SHA-256 object ids, which aren't supported.");
      if (line.startsWith("@filter")) return fail("The bundle is partial (made with --filter); make it with `git bundle create repo.bundle --all`.");
      return fail(`The bundle has an unknown capability (${line.slice(0, 60)}).`);
    }
    if (line.startsWith("-")) {
      return fail("The bundle needs commits it doesn't contain (it was made from a range). Make it with `git bundle create repo.bundle --all` so the whole history is in it.");
    }
    const m = line.match(/^([0-9a-f]{40}) (\S+)/);
    if (!m) return fail("The bundle's header has a line that isn't a ref.");
    if (m[2] === "HEAD") headSha = m[1];
    else refs.push({ name: m[2], sha: m[1] });
  }
  let wanted: SourceRef[];
  try {
    wanted = checkRefs(refs);
  } catch (e) {
    return fail((e as Error).message);
  }
  // HEAD is a sha in a bundle: the branch it points at, main first
  const atHead = headSha ? wanted.filter((x) => x.sha === headSha && x.name.startsWith("refs/heads/")).map((x) => x.name) : [];
  const head = atHead.find((n) => n === "refs/heads/main") || atHead.find((n) => n === "refs/heads/master") || atHead[0] || null;
  return { refs: wanted, head, pack: checkedPack(r.rest()) };
}
