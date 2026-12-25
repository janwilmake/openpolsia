# The cloud computer

25 Dec 2026. A temporary Linux computer for each company, so its AI can edit video, convert files and run scripts. Two parts:

- **The app** `computer` of our company ComputerPlease (its own folder, not in this repo): what an AI calls through `useApp`, the prices, the know-how.
- **The platform part** (`src/capabilities/computer/`): the binding `env.COMPUTER`, for that one app only. The app's name and the company's id (`COMPUTER_COMPANY`, never a slug or a name: those can become someone else's) are checked at the deploy and again at every call.

`computer.ts` has the classes (every server loads them), `computer-work.ts` the work (behind `late()`), `computer-rules.ts` the limits and scripts. `src/platform/container.ts` is shared with the video compressor.

## Who, and closed or open

`"computer": "owner"` in the app's openpolsia.json: only companies of the app's own owner. `"open"`: every company; the deploy refuses it while `COMPUTER_MAY_OPEN` (computer-work.ts) is false. It stays false until Cloudflare says in writing that others may pay for a container's time. The caller comes from the platform's signed caller token, never from the app or the request. With `"owner"` the deploy also takes the price out of `open`: the gate tops up a card before an app can refuse, so a closed app must sell nothing.

One object per calling company (its id is in the object's name), in that company's region. Nothing a caller sends names an object.

## A computer's life

1. The first call that needs it starts a container (standard-4: 4 vCPU, 12 GiB, 20 GB) from a snapshot with the tools, or installs them (first time, a new tools version, a snapshot that fails) and makes that snapshot.
2. `/work` is put back, `/work/setup.sh` runs, then the jobs. A job is a process group with its log in `/work/.jobs`; a call answers within seconds, with an id for the rest.
3. Off after 3 minutes without work, when asked, when the minutes end, after 6 hours. `/work` goes to R2 (up to 12 GB; only what changed) and stays 7 days. Lost: running programs, installed packages, `node_modules` and venv folders.
4. Gone by itself: what came after the last save is lost (between jobs it saves every 10 minutes) and the time is given back (30 minutes a time, 60 in 30 days).

Only the object's alarm turns it on or off, so two chats can't start two.

## Time

From ready to off, idle too, by the millisecond; at least a minute a start; starting and saving are free; 1 GB out counts as 2 minutes. The app grants minutes, each id once, so a repeated purchase adds nothing. Always: granted = left + used. The alarm is set for the moment the minutes end.

Limits: 40 hours in 30 days, a job 30 minutes (2 hours when asked), 4 jobs at once, 5 computers at once and 3,000 minutes a day per region, 20 GB out a day.

## What reaches it, what leaves it

The container never gets a key, token or link. `enableInternet` is off; HTTP and HTTPS go through `ComputerWay`: public hosts on the usual ports only, no internal addresses, nothing but the web (no mail, no other protocols). Files go in and out as streams through the object: a company's own one-file download link or a public address in, its upload link or a result link (7 days) out. Links are forgotten when the job ends and are in no answer or log.

Every command and file request passes one function, `ComputerWork.op()`; bytes come in and go out only in `fetchIn`, `saveTo` and `makeLink` (`peek` answers up to 1 MB). Checks belong there. We don't promise anyone that commands or files are never looked at.

## An EU company

- Its object and container run in the EU: a container's place follows its object's jurisdiction (Cloudflare's placement page, 25 Dec 2026). What is kept is in the EU bucket. Snapshots are stored outside the EU, so one is made only before anything of a caller is on the computer.
- Captions send the sound to Workers AI, which runs worldwide: only after the yes of **the calling company's** founder (`outside-eu.ts`). The hold of the app's `env.AI` asks the app's own company, which can't say yes for another one, so the app marks such a read with `ai: true` and `computerCall` refuses it, with the page where the founder says yes, before a computer starts. The app's owner doesn't see the setting, only the refusal. Anything new that is sent to a model or a service needs the same mark.
- Pictures (`/look`), texts and files go only to the caller's own AI, link or upload link; the app sends nothing to a social network. Commands, output and pictures do pass through the app, which runs where its own company lives and stores none of them.

## Not proven without Cloudflare

The tests (`computer`, and the app's own) run the real object and scripts in the test machine's shell. Only a live run shows: the start time, snapshots (beta), apt and HTTPS through our filter, memory and disk limits, `exec` with 5 GB streams.
