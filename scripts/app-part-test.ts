// What every server starts: node scripts/check.mjs app-part. The Worker is
// deployed in two parts (build-two-files.mjs): the first, src/entry.ts with
// all it needs, answers apps' and websites' visitors and is a company's
// object; the rest (dashboard, billing, ads, MCP) loads behind late()
// (src/late.ts). Here: no page of ours and no npm package (but smol-toml, an
// app's wrangler.toml) in the first part, under its size; nothing in both
// parts, or its caches and counters would exist twice; and an app's own door
// with what its sandbox calls, smaller still, without the company's object.
// The frozen runtimes are counted apart; the source of the current one
// (app-runtime.ts) is in neither part.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { build, type Metafile } from "esbuild";

/** Minified, as deployed. Over it? See who imports the new file (the test
 *  says it) and load that behind late() */
// 1310: env.COMPANY (15 Dec 2026, #655) needs its binding, the apps' salts and
// epochs and the pass at sign-in on every server: 4 KB after the rest of it
// went behind late() (the session, the pass's signing and check, the links)
// 1315: members deploy only to preview (15 Dec 2026, security): which
// versions get secrets, the live Stripe key and the phone key is decided
// where every sandbox is built (apps.ts trusted), and what a version runs
// without is said wherever it shows (never silent), 5 KB; judging the old
// versions by the company's history went behind late() (app-trust.ts)
// 1316: credit that ad campaigns take and give back (19 Dec 2026, #793): the walk
// over a wallet's lots (credit-lots.ts) knows it, 1 KB. That walk is here
// because wallet.ts and billing-cycle.ts are; the two that only a daily cron
// and the wallet tool ask (expireCredits, expiringView) could go behind late()
// 1317: the founder's AI buys a domain while VAT is on (21 Dec 2026, #850):
// the saved card charged by an invoice, its refusals and a failed VAT
// invoice told apart (domain-sales.ts, already in this part), 1 KB
// 1318: the companies' own skills (21 Dec 2026): the company object's check
// whether a skills/ document changed, so a visit doesn't load the second
// part; the index itself and every skill file are behind late()
// 1325: companies in the EU (research/eu-region.md): every company's object,
// app object and file is reached through its region, so the region list
// (company-region.ts: its background refresh, timeout and the colo's copy
// for D1 outages), the company object's own region check and the files
// router (region-files.ts) are in this part, as is each entry point's
// regionEnv, 6 to 7 KB
// (21 Dec 2026: app files with an ETag and a 304, file-tag.ts, 1 KB; the
// texts of a budget alert, budget-alert.ts, went behind late(): 5 KB less)
// 1326: EU hosting on (22 Dec 2026, #864): deployApp's jurisdiction note per
// region (apps.ts, already in this part) and the apps' region getter, 1 KB
// 1331: App Provenance (research/app-provenance.md, 21 Dec 2026): "source"
// in the settings, the live version's row and its background run in
// makeLive and rollback, the object's start check, the record's signed
// hosts, the notes when promoting would publish and when deleting makes
// private (apps.ts), the Link rel="provenance" and /.well-known/app-provenance
// (app-serve.ts, app-edge.ts), the source repo's column; the commit, the
// signing, the secrets check and the page are behind late()
// (app-provenance.ts, pages/provenance-page.ts), 5 KB. 1333: its second
// review (21 Dec 2026): the app's Link parsed per part and parameter
// (app-serve.ts), /.well-known/app-provenance on every app host (app-edge.ts,
// apps.ts serveFromWorker), the member refusal and the files a version adds
// (apps.ts promote, deploy, listApps), 2 KB
// 1343: Open Access (21 Dec 2026, research/open-access.md): every call of an
// app with "open" is counted and charged before the app runs, so the gate
// (app-open-gate.ts, 5 KB), its Durable Object class (app-open-object.ts,
// 8 KB: a class is exported by the first part) and the config check
// (app-open-config.ts, 2 KB) are here; its pages, Stripe, agents' top-ups
// and the owner's overview are behind late() (app-open-pages.ts)
// 1349: its money review (21 Dec 2026): the object holds what a call may
// cost and settles it, follows aliases to the end, records disputes, and
// keeps the pages' per-IP limits (so no IP-derived key goes to D1); the
// gate names objects and callers opaquely.
// 1351: its second money review (21 Dec 2026): CORS preflights answered with
// headers only, the last call's hold, the key and its session in one step,
// alias targets, a registry tolerant of a missing migration.
// 1358: rebased on App Provenance (#867, 21 Dec 2026): both together, as
// measured (Open Access +25 on 1333).
// 1359: its third money review (21 Dec 2026): preflights only with Origin and
// Access-Control-Request-Method, the app's Firmkit-* dropped (app-open-gate.ts),
// the company proof only on Firmkit-Pay (apps.ts), a dispute capped
// (app-open-object.ts), 1 KB.
// 1361: its focused check (21 Dec 2026): the object's tombstone wipe and
// reinstatement first (app-open-object.ts), the edge's preflight answer and
// the 101's Firmkit-* dropped (app-open-gate.ts), Firmkit-Pay naming the host
// (apps.ts), the deleted company's top-up alert (stripe-connect.ts), 2 KB.
// 1362: its final check (21 Dec 2026): the object's read-only seen() and a
// tombstone that keeps and follows its alias (app-open-object.ts), 1 KB.
// 1364: verified revenue (#870), rebased on Open Access (22 Dec 2026): the
// Stripe proxy sets and protects firmkit_app (stripe-proxy.ts, stripe-owner.ts
// metadataPlaces, its 503 for a retried link), and the company object's
// revenue methods; the numbers, the switch, the signing and the page are
// behind late(); measured, 2 KB
// 1366: apps read the platform's site and app addresses (22 Dec 2026):
// AppGateway's platformRead with the site's path list (SITE_READ_PATHS) and
// its in-process path (apps.ts), the company object's check for its rows in
// the App Provenance index; the index itself and its page are behind late();
// measured, 2 KB
// 1367: faster moves (#883, 23 Dec 2026): a company's file totals to D1 at
// most once a minute (file-index.ts, the company object), its page copies
// three at a time with one index write (files-cron.ts); measured, 1 KB
// 1368: large uploads (23 Dec 2026): files.ts counts a file that landed by a
// signed link as a put does (adopt), a large trash copy is R2's own, and a
// file of a company with a card may be up to 5 GB; measured, 1 KB
// 1369: apps' env.FILES.uploadUrl and confirm (23 Dec 2026): two company
// object methods and files.ts's signable; measured, 1 KB
// 1370: its re-review (23 Dec 2026): an app's quota counts the valid links
// and a replace's difference, the path's file copied aside; measured, 1 KB
// (24 Dec 2026, /billing's daily chart: the days to D1 went behind late(),
// usage-days.ts; where an account stands moved out of billing-cycle.ts to
// billing-state.ts, so its notices and statements left this part: 13 KB less)
// 1375: the cloud computer (25 Dec 2026, computer.ts): its object, its way out
// and env.COMPUTER are classes of this part, which only pass on (the work is
// behind late(), computer-work.ts); an app's image answer shown in the chat
// (shown-image.ts, for callAs), 5 KB
// 1377: a company's own computer (25 Dec 2026, mcp/tools/computer.ts): its
// minutes are held in the company's budget (usage.ts, apps.ts computerHold)
// and its object asks through one method (company-do.ts computerDoor); the
// tool, the files in and out and the engine are behind late(), 2 KB
// 1386: posts on X that answer or quote another, also a card not out yet, and
// a thread's own images and videos (26 Dec 2026): the company object decides
// what waits for what and never lets one out loose (post-parent.ts, 5 KB) and
// checks, uploads and posts each part (cards.ts, 6 KB); the look at X
// (x-parent.ts) and what the founder reads (post-parent-view.ts) are behind
// late(); measured
// 1387: a move's freeze that finds an object busy (27 Dec 2026, #998): the
// object waits only for the requests begun before the freeze, puts itself
// back when they don't end, and answers a write the freeze refused with a
// 503 to try again (app-host.ts, AppHost is a class of this part), 1.2 KB;
// measured 1386.8 on main of 27 Dec (with #996 too: that one adds nothing here)
// 1388: the phone app's emails to the owner or a member have a higher cap
// (27 Dec 2026, app-mail.ts phoneOwnAddress): it is asked before a send's
// places are taken, about 1 KB
// 1390: a move's last files (27 Dec 2026, files-cron.ts, copy-object.ts,
// trash.ts): an older version its own copy left there is copied again, and
// what the old copy deleted late goes, asked of its trash first; 1 KB
// 1392: an object's mark that nothing ran in it since a move checked it
// (app-host.ts rest, rested, start: the AppHost itself), 2 KB
// 1393: what a company sold on the founder's own Stripe account follows a move
// (27 Dec 2026, stripe-sharing.ts): each event and each live answer there
// looks up whose it is now, in the open webhook and proxy, about 2.5 KB; the
// move's own part (stripe-move.ts) isn't in it
// 1394: which apps have AI, calls and own keys, asked of the company's object
// before its owner blocks AI and phone outside the EU (28 Dec 2026, apps.ts
// appsWithModels, company-do.ts; reading the names is outside-eu-switch.ts,
// not in this part); measured, 1 KB
// 1395: that block kept on a background move (outside-eu.ts blockLeft, also used by
// app-move-job.ts) and an older pause kept on a phone (phone.ts
// pausedByOldRule), 28 Dec 2026; measured, 1 KB
// 1396: the poll asks a company's object which people on X it knows by name, so
// the founder doesn't pay for one twice (30 Dec 2026, company-do.ts
// socialXNames; the look itself, x-known.ts, is behind late()); 0.2 KB
// 1399: tools on a GPT that takes them on the Responses API only, translated there
// and back (app-ai-wire.ts, in the AI path of every app), 1 Jan 2027; 3 KB
const MAX_FIRST_KB = 1399;
/** The app's own door and everything its sandbox calls (entry.ts exports) */
const DOOR = ["app-edge", "app-host", "app-region", "app-front", "app-files", "app-cache", "app-assets", "app-tail", "app-ai", "app-cron-runner", "app-import-runner"];
// 381: App Provenance's second review (21 Dec 2026): the app's Link parsed
// per part and parameter, and /.well-known/app-provenance, in app-serve.ts
// and app-edge.ts, which every visit runs, 1 KB
// 387: Open Access's gate in the edge (21 Dec 2026, app-open-gate.ts, 7 KB)
// 389: its money review (21 Dec 2026): opaque names, the hold and its
// settle around a throwing app, CORS preflights, the key cookie stripped
// 391: rebased on App Provenance (#867, 21 Dec 2026): both together, as
// measured (Open Access +10 on 381).
// 392: its third money review (21 Dec 2026): the gate's preflight check and
// the app's Firmkit-* dropped (app-open-gate.ts), 1 KB.
// 394: large uploads (23 Dec 2026): files.ts's put split in reserveFor and
// adopt (a file that landed by a signed link), the 5 GB per file with a card,
// the trash's copy by R2 for a large file; measured
// 395: its re-review (23 Dec 2026): the trash copy made before the new file
// is copied over the path (copyToTrash, keepTrashCopy in files.ts), 1 KB
// 397: with env.FILES.uploadUrl and confirm (23 Dec 2026): app-files.ts's two
// methods and their documentation in its header; measured
// 400: the D1 read-only switch (24 Dec 2026, db-read-only.ts): regionEnv puts
// it in every entry point's env.DB, also an app object's, 3 KB
// 401: merged with the outside-EU switch (#901) and the EU guards (#904),
// which each filled the door to 397.4
// 402: the undo of app scripts by the object's point-in-time history (24 Dec
// 2026): AppHost's bookmark and undo (app-host.ts: the PITR calls must be on
// the object itself; the alarm and freeze go back through alarmOp and
// unfreeze from the company DO), 1 KB; measured 402.0 (401.998)
// 403: the usage metric of a company's own computer (25 Dec 2026, usage.ts
// computer_ms: its name and price in the list the door counts from); the
// door was at 401.998
// 404: an object at rest for a move (27 Dec 2026, app-host.ts rest), 1 KB
// 406: ... and that mark is this release's only, and goes with its alarm
// 409: tools on a GPT that takes them on the Responses API only (app-ai-wire.ts), 1 Jan 2027; 3 KB
const MAX_DOOR_KB = 409;

const options = {
  bundle: true,
  write: false,
  metafile: true,
  format: "esm",
  platform: "node",
  mainFields: ["module", "main"],
  external: ["cloudflare:*"],
  // As production: without app-runtime.ts, only the frozen runtimes
  define: JSON.parse(readFileSync("wrangler.json", "utf8")).env.prod.define as Record<string, string>,
  loader: { ".md": "text", ".html": "text", ".png": "binary", ".webp": "binary", ".wasm": "binary" },
  logLevel: "error"
} as const;
const frozen = (path: string) => /\/runtimes\/r\d+\.js$/.test(path);
interface Used { path: string; kb: number }

/** Who imports it, up to where it starts */
function chain(meta: Metafile, root: string, path: string): string {
  const from = new Map<string, string>(), queue = [root];
  for (const at of queue) for (const i of meta.inputs[at].imports) if (i.kind !== "dynamic-import" && meta.inputs[i.path] && !from.has(i.path)) from.set(i.path, at), queue.push(i.path);
  const out = [path];
  while (from.has(out.at(-1)!) && from.get(out.at(-1)!) !== root) out.push(from.get(out.at(-1)!)!);
  return out.join(" <- ");
}
function check(what: string, meta: Metafile, root: string, used: Used[], stranger: (path: string) => boolean, max: number) {
  const strangers = used.filter((u) => stranger(u.path)).sort((a, b) => b.kb - a.kb);
  assert.equal(strangers.length, 0, `${what} loads more than it needs:\n` + strangers.slice(0, 3).map((u) => chain(meta, root, u.path)).join("\n"));
  const own = used.filter((u) => !frozen(u.path));
  const kb = Math.round(own.reduce((n, u) => n + u.kb, 0));
  assert.ok(kb <= max, `${what} is ${own.reduce((n, u) => n + u.kb, 0).toFixed(2)} KB, over ${max}: ${own.sort((a, b) => b.kb - a.kb).slice(0, 8).map((u) => `${u.path} ${Math.round(u.kb)}`).join(", ")}`);
  console.log(`ok   ${what}: ${own.reduce((n, u) => n + u.kb, 0).toFixed(2)} KB (at most ${max}), and ${Math.round(used.filter((u) => frozen(u.path)).reduce((n, u) => n + u.kb, 0))} KB of frozen runtimes; nothing it doesn't need`);
}

// ---------- The first part ----------

const two = await build({ ...options, entryPoints: ["src/entry.ts"], splitting: true, outdir: "out", minify: true, keepNames: true });
const { inputs, outputs } = two.metafile;
const late = Object.entries(inputs).flatMap(([path, f]) => (path.startsWith("src/") ? f.imports.filter((i) => i.kind === "dynamic-import" && !i.external).map((i) => `${path} -> ${i.path}`) : []));
// The second: X's encryption (2 MB of WebAssembly), only when an X DM is read or sent
const KIT = "src/capabilities/social/inbox-x-dm.ts -> src/capabilities/social/xchat-kit.ts";
assert.deepEqual(late.sort(), [KIT, "src/late.ts -> src/late-part.ts"], "our own code has one import() besides X's kit, in src/late.ts: ask late() for what is in the second part");
const first = new Set([Object.keys(outputs).find((f) => outputs[f].entryPoint === "src/entry.ts")!]);
for (const f of first) for (const i of outputs[f].imports) if (!i.external && i.kind !== "dynamic-import") first.add(i.path);
const places = new Map<string, string[]>();
for (const [f, o] of Object.entries(outputs)) for (const [path, v] of Object.entries(o.inputs)) if (v.bytesInOutput) places.set(path, [...(places.get(path) || []), f]);
assert.deepEqual([...places].filter(([, f]) => f.length > 1), [], "a module is in two files");
assert.deepEqual([...places.keys()].filter((p) => p.endsWith("/app-runtime.ts")), [], "app-runtime.ts is in the production build: import from runtime-api.ts");
console.log(`ok   the import()s of ours are the two known, and each of ${places.size} modules in one file only`);
const used = [...first].flatMap((f) => Object.entries(outputs[f].inputs).map(([path, v]) => ({ path, kb: v.bytesInOutput / 1000 })));
// Reached by static imports: also a file of which nothing is left
const reached = ["src/entry.ts"];
for (const at of reached) for (const i of inputs[at].imports) if (i.kind !== "dynamic-import" && inputs[i.path] && !reached.includes(i.path)) reached.push(i.path);
const notFirst = (p: string) => /\/vendor\//.test(p) || (/node_modules\//.test(p) && !/node_modules\/smol-toml\//.test(p)) || /\/pages\/|src\/worker\.ts$|\/late-part\.ts$|\/(mcp|mcp-tools|admin|sign-in|companies)\.ts$|\.(md|html|png)$/.test(p);
check("what every server starts", two.metafile, "src/entry.ts", [...used, ...reached.filter((p) => !used.some((u) => u.path === p)).map((path) => ({ path, kb: 0 }))], notFirst, MAX_FIRST_KB);

// ---------- An app's own door ----------

const door = await build({ ...options, stdin: { contents: DOOR.map((f, i) => `export * as m${i} from "./src/capabilities/hosting/${f}";`).join("\n"), resolveDir: process.cwd(), sourcefile: "door" } });
check(
  "an app's door",
  door.metafile,
  "door",
  Object.entries(Object.values(door.metafile.outputs)[0].inputs).map(([path, v]) => ({ path, kb: v.bytesInOutput / 1000 })),
  (p) => p.includes("node_modules/") || /\/(apps|domains|mail|newsletter|cards|late)\.ts$|\/pages\//.test(p),
  MAX_DOOR_KB
);
console.log("\n3 passed, 0 failed");
