# The cloud computer

25 Dec 2026. A temporary Linux computer for each company, so its AI can edit video, convert files and run scripts. Three parts:

- **The app** `computer` of our company ComputerPlease (its own folder, not in this repo): what an AI calls through `useApp`, the prices, the know-how.
- **The platform part** (`src/capabilities/computer/`): the binding `env.COMPUTER`, for that one app only. The app's name and the company's id (`COMPUTER_COMPANY`, never a slug or a name: those can become someone else's) are checked at the deploy and again at every call.

- **The tool `computer`** (`src/mcp/tools/computer.ts`, `/mcp/latest` only): a company's own computer on the same engine, paid from its wallet. See "A company's own computer".

`computer.ts` has the classes (every server loads them), `computer-work.ts` the work (behind `late()`), `computer-rules.ts` the limits and scripts. `src/platform/container.ts` is shared with the video compressor.

## Who, and closed or open

`"computer": "owner"` in the app's openpolsia.json: only companies of the app's own owner. `"open"`: every company; the deploy refuses it while `COMPUTER_MAY_OPEN` (computer-work.ts) is false. It stays false until Cloudflare says in writing that others may pay for a container's time. The caller comes from the platform's signed caller token, never from the app or the request. With `"owner"` the deploy also takes the price out of `open`: the gate tops up a card before an app can refuse, so a closed app must sell nothing.

While `COMPUTER_MAY_OPEN` is false every call of another owner's company is refused too, whatever the app was deployed with, and a computer of theirs that is on stops. So setting it back to false (a deploy) closes it again; deploy the app with `"owner"` as well.

One object per calling company (its id is in the object's name), in that company's region. Nothing a caller sends names an object.

Names that stay: ComputerPlease's objects are `<app's company>:computer:<env>:<calling company>`. **Never change that name**: bought minutes live in the object and last a year. A company's own computer is `own:<company>`: another object, so the two never share files or minutes. Still reserved, for computers in every company's apps: object names that start with `job:`, the binding's methods `run`, `job` and `stop`, and the setting `"computer": true`. Grant ids that start with `back-` (time given back) and `hold-` (minutes held in a wallet) are ours; an app's grant with those is refused.

## A company's own computer

The tool `computer`: files of the company in, a command, results back in the company's files, a picture of one in the answer. Only for companies of the platform's own founder, also when `COMPUTER_MAY_OPEN` is true (`computerFor`); an admin or the owner; not in ChatGPT, not for an app.

**Money.** `COMPUTER_USD_PER_MINUTE` (usage.ts) is the only place with the price: no mark-up comes on top. The same `usage_hold` as AI and Google Places:

1. Before a start, and again when it runs low, the object asks its company for 10 minutes (`computerDoor` "hold"): a saved card, room under the month's limit and in the wallet. What is held counts towards the limit.
2. When it is off, the object tells what was used ("settle") and repeats that every 5 seconds until it is heard. The company counts each hold's id once.
3. Its table `owed` has a hold's id before it is asked for, so one whose answer got lost is let go at 0. A failed start: 0. Gone by itself: the time is given back, as above. A hold nobody ends is dropped after 36 hours and never counted.

The same command, files and results asked again while they wait or run are the same job. After its end they run again (the files may have changed), so an AI that lost an answer asks job "last".

It stays on, and counts, for 3 minutes after the last command. `off: true` ends it as soon as that call is done well, unless another job is there: a short one-off then counts 1 minute.

Minutes count in the month in which the computer goes off: a run over the month's turn is wholly in the new month, for the limit and on the bill.

**The limit a month**: $10, at most $50. The tool lowers it at once. Higher is a link that only the company's owner can confirm, signed in; it isn't in "Confirm in the chat".

**Files.** The object gets no link from the AI: it asks its company with the connection that gave the job, whose rights (still an admin, not revoked) are checked again at every file. Into `apps/` a result can be at most 10 MB. A text comes back as a document, up to 10 MB through the object, more by an upload link that stays inside.

## Stopping them all

`COMPUTERS_STOP` = `1` on the server: every call and every result link is refused, none starts, and the ones that are on store `/work` and stop, within 5 minutes. Set it with `npx wrangler secret put COMPUTERS_STOP --env prod` (type 1), undo it with `npx wrangler secret delete COMPUTERS_STOP --env prod`. That needs no code and no release of ours, but Cloudflare does put a new version of the Worker live with it, which starts every object again: that is how a computer that is on hears it. Neither was tried on the live server yet.

## A computer's life

1. The first call that needs it starts a container (standard-4: 4 vCPU, 12 GiB, 20 GB) from a snapshot with the tools, or installs them (first time, a new tools version, a snapshot that fails) and makes that snapshot.
2. `/work` is put back, `/work/setup.sh` runs, then the jobs. A job is a process group with its log in `/work/.jobs`; a call answers within seconds, with an id for the rest.
3. Off after 3 minutes without work, when asked, when the minutes end, after 6 hours. Jobs that wait end with it: only a new call starts it again, and a start asks for at least a minute left. `/work` goes to R2 (up to 12 GB; only what changed) and stays 7 days. Lost: running programs, installed packages, `node_modules` and venv folders.
4. Gone by itself: what came after the last save is lost (between jobs it saves every 10 minutes) and the time is given back (30 minutes a time, 60 in 30 days).

Only the object's alarm turns it on or off, so two chats can't start two. A lost alarm is set again by the next call.

Everything we ask of a computer has a limit (`WAIT`): 30 seconds for a short command, 10 minutes for a start and for storing `/work`. No answer twice in a row: it is destroyed and the time given back. A transfer ends after 30 minutes, or at "stop".

A kept file that is missing doesn't stop a start; the caller is told which. The tools' snapshot is dropped only when a start from it fails.

A company in the trash: its computer stops, its files stay for the 7 days, its links stop. Deleted for good: it stops without storing anything, and all it had goes.

## Time

From ready to off, idle too, by the millisecond; at least a minute a start; starting and storing `/work` are free; 1 GB sent out counts as 2 minutes (stopped halfway: the whole file). The app grants minutes, each id once, so a repeated purchase adds nothing. Always: granted = left + used. The alarm is set for the moment the minutes end.

Limits: 40 hours in 30 days, a job 30 minutes (2 hours when asked), 4 jobs at once, 5 computers at once and 3,000 minutes a day per region, 20 GB out a day.

## What reaches it, what leaves it

The container never gets a key, token or link. `enableInternet` is off; HTTP and HTTPS go through `ComputerWay`: public hosts on the usual ports only, no internal addresses, nothing but the web (no mail, no other protocols). Files go in and out as streams through the object: a company's own one-file download link or a public address in, its upload link or a result link (7 days) out. Links are forgotten when the job ends and are in no answer or log. A result link stops with `unlink`, and when the company is in the trash or deleted.

What is asked passes one function, `ComputerWork.op()`: checks of commands belong there. Bytes pass in more places:

- our own transfers: `fetchIn`, `saveTo`, `makeLink`; `peek` answers up to 1 MB;
- **whatever a command itself loads or sends** (curl, pip, git, a script): only `wayOut`. It knows whose computer asks (`ComputerWay` gets the company and the object as props), counts what it sends as time and towards the 20 GB a day, and keeps the bytes per day and host in the object (table `way`, 30 days). HTTPS is opened there, so a check can read it. What it loads isn't counted. WebSockets are refused: their bytes couldn't be counted.

Each run ends with one line in our logs (`computer run`): the company, how long, bytes out, the five hosts that got most. What is on the computer is the caller's to change, our own scripts too, so the list of files to keep is checked again outside it (`saveAll`).

We don't promise anyone that commands or files are never looked at.

## An EU company

- Its object and container run in the EU: a container's place follows its object's jurisdiction (Cloudflare's placement page, 25 Dec 2026). What is kept is in the EU bucket. Snapshots are stored outside the EU, so one is made only before anything of a caller is on the computer.
- Captions send the sound to Workers AI, which runs worldwide: only after the yes of **the calling company's** founder (`outside-eu.ts`). The hold of the app's `env.AI` asks the app's own company, which can't say yes for another one, so the app marks such a read with `ai: true` and `computerCall` refuses it, with the page where the founder says yes, before a computer starts. The app's owner doesn't see the setting, only the refusal. Anything new that is sent to a model or a service needs the same mark.
- Pictures (`/look`), texts and files go only to the caller's own AI, link or upload link; the app sends nothing to a social network. Commands, output and pictures do pass through the app, which runs where its own company lives and stores none of them.

## Not proven without Cloudflare

The tests (`computer`, and the app's own) run the real object and scripts in the test machine's shell. Only a live run shows these; do them right after the release, with one of the owner's own companies.

**The work**
1. The first start (installs the tools, makes the snapshot) and a start from the snapshot, both timed.
2. `apt`, `pip` and `curl` through our filter.
3. A real vertical video from a phone: in, cut, captions, look, `/link` (on a phone), `/save`.
4. It goes off by itself after 3 minutes.
5. A platform deploy while a job runs: the job goes on.
6. Six jobs, then off: it stays off.
7. Last: one file of 4.9 GB in and out.

**What must be shut**
8. Ports other than 80 and 443, UDP, DNS to a server of one's own and bare IP addresses don't get out; again after a start from the snapshot, and after the object restarted.
9. WebSockets are refused.
10. An EU company's container really is in the EU.
11. Nothing of company one is on company two's computer (files, jobs, links, processes).
12. `/get` and `/save` work with our own links.
13. Bytes sent by `curl` are in the count and in the log line.

**Stop the test, and set `COMPUTERS_STOP`, when** one is still on 5 minutes after off or idle; one starts without a call; a start takes over 10 minutes or fails 3 times; the minutes counted differ from the clock by more than 1; or it cost over $2.

**A company's own computer** (the tool `computer`, after the app's test is good)
14. A video in, cut, saved, and seen in the chat with `look`.
15. The wallet, appUsage and the log line have the same minutes, once.
16. A 200 MB result (the upload link) is in the company's files.
17. A deploy in the middle of a job: it goes on, and is saved and counted once.
18. The computer destroyed from outside: the time is given back.
19. How long a start takes against the 40 seconds a call waits.
20. `look` on a long 4K video: within its 12 seconds?
21. An empty wallet stops it, and `/work` is there at the next start.
22. After 3 minutes idle, and after `off: true`, the container is really off in Cloudflare's dashboard.

## Releasing and going back

`v8` adds the class `Computer`: release this alone. `check-release before` can't upload a version with a new class, so its exit 2 is expected here. After the release there is no `wrangler rollback` to before v8: only forward, with the class, the binding and the container kept.

**Before going back to a version without the tool `computer`** (one that doesn't know `computer_ms`): set `COMPUTERS_STOP` and wait until no computer minutes are held any more. Older code reads a hold of 10 minutes as 600,000 AI neurons and counts it: $6.60. Ask the tool in each company that used it: its answer (refused, by the switch) has `thisMonth`, without `heldWhileItIsOn` when nothing is held. Then go back.
