// A repo that is more than one push takes, in pushes that fit (for the
// transfer to the EU, repos.ts transferToEu, and goes with it): the commits
// to send first, one after another, each with what the ones before didn't
// bring. Reads only.
import { ImportError, TooLargeError, type SourceRef } from "./git-import";

type Commit = { hash: string; parents: string[] };
/** log's most commits in one answer (Artifacts) */
const LOG_PAGE = 1000;

/** fits: is what `want` needs and `have` doesn't bring one push? log: the
 *  commits of a branch, tag or commit along the first parents, newest first;
 *  sent: what an earlier call found (one that was cut off goes on there) */
export async function partsOf(refs: SourceRef[], fits: (want: string[], have: string[]) => Promise<boolean>, log: (ref: string, offset: number) => Promise<Commit[]>, sent: string[] = []): Promise<string[]> {
  const upTo = async (ref: string): Promise<void> => {
    // What isn't sent yet, newest first
    const chain: Commit[] = [];
    for (let offset = 0; ; offset += LOG_PAGE) {
      const page = await log(ref, offset);
      const there = page.findIndex((c) => sent.includes(c.hash));
      chain.push(...(there < 0 ? page : page.slice(0, there)));
      if (there >= 0 || page.length < LOG_PAGE) break;
    }
    while (chain.length) {
      // As far as fits: all of it, or half, or half of that
      let step = chain.length;
      while (step && !(await fits([chain[chain.length - step].hash], sent))) step >>= 1;
      if (step) {
        sent.push(chain[chain.length - step].hash);
        chain.length -= step;
        continue;
      }
      // One commit is too much: a merge, whose other sides can go first
      const c = chain[chain.length - 1];
      const sides = c.parents.slice(1).filter((p) => !sent.includes(p));
      if (!sides.length) throw new TooLargeError(`Commit ${c.hash.slice(0, 10)} brings more than one push takes.`);
      for (const p of sides) {
        await upTo(p);
        if (!sent.includes(p)) throw new ImportError(`Commit ${p.slice(0, 10)} can't be read.`);
      }
    }
  };
  const tips = [...new Set(refs.map((r) => r.sha))];
  for (const r of refs) {
    if (await fits(tips, sent)) return sent;
    // (a tag by its name: its own object isn't a commit)
    await upTo(r.name.startsWith("refs/heads/") ? r.sha : r.name.replace(/^refs\/tags\//, ""));
  }
  if (await fits(tips, sent)) return sent;
  throw new TooLargeError("Its tags bring more than one push takes.");
}
