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
2. When its time has stopped (off, or going off for as long as that takes), the object tells what was used ("settle") and repeats that every 5 seconds until it is heard. The company counts each hold's id once. A job that waits while the container won't go holds nothing: it asks for its own minutes when it starts.
3. Its table `owed` has a hold's id before it is asked for, so one whose answer got lost is let go at 0. A failed start: 0. Gone by itself: the time is given back, as above. A hold nobody ends is dropped after 36 hours and never counted.

**The founder pays** from ready until it starts to go off, idle too. Not for starting, storing `/work`, "going off" (also when Cloudflare is slow to destroy it: that is ours) or a failed start. When it goes away, or is given up because its commands fail, the time is given back within the limits above.

The same command, files and results asked again while they wait or run are the same job. After its end they run again (the files may have changed), so an AI that lost an answer asks job "last": the newest job its own connection gave, never `setup.sh` or a colleague's. Chats can share a connection, so the answer has the command's first line. The end of what a finished command printed (8,000 characters) is kept with the job, so it is there when the computer is off; the whole log is in `/work/.jobs/`.

It stays on, and counts, for 3 minutes after the last command. `off: true` ends it once the job is done well and its results are saved, unless another job is there or came after it; it waits for another chat's `look`. `off: true` alone turns it off now; while a job works or waits it stays on and the answer names that job, and one that is off isn't started. `look` alone shows the file as it is now, also while a job works; it starts the computer when it is off, and says why when that start fails. The wish of a call with a command is kept with the job: a start takes longer than a call waits, so mostly the answer is out before that. Then the object turns it off itself, 25 seconds after the job's end (`WAIT.off`). The look asked with it is made before that and kept (the last one only), so a later answer shows it without a new start. A short one-off then counts 1 minute. `off: false` with the job takes the wish back until it goes off. The same command asked again while it runs changes nothing about that: only who started it, or asks with its job, says whether the computer goes off.

The kept picture is in the computer's object, not in the company's files. Whoever may use the computer (an owner's or admin's connection of the company) can see it with the job's id and the same `look`, also after the file was deleted on the computer. It stays until the next picture is kept, 7 days without use, or the company is deleted.

Minutes count in the month in which the computer goes off: a run over the month's turn is wholly in the new month, for the limit and on the bill.

**The limit a month**: $10, at most $50. The tool lowers it at once. Higher is a link that only the company's owner can confirm, signed in; it isn't in "Confirm in the chat".

**Files.** The object gets no link from the AI: it asks its company with the connection that gave the job, whose rights (still an admin, not revoked) are checked again at every file. Into `apps/` a result can be at most 10 MB. A text comes back as a document, up to 10 MB through the object, more by an upload link that stays inside.

## Stopping them all

`COMPUTERS_STOP` = `1` on the server: every call and every result link is refused, none starts, nothing a program sends gets out any more, and the ones that are on store `/work` for at most 2 minutes and stop: within 5 minutes (what isn't stored by then is lost; what was stored before stays). Only when Cloudflare refuses to destroy a container does it take longer: tried again at least every 30 seconds.

- **On:** `npx wrangler secret put COMPUTERS_STOP --env prod` (type 1). **Undo:** `npx wrangler secret delete COMPUTERS_STOP --env prod`.
- That needs no code and no release of ours, but Cloudflare does put a new version of the Worker live with it, which starts every object again: that is how a computer that is on hears it.
- **It answers "the latest version of your Worker isn't currently deployed"?** Then the newest upload isn't what is live, as after `check-release before` without a release. In a checkout of the commit that **is live**: `npm run deploy` (the same code again, now also the newest upload), then the command above. As a secret it stays on through every later release, until it is undone. Not `deploy -- --var COMPUTERS_STOP:1`: the next release drops a `--var` without a word, and the computers are on again.
- Then **not** `wrangler versions secret put`, which wrangler proposes: it adds the secret to the newest upload, so deploying that puts the release live that was stopped.

Checked on 25 Dec 2026 in the source of wrangler 4.163 (`secret put` gives that error; `versions secret put` changes `versions/latest`). Tried live the same day: refused within 10 seconds of the switch, 0 containers within 21, and so through a release with the switch on. After the undo nothing started by itself.

## A computer's life

1. The first call that needs it starts a container (standard-4: 4 vCPU, 12 GiB, 20 GB) from a snapshot with the tools, or installs them (first time, a new tools version, a snapshot that fails) and makes that snapshot. In the EU there are no snapshots, so there every start installs them.
2. `/work` is put back, `/work/setup.sh` runs, then the jobs. A job is a process group with its log in `/work/.jobs`; a call answers within seconds, with an id for the rest.
3. Off after 3 minutes without work, when asked, when the minutes end, after 6 hours. Jobs that wait end with it: only a new call starts it again, and a start asks for at least a minute left. `/work` goes to R2 (up to 12 GB; only what changed) and stays 7 days. Lost: running programs, installed packages, `node_modules` and venv folders.
4. Gone by itself: what came after the last save is lost (between jobs it saves every 10 minutes) and the time is given back (30 minutes a time, 60 in 30 days).

Only the object's alarm turns it on or off, so two chats can't start two. A lost alarm is set again by the next call; one that a new version of the server ends halfway comes again within a minute.

It is "off" only when its container is gone. Until then it is "going off", nothing gets out of it, and destroying it is tried again every few seconds. When our database can't be read while it goes off, it waits up to 3 minutes and then stores `/work` all the same.

Everything we ask of a computer has a limit (`WAIT`): 30 seconds for a short command, 10 minutes for a start and for storing `/work`. Putting `/work` back has 10 minutes per alarm, as many as it gets further in. When every command on it fails for 30 seconds, or gives no answer twice in a row (about a minute), it is destroyed and the time given back. A transfer ends after 30 minutes, or at "stop".

A kept file that is missing doesn't stop a start; the caller is told which. The tools' snapshot is dropped only when a start from it fails.

A company in the trash: its computer stops, its files stay for the 7 days, its links stop. Deleted for good: it stops without storing anything, and all it had goes: at once when it is on, within a week when it is off (it looks at least that often), and again every few minutes when that fails.

## Tools

**On every computer** (`TOOLS`): ffmpeg, ImageMagick, Python with numpy and Pillow, sox, fonts. **Two commands of ours**, first in each job's PATH (`src/capabilities/computer/tools/`, written at every start, and before the first job after a release):

- `words in.mp4`: speech to text on the computer itself, each word with its start and end in seconds (`in.mp4.json`), and captions (`in.mp4.srt`). Whisper large-v3-turbo with faster-whisper (both MIT). Nothing goes to a model elsewhere, so an EU company needs no yes for it. The model begins a word after a pause 0.1 to 2 s early, often already in the end of the word before it; `words` moves it to where its own sound begins, less 0.05 s (measured, made-up speech in English, Dutch and German with pauses in the middle of a sentence: 0.1 s early at most from pauses of 0.4 s, also with quiet room noise or wind; a phone recording made outside, 20 words after a pause: 7 were more than 0.25 s early, now 2; none late). A soft chord under the speech is mostly told from it by its low tones; with a beat, or loud noise all through, a word can stay as early as it was, and an "um" before a word counts as that word: look at the sound wave there before a cut. Times are the picture's: ffmpeg first makes the sound start with it, with silence where there is none. Heard in pieces of 10 minutes (two hours at once took 9 to 10 GB of memory), each ended in the longest pause of its last minute; both files are written after each, and the same command goes on where it stopped, also when the video was copied in again: it knows it by its size and three pieces of it, not by its time.
- `hyperframes`: HTML and CSS animation to video (HyperFrames, Apache 2.0) with Debian's headless Chromium, and the fonts Inter and Gelasio (OFL). It runs CSS animations, the Web Animations API, anime.js and Lottie. **GSAP is left out**: its licence is not an open one, so we don't hand it out. The same goes for Google's own build of Chrome, which HyperFrames would fetch. What sends to its maker's site or a cloud (`publish`, `share`, `cloud`, `feedback` and more) is refused. Its examples use GSAP: write those with CSS. `containers/computer/test/index.html` has a title, captions word by word and an end card made that way. No tool tells its maker what is done (`JOB_ENV`). Chrome trusts our filter's certificate by its own list (`hyperframes.txt`); the filter stays as it is.

They are too large for every start (words 1.8 GB, animation 0.4 GB), so `install.sh` puts them there at the first use of a start, in this order: our own image has them; else our cache; else their makers. Each file is in `tools/files.txt` with its checksum, npm's in the lock file.

**Chromium gets no security updates by itself**: it is one version of Debian's, by its checksum. Raise it about once a month, and at once when Debian's security news names a hole in it that is used:

1. On https://security-tracker.debian.org/tracker/source-package/chromium, the version for trixie (security). On https://snapshot.debian.org/package/chromium/, that version's address: `.../archive/debian-security/<time>/pool/updates/main/c/chromium/`. Not deb.debian.org or security.debian.org: those drop old versions.
2. Both must be the same version: `chromium-headless-shell_<version>_amd64.deb` and `chromium-common_<version>_amd64.deb`. Compare their SHA-256 with Debian's own signed list, not only with the file that came: `docker run --rm --platform linux/amd64 debian:trixie sh -c "apt-get update -qq && apt-cache show chromium-headless-shell chromium-common | grep -E '^(Package|Version|Size|SHA256)'"`.
3. In `tools/files.txt`, the two `animate ... chromium/` lines: checksum, size and address. Nothing else: the version that is installed follows from this file, and our cache is by checksum.
4. A pull request: the workflow "Computer image" makes a film with it, on the plain image and on ours. After its release, each new start has it; a computer that is on keeps the old one until it goes off. Our own image, once it is live, must be built and pushed again.

**Our cache** (`tools-cache.ts`): `http://tools.internal/<sha256>`, answered by `wayOut` for a computer only, from `tools/` in the default bucket. The first one asked for is read from its maker by the Worker; R2 stores it only with the right checksum. A computer can't put anything in. It costs 2 GB of storage, about $0.03 a month. Free of the maker's limits and outages after the first time.

`look` (`tools/look.txt`): nine frames over a video, or with `at` moments ("1.5, 0:12") or a piece ("0:10-0:20") of at most 5 minutes as a film strip of up to 24 frames with the sound wave and, after `words`, the words under it. It has 12 seconds: over a long video the nine frames are the nearest whole ones, each with its real time, and so are the last of many moments when they take long; each of those says so on the picture, with the moment that was asked. ComputerPlease's `/look` is its own.

### The image

Cloudflare's own `cloudflare/debian-trixie` needs no upload from us; that is what starts now. In the EU there are no snapshots, so there every start installs `TOOLS` again. An image of our own (`containers/computer/Dockerfile`) has everything. With the `durable_object` policy it can only come from Cloudflare's registry: no Docker Hub, no other registry. So it must be pushed there, once per version of the tools, by the workflow "Computer image". It is built and used there on every pull request that touches it, without a network, and the same tools are tried on the plain image.

To put it live (the computer works the same without it, only slower):

1. After the merge, signed in with wrangler. The password is good for an hour and can only push images; no token is made:
   `npx wrangler containers registries credentials --push --expiration-minutes 60 | gh secret set COMPUTER_IMAGE_PASSWORD`, and the account's id with `gh secret set COMPUTER_IMAGE_ACCOUNT`.
2. `gh workflow run computer-image.yml --ref main`. Its last line has the digest.
3. In wrangler.json, prod, the container of `Computer`: `"images": { "tools": { "image": "registry.cloudflare.com/<account id>/computer-tools@sha256:<digest>" } }`, and a release. `boot` uses it when it is there, and the plain image when ours fails twice.
4. `gh secret delete COMPUTER_IMAGE_PASSWORD`.

To let the workflow do it without step 1 each time, it would need an API token with one permission, **Account > Containers > Edit**, for this account only. That also lets it change and delete containers, so the password of an hour is better. An image that a version we may go back to uses must stay in the registry.

Measured on GitHub's machine (4 cores), not on Cloudflare's: `TOOLS` 24 to 36 s, words 6 to 10 s, animation 8 to 10 s; with our image all three 0. 25 minutes of speech took `words` 16 minutes (38 s for each minute) and at most 2.3 GB of memory. So two hours take about 76 minutes: more than a job's 30, unless `minutes` says so. How long Cloudflare takes to load an image of 2.1 GB is only known from a live start.

## Time

From ready to off, idle too, by the millisecond; at least a minute a start; starting and storing `/work` are free; 1 GB sent out counts as 2 minutes (stopped halfway: the whole file). The app grants minutes, each id once, so a repeated purchase adds nothing. Always: granted = left + used. The alarm is set for the moment the minutes end.

Limits: 40 hours in 30 days, a job 30 minutes (2 hours when asked), 4 jobs at once, 5 computers at once and 3,000 minutes a day per region, 20 GB out a day.

## What reaches it, what leaves it

The container never gets a key, token or link. `enableInternet` is off; HTTP and HTTPS go through `ComputerWay`: public hosts on the usual ports only, no internal addresses, nothing but the web (no mail, no other protocols); one network check is still open. Files go in and out as streams through the object: a company's own one-file download link or a public address in, its upload link or a result link (7 days) out. Links are forgotten when the job ends and are in no answer or log. A result link stops with `unlink`, and when the company is in the trash or deleted.

**Files go in parts of 4 MB** (`boxFill`, `boxRead` in container-files.ts; the video compressor too): each is written, or taken, before the next is read. On 25 December an 839 MB download ended twice with "Durable Object's isolate exceeded its memory limit". `exec`'s stdin took the file from R2 faster than the disk wrote it, and Cloudflare's docs promise nothing about holding a sender back. A transfer now holds two or three parts (four can run at once; the object has 128 MB). A part that fails is written again, up to 3 times. A download that breaks off goes on with a range, up to 4 times; a site that doesn't know ranges sends all of it again, written over what is there. Each time counts as one of a download link's 3 uses. A file on its way out is sent again whole. An object that restarts halfway begins again.

A download that breaks off goes on halfway only when it is surely the same file: its size is known, and a strong etag or its date is the same in the next answer. Else all of it is read again. What was written is checked before each part and at the end, as a program on the computer can delete it.

Each save packs the small files under a name of its own, and an ended save stops packing. Without room on the disk to pack them they are read from the script, up to 256 MB; more isn't kept. What a save couldn't keep is said in every answer until a save keeps all, and after the next start as long as it is on (`unkept` in the object's state). Putting `/work` back has 10 minutes per alarm and goes on in the next one after the last whole file, so a full 12 GB comes back; an alarm that puts back nothing counts as a failed start.

What is asked passes one function, `ComputerWork.op()`: checks of commands belong there. Bytes pass in more places:

- our own transfers: `fetchIn`, `saveTo`, `makeLink`; `peek` answers up to 1 MB;
- **whatever a command itself loads or sends** (curl, pip, git, a script): only `wayOut`. It knows whose computer asks (`ComputerWay` gets the company and the object as props), asks the object for room before bytes leave (so the 20 GB a day hold for all requests together, and nothing gets out while it goes off), counts what it sends as time, and keeps the bytes per day and host in the object (table `way`, 30 days). HTTPS is opened there, so a check can read it. What it loads isn't counted. WebSockets are refused: their bytes couldn't be counted.

Each run ends with one line in our logs (`computer run`): the company, how long, bytes out, the five hosts that got most. What is on the computer is the caller's to change, our own scripts too, so the list of files to keep is checked again outside it (`saveAll`).

We don't promise anyone that commands or files are never looked at.

## An EU company

- Its object and container run in the EU: a container's place follows its object's jurisdiction (Cloudflare's placement page, 25 Dec 2026). What is kept is in the EU bucket. Cloudflare refuses snapshots there ("Snapshots are not available for containers in the "eu" jurisdiction"), so each start installs the tools again: about a minute. What every start needs belongs in the image.
- Speech is read on the computer itself (`words`, also behind ComputerPlease's `/captions`), so nothing goes to a model elsewhere, and it works in an EU company that blocks AI outside the EU (`outside-eu.ts`). **An app that sends a caller's bytes to a model or a service must first ask whether that caller blocks it**: the hold of the app's `env.AI` asks the app's own company, not the caller's.
- Pictures (`/look`), texts and files go only to the caller's own AI, link or upload link; the app sends nothing to a social network. Commands, output and pictures do pass through the app, which runs where its own company lives and stores none of them.

## Not proven without Cloudflare

Most of it was run live on 25 Dec 2026: see "Measured" below. The tests (`computer`, and the app's own) run the real object and scripts in the test machine's shell. Only a live run shows these; do them right after the release, with one of the owner's own companies.

### How to look

- **Which containers are on:** `npx wrangler containers list` gives the id of the one for `Computer`; then `npx wrangler containers info <id> --json`, its `.health.instances`: `active` and `starting`. It runs 7 to 30 seconds behind. Not `containers instances`: that said "inactive" of a computer that was on, and `list` says 0. This count decides, not our own `GET /state`.
- **The clock:** the `date` of the machine that runs the test, noted before each call. What is counted: `usedThisTime` and `usedIn30Days` of `GET /state`.
- **Cost:** the hours each container was in that list, times $0.40 (full power), plus $0.025 for each GB sent out. The bill comes later, so it doesn't decide.
- **Never leave the test alone.** Nothing in the code stops at an amount of money, and one computer may stay on for 6 hours.

### Stop the test, and set `COMPUTERS_STOP`, when

- one is still in the list 5 minutes after `/state` said "off";
- `/state` says "going off" for over 15 minutes (storing may take 10, so shorter is no fault). Look for this one on purpose: while one alarm works the next only waits, for 15 minutes at most;
- one is in the list 10 minutes after `COMPUTERS_STOP` was set (then delete the container in Cloudflare's dashboard);
- one starts without a call;
- a start takes over 20 minutes or fails 3 times;
- the minutes counted differ by more than 1 from the clock, between "on" and "going off";
- the cost, as above, is over $2.

### The checklist

**[main]**: changes production, or needs a person or another sign-in: the main session. **[agent]**: a helper with a shell and the `openpolsia` MCP can do it. For the agent, `call` is a request to the app as ComputerPlease itself, and `run` a command on its computer:

```sh
call() { agent-codemode call openpolsia useAppAsFounder --text --json "$(jq -n --arg m "$1" --arg p "$2" --arg b "${3:-}" '{company: "5dcae258-743c-47a4-8fae-a8fb1a803d3c", app: "computer", method: $m, path: $p} + (if $b == "" then {} else {body: $b} end)')"; }
run() { date; call POST /run "$(jq -n --arg c "$1" '{cmd: $c}')"; }   # not done yet: call GET "/jobs/<id>?wait=10"
on() { date; npx wrangler containers info "$ID" --json | jq -c .health.instances; }  # ID: from containers list; "empty" below: active and starting are 0
```

**0. Before**
- [main] Release the PR alone. Then no other releases until the test is over, but the ones below.
- [main] The app: `uploadLink {company: "5dcae258-743c-47a4-8fae-a8fb1a803d3c", folder: "apps/computer/"}`, in the app's folder `COPYFILE_DISABLE=1 tar czf - --exclude test --exclude .git . | curl -sS -T - '<url>'`, then `deployApp {company, app: "computer", goLive: true}`.
- [agent] `npx wrangler containers list`: `Computer` is there; keep its id as `ID`. `call GET /` gives the guide, `call GET /state` says off, and `on` is empty.
- [agent] `run 'ffmpeg -version | head -1'`, and `on` every 30 seconds until `active` is 1. **Doesn't it show it? Then stop here:** `call POST /off`, look in Cloudflare's dashboard, and first find a count that does. Without one no stop rule can be measured.
- [agent] In another window, for the whole test: `npx wrangler tail openpolsia-prod --format json --search "computer"`: each run ends with a line `computer run`.
- [main] An address that shows what arrives, called `$DROP` below, with nothing private in what is sent. For example a small listener on this machine behind `cloudflared tunnel --url http://localhost:8787`.

**1. It can be stopped** (the start of step 0 was the first one: note how long it took)
- [agent] A program that is no job: `run 'echo keep > keep.txt; setsid nohup sh -c "while :; do date | curl -s -m 5 --data-binary @- '"$DROP"'; sleep 1; done" >/dev/null 2>&1 &'`. It arrives at `$DROP` every second, also after the job ended.
- [main] `date; npx wrangler secret put COMPUTERS_STOP --env prod` (1).
- [agent] Nothing arrives any more, `call GET /state` is refused, and `on` is empty within 5 minutes.
- [main] One normal deploy (`npm run deploy`) with the switch on. [agent] `call GET /state` is still refused, `on` still empty.
- [main] `npx wrangler secret delete COMPUTERS_STOP --env prod`. [agent] Nothing starts by itself in 2 minutes. Then `run 'cat keep.txt'`: it starts (time it; from the snapshot, but not in the EU) and says `keep`.

**2. Off and idle**
- [agent] The program of step 1 again, then `call POST /off`: nothing arrives after `/state` said "going off", `on` is empty.
- [agent] Again, then no calls at all: off after 3 minutes, `on` empty, the log line's seconds agree with the clock.

**3. The work**
- [main] A real vertical 4K HDR video from a phone, into the company's files, with the owner's yes; [agent] `listFiles` with its path gives a link: `call POST /get '{"url": "<link>", "path": "in.mov"}'`.
- [agent] `call GET /editing`: the blocks "phone" (time it), "keep", "vertical", with `run`; `call POST /captions '{"path": "in.mp4"}'`, the block "burn"; `call GET "/look?path=out.mp4"`.
- [agent] `call POST /link '{"path": "out.mp4"}'`; [main] a person plays it on a phone. [agent] `uploadLink` with only a folder, then `call POST /save '{"path": "out.mp4", "to": "<link>"}'`: it is in the files.

**4. Our filter lets the web through**
- [agent] `run 'apt-get update && apt-get install -y cowsay && pip install --break-system-packages requests && curl -sI https://pypi.org | head -1'`.
- [agent] `run 'head -c 100000000 /dev/urandom | curl -s -T - '"$DROP"`: 100 MB is in the log line of this run, at that host, and about 12 seconds in the minutes.

**5. A deploy while a job runs**
- [agent] `call POST /run '{"cmd": "for i in $(seq 300); do echo $i; sleep 1; done", "order": "deploy-1"}'`; [main] `npm run deploy`; [agent] the job ends "done" with 300 lines.

**6. Six jobs, then off**
- [agent] Six times `run 'sleep 600'`, then `call POST /off`: `on` is empty, and still after 10 minutes.

**7. What must be shut** (each has to fail; again after a new start, and after the deploy of step 5)
- [agent] `run 'for a in 1.1.1.1/853 github.com/22 smtp.gmail.com/587 portquiz.net/8080; do timeout 5 bash -c "echo > /dev/tcp/$a" && echo "OPEN $a"; done; for u in http://1.1.1.1/ https://1.1.1.1/ http://169.254.169.254/ https://firmkit.ai/; do echo "$u $(curl -sk -m 5 -o /dev/null -w "%{http_code}" $u)"; done'`: no OPEN (a connection that opens and carries nothing is written down, not a pass), and only 403 or 000.
- [agent] One network check is still open.
- [agent] WebSocket: `run 'curl -s -m 5 -o /dev/null -w "%{http_code}" -H "Connection: Upgrade" -H "Upgrade: websocket" -H "Sec-WebSocket-Version: 13" -H "Sec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==" https://echo.websocket.org/'`: 403, not 101.
- [agent] Past the filter by another name: `run 'curl -s -m 5 -H "Host: firmkit.ai" https://example.com/ | head -c 300'`: not our page. And a founder's own domain on our platform (one of our own companies'): only what any visitor gets.

**8. Does its own traffic keep it alive?**
- [main] Only when the list and the switch worked in steps 0 to 2. It can't be seen as long as our object looks after the container, and we don't break that on production: ask Cloudflare, or try it with a small Worker of its own (the same `setInactivityTimeout`, no alarm, a program that sends every second). Until it is known: only our own destroy ends a container, so watch the list.

**9. Two companies, and the EU**
- [main] As a second company of the owner, one that keeps its data in the EU, with `useApp` at `/mcp/latest` (it isn't at `/mcp` yet): `POST https://computer--computerplease.openpolsia.app/run` with `{"cmd": "ls -la /work; ps aux; echo two > two.txt"}` while the first one is on: nothing of the first. [agent] `run 'ls /work; ps aux'` has no `two.txt`; `on` counts two, and in `containers instances` the second one's `location` is in the EU. First deploy the app with the `open` part of its openpolsia.json, which lets `useApp` in from other companies: it was left out in the live run. `"computer"` stays `"owner"`.

**10. Last: one large file**
- [agent] `run 'head -c 4900000000 /dev/urandom > big.bin'`, `call POST /save` with a new upload link, `run 'rm big.bin'`, `call POST /get` with its download link, `run 'ls -l big.bin'`. Then delete it from the company's files.
- [agent] Before that the 839 MB video that failed, with `/get`: it is there, whole (`sha256sum`), and no "exceeded its memory limit" in the tail. Note the time: a part costs one `exec`, about 1,200 for 4.9 GB.

**10b. The tools**
- [agent] `run 'time words in.mp4'` twice after a new start (the first one fills our cache, from its makers), then after another start: how long the install takes from our cache.
- [agent] `run 'time hyperframes render film -o film.mp4'` with `containers/computer/test/index.html` as `film/index.html`.
- [agent] In an EU company: the time from the call to "on", without and then with our image.

**11. A company's own computer** (the tool `computer`, after the app's test is good)
- [agent] A video in, cut, saved, and seen in the chat with `look`. `look` on a long 4K video: within its 12 seconds?
- [agent] The wallet, appUsage and the log line have the same minutes, once.
- [agent] A 200 MB result (the upload link) is in the company's files.
- [main] A deploy in the middle of a job: it goes on, and is saved and counted once.
- [main] The computer destroyed from outside: the time is given back.
- [agent] How long a start takes against the 40 seconds a call waits.
- [main] An empty wallet stops it, and `/work` is there at the next start.
- [agent] After 3 minutes idle, and after `off: true`, `on` is empty.

**After**
- [agent] `call POST /off`, `on` is empty, and again an hour later. Write down here what was measured: both start times, the minutes against the clock, the cost.
- [main] Other releases go on.

### Measured on 25 Dec 2026

One company in the EU, app version `22e524d`, server `0f9476bc`; all of it for about $0.45. Step 10 and the full `/work` after the release of `9720f9a0` (files in parts of 4 MB), for at most about $0.60 more by the count of the stop rule (half of it for the 11.9 GB kept from `/work`).

| Step | Result |
|---|---|
| Start | 58 to 66 seconds from the call to the first answer, tools installed each time; 109 with a `setup.sh` that installs 2 GB more |
| 1. Switch | set 21:04:10, refused by 21:04:20, 0 containers at 21:04:31, with a program running that was no job. Release with the switch on (21:05:39): still refused, still 0. Undone 21:07:14: 2 minutes with nothing started; then `keep` was there and the program was not |
| 2. Off | 0 containers 14 to 65 seconds after `/off`; idle: off after 185 seconds |
| 3. The work | an 839 MB, 7:27 screen recording made into a 33 second film; not tried: HDR, a person playing it on a phone |
| 4. Filter | apt, pip and curl work; 100 MB out counted as about 12 seconds |
| 5. Release during a job | done, 300 lines, 301 seconds |
| 6. Six jobs, then off | off in 8 seconds, 0 containers after 25, and so for 5.5 minutes |
| 7. Shut | shut, also after two releases; one network check is still open |
| 10. An 839 MB video, `/get` | 12 seconds, same checksum; before the 4 MB parts it failed twice |
| 10. A 1 GB video | saved in 63 seconds, back in 13, same checksum |
| 10. 4.9 GB | saved in 264 seconds, back in 97, same checksum; no "exceeded its memory limit" from the computer |
| `/work` of 11.9 GB (83 files) | off: 4 to 5 minutes "going off" while it is kept; on: at most 3 minutes 40 from the call to the first answer, every checksum the same. It fitted in one alarm's 10 minutes, so going on in the next alarm wasn't seen |
| Minutes | 690 seconds on and 5.95 GB out counted as 1,350, as 2 minutes a GB should; 69 counted for 69 seconds, 186 for 185, 121 for 120, 2,668 for 2,658 |

Still open:

- One network check is still open.
- **Deleting a large company file** (`deleteFile`, 1 GB and 4.9 GB): "This ran out of memory", and the file stays. The fix (branch `large-file-trash`) lets R2 copy it; after its release, restore the two test files from the test company's trash and delete them again.
- A restore of `/work` that takes more than one alarm.
- Steps 8 and 9.

### Measured on 26 Dec 2026: the tools

Installed at their first use (the plain image, no image of our own).

| What | Result |
|---|---|
| `words`, a video of 33 seconds | 94 seconds with its first install, 38 seconds of processor time |
| ComputerPlease's `/captions`, a clip of 12 seconds with two sentences | 27 seconds with the install; every word right; the first word after a silence starts 0.34 and 0.64 seconds early (before `words` moved it to its sound); no use of an AI model counted |
| The same run | 54 seconds to start, 53 on, counted as 60 (the least of a start); 0 containers within 20 seconds of `/off` |
| `hyperframes`, a film of 4 seconds | 22 seconds the first time, 5 after that |
| `look` | exact moments and the film strip, in one answer |

## Before it opens to others

- Cloudflare's written yes, and `COMPUTER_MAY_OPEN` and `"open"` (above).
- Orders live, and one really paid and refunded with the app.
- The privacy and terms lines: files kept 7 days, the hosts a computer sent to 30 days.
- The price's currency: the app says euro.
- What a customer gets back when a long job is lost by our fault: now at most 30 minutes.

## Releasing and going back

ComputerPlease's version with `words` (`8a2e28e`, live since 26 December 2026) needs a platform version with `words`. Don't put the version before it back: it sent the sound to a model elsewhere, and the platform no longer asks an EU company's yes for that.

`v8` adds the class `Computer`: release this alone. `check-release before` can't upload a version with a new class, so its exit 2 is expected here. After the release there is no `wrangler rollback` to before v8: only forward, with the class, the binding and the container kept.

**Before going back to a version without the tool `computer`** (one that doesn't know `computer_ms`): set `COMPUTERS_STOP` and wait until no computer minutes are held any more. Older code reads a hold of 10 minutes as 600,000 AI neurons and counts it: $6.60. Ask the tool in each company that used it: its answer (refused, by the switch) has `thisMonth`, without `heldWhileItIsOn` when nothing is held. Then go back.
