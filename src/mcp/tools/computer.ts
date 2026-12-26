// computer: the AI's own Linux computer for a company (research/
// cloud-computer.md; plans/computer-for-every-company.md in the company's
// files): files of the company in, one command, files back, a look at the
// result. The engine is capabilities/computer/computer-work.ts; here are the
// tool and the company's side of it (computerDoor): its minutes from the
// wallet, its files by links made when they are needed. No link is ever in
// an answer, a log or a row.
//
// For now only for companies of the platform's own founder (computerFor),
// and only at /mcp/latest (unreleased.ts).
import { tool } from "ai";
import { z } from "zod/v4";
import { LOOK_FRAMES, LOOK_PIECE, lookAt, lookCommand } from "../../capabilities/computer/computer-look";
import { COMPUTER_LIMITS as L, MIN, WORK, workPath } from "../../capabilities/computer/computer-rules";
import { OWN_CLOSED, computerFor, ownComputer, type DoorAnswer, type DoorArgs, type DoorOp, type OwnBy } from "../../capabilities/computer/computer-work";
import { IMAGE_UNTRUSTED, MCP_IMAGE, base64 } from "../../capabilities/files/shown-image";
import { makeLink } from "../../capabilities/payments/wallet-tools";
import { wrapUntrusted } from "../../platform/cards";
import { atLeast } from "../../platform/members";
import { COMPUTER_MONTH, COMPUTER_USD_PER_MINUTE, monthOf, usd } from "../../platform/usage";
import { documentBytes, documentsAt, mcpFileTools } from "../mcp-files";
import { mcpContext, type McpDeps } from "../mcp-tools";
import { REVOKED, linkCaller, uploadLinkTool } from "../mcp-upload";
import type { ToolContext } from "./context";

/** How long one call waits for the work to end; then it is asked for by its job */
const WAIT_MS = 40_000;
const MOST_FILES = 10;

/** What comes from the computer: a file or a site a command read can have put it there */
const theirs = (text: unknown) => (text ? wrapUntrusted("the company's computer", String(text)) : "");
const clean = (path: unknown) => String(path ?? "").trim().replace(/^\/+/, "");
/** A company path as folder and name */
const parts = (path: string) => ({ folder: path.slice(0, path.lastIndexOf("/") + 1), name: path.slice(path.lastIndexOf("/") + 1) });

/** A company's file for its computer: a document's bytes, or a download link */
async function fileIn(ctx: ToolContext, path: string): Promise<{ bytes?: Uint8Array; url?: string; error?: string }> {
  const doc = documentsAt(ctx.sql, path).at(-1);
  if (doc) return { bytes: documentBytes(doc) };
  const link = (await mcpFileTools(ctx).fileLink.execute!({ path }, { toolCallId: "", messages: [] })) as { url?: string; error?: string };
  return link.url ? { url: link.url } : { error: link.error || `No file ${path}.` };
}
/** An upload link for a result */
async function fileOut(ctx: ToolContext, path: string): Promise<{ url?: string; error?: string }> {
  const { folder, name } = parts(path);
  const link = (await uploadLinkTool(ctx).execute!({ folder, path: name }, { toolCallId: "", messages: [] })) as { url?: string; error?: string };
  return link.url ? { url: link.url } : { error: link.error || "It can't be saved there." };
}

/** What the computer asks of its company, in the company's object
 *  (company-do.ts computerDoor). Files move with the rights of the connection
 *  that asked for the job, as they are now: one revoked since, or of someone
 *  who is no admin any more, moves none. */
export async function computerDoor(d: McpDeps, op: DoorOp, a: DoorArgs): Promise<DoorAnswer> {
  const apps = d.apps!;
  if (op === "hold") {
    const no = await apps.computerHold(String(a.id), Number(a.ms));
    return no ? { error: no } : {};
  }
  if (op === "settle") return void (await apps.aiSettle(String(a.id), Number(a.ms))), {};
  if (op === "limit") return apps.usage.setComputerLimit(Number(a.usd)), {};
  const path = String(a.path);
  const who = await linkCaller(d.env!, { grant_id: a.by!.grantId, company_id: d.companyId }, new URL(a.by!.origin));
  if (!who) return { error: REVOKED };
  if (!atLeast(who.caller.role, "admin")) return { error: "Whoever asked for this isn't an admin of the company any more." };
  const ctx = mcpContext(d, who.caller);
  if (op === "in") return fileIn(ctx, path);
  if (op === "out") return fileOut(ctx, path);
  const out = await ctx.mcp!.saveFiles!({ folder: "", replace: false }, [{ path, bytes: a.bytes! }]);
  const { saved, unchanged, notSaved, error } = out.body as { saved?: { title?: string; file?: string }[]; unchanged?: unknown; notSaved?: { reason: string }[]; error?: string };
  if (out.status < 400 && (saved?.length || unchanged)) return { saved: saved?.[0]?.file || saved?.[0]?.title || path };
  return { error: String(notSaved?.[0]?.reason || error || "Not saved. Try again.") };
}

export function computerTool(ctx: ToolContext, waitMs = WAIT_MS) {
  return tool({
    description:
      "Edit video and sound, convert files, run Python, Node or any script on the company's own Linux computer. " +
      "One call: files of the company go in, command runs, save puts results back in the company's files, look shows one here. " +
      `Has ffmpeg, ImageMagick and Python; command can install more (${WORK}/setup.sh runs at every start). A start takes a minute or so. ` +
      `Speech: \`words in.mp4\` writes in.mp4.json (each word with its start and end in seconds) and in.mp4.srt (--language nl, --chars 18 a line). ` +
      `Titles and animation: \`hyperframes render\` makes a video of an HTML page animated with CSS or the Web Animations API (\`hyperframes docs\`; it has no GSAP). ` +
      `Long work goes on after the answer: ask again with its job. An answer got lost: ask job "last" first, the same command again runs again. ` +
      `Costs $${COMPUTER_USD_PER_MINUTE} from the wallet for each minute it is on, also the ${L.idleMs / MIN} minutes it stays on after the last command; off: true when nothing follows. ${WORK} is kept for 7 days.`,
    inputSchema: z.object({
      command: z.string().max(60_000).optional().describe(`A shell command or a whole script (bash), run in ${WORK}`),
      files: z.array(z.string()).max(MOST_FILES).optional().describe(`Company files it needs, e.g. ["videos/raw.mov"]: each is put at the same path in ${WORK} first`),
      save: z.record(z.string(), z.string()).optional().describe('Results to keep: file there -> company path, e.g. {"out.mp4":"videos/spring.mp4"}. Saved when the command ends well. In apps/ up to 10 MB a file'),
      look: z.string().optional().describe('A picture or video there to see, e.g. "out.mp4" (a video: 9 frames). Also alone'),
      at: z.string().max(500).optional().describe(`With look: moments "1.5, 0:12" (up to ${LOOK_FRAMES}), or a piece "0:10-0:20" as a film strip with its sound wave and, after \`words\`, the words under it`),
      minutes: z.number().positive().max(L.jobMostMs / MIN).optional().describe(`The most the command may take (default ${L.jobMs / MIN})`),
      job: z.string().optional().describe('Instead of command: how this earlier job is doing ("last": the newest of this connection, maybe of another chat: check its command)'),
      stop: z.boolean().optional().describe("With job: stop it"),
      off: z.boolean().optional().describe("Nothing follows: turn it off once this is done well, also after this answer. Alone: now. false with job: leave it on after all"),
      monthlyLimit: z.number().min(0).max(COMPUTER_MONTH.maxUsd).optional().describe("Alone: USD the computer may cost a month. Lower at once; higher gives a link the founder confirms")
    }),
    execute: async ({ command, files = [], save = {}, look, at: when, minutes, job, stop, off, monthlyLimit }) => {
      const { env, apps, mcp } = ctx;
      if (!env || !apps || !mcp || mcp.app || !(await computerFor(env, ctx.companyId))) return { error: OWN_CLOSED };
      const month = () => {
        const { used, held } = apps.usage.computerUsd(monthOf(Date.now()));
        return { used: usd(used), ...(held > 0 ? { heldWhileItIsOn: usd(held) } : {}), limit: usd(apps.usage.computerLimit()) };
      };

      if (monthlyLimit !== undefined) {
        if (command || job || look || off) return { error: "monthlyLimit goes alone, without other arguments." };
        const cents = Math.round(monthlyLimit * 100);
        const now = apps.usage.computerLimit();
        if (cents <= Math.round(now * 100)) {
          apps.usage.setComputerLimit(cents / 100);
          return { thisMonth: month() };
        }
        if (mcp.role !== "owner" || !mcp.userId) return { error: "Only the founder (the company's owner) can raise it, from their own connection." };
        const link = await makeLink(ctx.db, { userId: mcp.userId, grantId: mcp.grantId, origin: mcp.origin }, { kind: "computer_limit", companyId: ctx.companyId, cents });
        if ("error" in link) return link;
        return { thisMonth: month(), asked: usd(cents / 100), url: link.url, note: "Give the founder this link: raising waits for their click (signed in, 15 minutes, once). Nothing changes until then." };
      }

      const alone = !job && !command;
      if ((job && command) || (alone && (stop || (look === undefined && when === undefined && !off)))) return { error: "Give command, the job of an earlier one, or only look or off." };
      if (alone && (files.length || Object.keys(save).length)) return { error: "files and save go with a command." };
      const at = look === undefined ? null : workPath(look);
      if (look !== undefined && !at) return { error: `look is a file in ${WORK}, like "out.mp4".` };
      const what = when === undefined ? {} : lookAt(when);
      if (when !== undefined && (!at || !what)) return { error: `at goes with look: moments like "1.5, 0:12" (up to ${LOOK_FRAMES}), or a piece like "0:10-0:20" (up to ${LOOK_PIECE / 60} minutes).` };
      const looking = at ? lookCommand(at, what!) : undefined;
      const then = off === undefined ? {} : { off, look: looking };
      const until = Date.now() + waitMs;
      const show = (seen: any, starting: string): Record<string, unknown> =>
        seen.bytes?.byteLength > 0
          ? { look: IMAGE_UNTRUSTED, [MCP_IMAGE]: { data: base64(new Uint8Array(seen.bytes)), mimeType: "image/jpeg" } }
          : { look: seen.starting ? starting : `It can't be shown: ${theirs(String(seen.error || "nothing came out").slice(0, 300))}` };
      if (alone) {
        // The file as it is now, also while a job works (a look is no job)
        let seen: any = looking ? await ownComputer(env, ctx.companyId, "peek", { cmd: looking }) : null;
        while (seen?.starting && Date.now() < until) {
          await new Promise((r) => setTimeout(r, 2000));
          seen = await ownComputer(env, ctx.companyId, "peek", { cmd: looking, started: seen.computer === "starting" });
        }
        // (ours, not the look's: no money, closed, stopped, a start that failed)
        if (seen?.error && !["command", "large"].includes(seen.code)) return { error: seen.error, thisMonth: month() };
        // (a look that failed or waits is asked again: it stays on)
        const gone: any = off && (!seen || seen.bytes?.byteLength > 0) ? await ownComputer(env, ctx.companyId, "off", { unlessBusy: true }) : null;
        if (gone?.error && !seen) return { error: gone.error, thisMonth: month() };
        return {
          ...(gone?.computer ? { computer: gone.computer } : {}),
          ...(gone?.busy ? { next: `It stays on: job "${gone.busy}" isn't done. Give that job with off: true to turn it off after it, or with stop: true to end it.` } : {}),
          thisMonth: month(),
          ...(seen ? show(seen, "The computer starts: ask again in a minute.") : {})
        };
      }
      let answer: any;
      if (job) {
        if (files.length || Object.keys(save).length) return { error: "files and save go with a command." };
        // ("last" is this connection's own newest: not a colleague's, nor setup.sh)
        const mine: any = job === "last" ? await ownComputer(env, ctx.companyId, "jobs", { grantId: mcp.grantId }) : null;
        if (mine?.error) return { error: mine.error };
        const id = mine ? mine.jobs[0]?.id : job;
        if (!id) return { error: "There is no earlier job of this connection." };
        answer = await ownComputer(env, ctx.companyId, stop ? "stop" : "jobs", { id, ...then });
      } else {
        // Refused here, before a computer starts
        const saves = Object.entries(save).map(([from, to]) => ({ from, to: clean(to) }));
        if (saves.length > MOST_FILES) return { error: `At most ${MOST_FILES} files are saved a call: put many in one .zip.` };
        for (const { from, to } of saves) {
          if (!workPath(from)) return { error: `save: "${from.slice(0, 100)}" isn't a file in ${WORK}.` };
          if (!parts(to).name) return { error: `save: "${to.slice(0, 100)}" is a folder; name the file, e.g. "videos/spring.mp4".` };
          const out = await fileOut(ctx, to);
          if (out.error) return { error: `save: ${to.slice(0, 100)}: ${out.error}` };
        }
        const wanted = [...new Set(files.map(clean))];
        for (const f of wanted) {
          if (!workPath(f)) return { error: `files: "${f.slice(0, 100)}" isn't a path of a company file.` };
          const found = await fileIn(ctx, f);
          if (found.error) return { error: `files: ${f.slice(0, 100)}: ${found.error}` };
        }
        const by: OwnBy = { grantId: mcp.grantId, origin: mcp.origin };
        answer = await ownComputer(env, ctx.companyId, "run", { cmd: command, minutes, files: wanted, saves, by, ...then });
      }
      while (!answer.error && !stop && ["queued", "running"].includes(answer.job.state) && Date.now() < until) answer = await ownComputer(env, ctx.companyId, "jobs", { id: answer.job.id, wait: 10 });
      if (answer.error) return { error: answer.error, thisMonth: month() };

      const { id, name, state, seconds, exit, note, output, cut, log, saved, off: goesOff } = answer.job;
      const busy = ["queued", "running"].includes(state);
      const out: Record<string, unknown> = {
        job: id,
        // (chats can share a connection: its first line says whose it is)
        ...(job ? { command: name } : {}),
        state,
        ...(seconds !== undefined ? { seconds } : {}),
        ...(exit !== undefined ? { exit } : {}),
        ...(output !== undefined ? { output: theirs(output) } : {}),
        ...(cut ? { outputCut: `The end only; all of it is in ${log}.` } : {}),
        ...(note ? { note: theirs(note) } : {}),
        ...(saved?.length ? { saved } : {}),
        computer: answer.computer,
        ...(answer.note && answer.note !== note ? { computerNote: theirs(answer.note) } : {}),
        thisMonth: month(),
        ...(busy ? { next: `Not done yet${answer.computer === "starting" ? " (the computer starts)" : ""}: call computer with job "${id}"${look ? ` and look${when ? " and at" : ""}` : ""} in a while.${goesOff ? ` The computer goes off by itself soon after it is done well${at ? "; what look shows is kept" : ""}.` : ""}` } : {})
      };
      // (done, and seen: nothing more is paid for. Not while another chat's job is there, nor after a run that another chat had asked for without off)
      const sleep = async () => {
        if (off && (job || goesOff) && state === "done") out.computer = ((await ownComputer(env, ctx.companyId, "off", { unlessBusy: true })) as { computer?: string }).computer ?? out.computer;
      };
      if (busy || !at) {
        await sleep();
        return out;
      }
      const seen: any = await ownComputer(env, ctx.companyId, "peek", { cmd: looking, job: id });
      if (seen.bytes?.byteLength > 0) await sleep();
      return { ...out, ...show(seen, "The computer went to sleep and starts again: ask for this job with look in a minute.") };
    }
  });
}
