# Calls and meetings (part 1: meeting rooms)

Plan of 7 December 2026, agreed with Jan. Video and audio calls in a company's own apps, on Cloudflare RealtimeKit (https://developers.cloudflare.com/realtime/realtimekit/). Part 2 (phone calls) is separate.

## Short answer

An app asks for `"meet": true` in its openpolsia.json and gets `env.MEET`. That is a proxy to RealtimeKit's REST API: the app never sees our Cloudflare token (it would see every company's meetings). The browser side stays free: the app uses Cloudflare's RealtimeKit web SDK or UI kit with a participant token. A ready app (apps/meet, skill add-meetings) gives every company a room at /meet on its own domain, a waiting room, a recording banner, and notes after the call.

## The platform

- **One RealtimeKit app for all companies** (Cloudflare account of the platform). Every meeting made through env.MEET is written to D1 (`meet_meeting`: meeting id, company, app, environment). The proxy only reaches meetings, participants, recordings and sessions of the caller's company and environment (preview and production apart, like app databases).
- **Presets** belong to the whole RealtimeKit app, so they are shared. Apps use the standard ones (group_call_host, group_call_participant, group_call_guest with the waiting room, webinar_presenter, webinar_viewer) or make their own: stored under a name with the company's prefix, only that company sees or changes them. Hidden participants, recorders and livestreaming are refused in presets.
- **Not passed through**: livestreams, RTMP, SIP dial-in, custom recording storage, recording an arbitrary URL, webhooks and app settings. These cost money we can't meter, or send media somewhere we don't control.
- **Webhooks**: RealtimeKit calls `/webhooks/realtimekit` (one registration for the platform). We check its RSA signature (`rtk-signature`), keep each delivery id once, meter, store files, then forward the event to the app that made the meeting at its own path (`"meet": {"webhook": "/meet/events"}`), signed by us: `x-openpolsia-signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">` with `env.MEET_WEBHOOK_SECRET`. A failed forward is retried by the cron; RealtimeKit always gets a 200 (its retries back off for the whole URL, so one broken app must not slow every company).
- **Metering** (usage wallet, from the signed webhooks, so a participant who records from the browser is counted too): participant minutes at $0.0022 (`meet_minutes`), recording minutes at $0.011 (`meet_recording_minutes`), transcription at $0.0011 per participant and recorded minute (`meet_transcript_minutes`), and for recordings from 1 February 2027 on (the notice's date, `PRICING_V3_BILLING_FROM`) at cost + 10% of the model that wrote it, however many people: $0.0057 per recorded minute with Nova-3 (`meet_transcribed_minutes`; $0.0052), $0.0006 with Whisper, for languages outside Nova-3's ten (`meet_transcribed_other_minutes`; $0.00051). Rounded to $0.0001; the language detection and the summary, together about $0.0001 a minute in an hour's call, aren't charged, live captions at $0.011 per participant minute (Nova-3 over WebSocket; `meet_caption_minutes`). Cloudflare's list prices ($0.002, $0.010, $0.001, $0.01; rounded up) + 10% (`MEET_MARKUP_BPS = 1000` in usage.ts; Jan's rule of 7 Dec 2026: every third-party service we resell carries a default 10% mark-up); the included amount and the wallet pay as for every other app cost.
- **Caps**: at most 10 people in a call (3 in a preview), and 1,000 participant minutes per company per UTC day. A new participant or token is refused with a clear error when either is reached; the cron (every 15 minutes) and each join check calls in progress and end them when the day's minutes run out. Tokens live 24 hours at most.
- **Who may**: like every app past the free limits, a saved card with a monthly top-up or auto-recharge (`src/platform/pricing.ts`).
- **Storage**: recordings, transcripts and summaries are copied into the company's files (R2, `meetings/<meeting id>/`, within the company's file storage), so the founder gets them with listFiles and fileLink, no new tool. Audio and video are deleted after 30 days; transcripts and summaries stay. A file over 100 MB, or over the company's storage, is left at RealtimeKit (7 days) and the app is told. Deleting the company deletes its files (as today) and its D1 rows.
- **Transcripts** (since 12 December 2026): the platform writes out the recording itself (`meet-transcribe.ts`, Workers AI, in the cron), so nothing said before recording is transcribed or kept. RealtimeKit's `transcribe_on_end` covers the whole call whatever was recorded, so it is never on; an app's `transcribe_on_end` and `summarize_on_end` are ours. Speakers are numbered, not named: a recording is one sound track. Live captions (an app's own preset with `transcription_enabled`) are RealtimeKit's and run from the moment people join; their transcript isn't kept.
- **Notes**: a meeting made with `notes: true` gets a company document `meetings/<date>-<title>.md` (summary, then transcript; marked as outside text, so readFile wraps it), a line in `timeline.md` when the company has one, and, with `followUp: { email, name }`, a follow-up email draft in the founder's approvals (an email_reply card; nothing is sent without their approval).
- **Preview**: works like production, with its own meetings and webhooks, 3 people at most. Its notes document is marked "(preview)" and makes no email draft (preview email only reaches the founder elsewhere too).
- **Secrets**: the Worker needs `CF_REALTIME_TOKEN` (an API token with Realtime Admin on the account); the RealtimeKit app id is a plain setting (`CF_REALTIME_APP_ID`).

## Out of the box: apps/meet and skill add-meetings

- `/meet` on the company's domain (a redirect page in the website) opens the company room; a booking gets its own room (add-booking, `meet` in config.js).
- The host signs in (the founder's email, a link from the company address); guests type their name and wait in the waiting room until the host lets them in.
- Recording is off until the host turns it on, and runs only while someone else is in the call (since 19 December 2026): pressed alone it waits, with one person left it stops. While it records, everyone sees "This call is being recorded" and anyone can stop it.
- After the call: the notes document, the timeline line, the follow-up draft.

## Not now

- Phone dial-in (SIP) and livestreaming: later, with their own metering.
- More than 10 people: an admin setting per company once we see use.
- A per-company RealtimeKit app (true isolation of presets): not needed while presets are namespaced.
