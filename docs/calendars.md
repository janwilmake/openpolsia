# Calendars: Google's verification and Microsoft's app

People connect their own calendars to their own Firmkit account (`src/capabilities/calendar/`): Google, Microsoft (Outlook), and Apple, Fastmail and others over CalDAV. Each kind opens by itself: `CALENDARS_OPEN` is a list of `google`, `microsoft`, `caldav` (empty: nobody sees calendars). `CALENDAR_TEST_USERS` (user ids) get every kind that has its keys, before it opens.

| Kind | Needs | Wait |
|---|---|---|
| Apple, Fastmail, other CalDAV | Nothing: the person's own app password | None |
| Microsoft | An app registration (below) | None for outlook.com; a work account's admin may have to allow it |
| Google | A Google Cloud project of its own, and verification of two sensitive scopes (below) | Google says up to 10 days; before it: a warning, and at most 100 people |

Migration 0227 first. After a kind opens: connect one real calendar, add, move and cancel one appointment in it.

## Jan only

1. Make the project (Google) and the registration (Microsoft), and accept their terms.
2. Put the four secrets on prod: `CALENDAR_GOOGLE_CLIENT_ID`, `CALENDAR_GOOGLE_CLIENT_SECRET`, `CALENDAR_MICROSOFT_CLIENT_ID`, `CALENDAR_MICROSOFT_CLIENT_SECRET`.
3. Record the demo video, upload it unlisted, and submit at Google.

## Google

**A project of its own**, not the one of sign-in or YouTube: a change to a consent screen under review starts that review again, and a refusal here mustn't touch sign-in.

1. console.cloud.google.com → New project "Firmkit Calendars". APIs & Services → Library → **Google Calendar API** → Enable.
2. Google Auth Platform → Branding: name Firmkit, home page `https://firmkit.ai`, privacy `https://firmkit.ai/privacy`, terms `https://firmkit.ai/terms`, logo `public/logo-512.png`, authorized domains `firmkit.ai`, `firmkit.cc`, `openpolsia.com` (each verified in Search Console by an owner of the project).
3. Audience: External, **In production** (in "Testing" a sign-in ends after 7 days).
4. Clients → Web application, redirect addresses: `https://firmkit.ai/connect/calendar/google/callback`, the same on `firmkit.cc` and `openpolsia.com`.
5. Data access → the two scopes, with this text:

> Firmkit helps people run a small business from their AI assistant. A person connects their own Google Calendar to their own account, so their assistant and their booking page can plan around it.
>
> calendar.events: reads the person's appointments when they, a company they share it with or its booking page needs free times, and adds, moves or cancels appointments they ask for or that visitors book. calendar.events.readonly can't add a booking; calendar.events.owned leaves out calendars others share with them.
>
> calendar.calendarlist.readonly: the names of their calendars, so the person can switch each one on or off and choose where new appointments go. calendar.events can't list them.
>
> Appointments are read when needed and not stored. Other people see only free or busy unless the person shares more; an app never gets details. Tokens are encrypted, and revoked and deleted on disconnect.

6. Verification Center → Submit, with the video. The privacy page needs Google's Limited Use sentence for calendars first.

**Demo video** (2 minutes, unlisted, English)

| # | Do | Caption |
|---|---|---|
| 1 | firmkit.ai, then the account page → Calendars → Connect → Google | "A person connects their own Google Calendar to their own account." |
| 2 | Google's consent screen: zoom on the address (`client_id=`) and both scopes. Continue | "calendar.events and calendar.calendarlist.readonly." |
| 3 | The account page: switch one calendar off; choose where new ones go | "calendarlist.readonly: the names, for these switches." |
| 4 | In the assistant: "When am I free on Tuesday?" then "Add a call with Kim at 10" | "calendar.events: reads free times, adds the appointment they asked for." |
| 5 | Google Calendar: the appointment. Then "Cancel it" | "Only what the person asks for is changed." |
| 6 | The account page → Disconnect; myaccount.google.com/permissions | "Disconnecting revokes the access and deletes the tokens." |

## Microsoft

1. entra.microsoft.com → App registrations → New: "Firmkit", accounts in any organizational directory **and personal Microsoft accounts**.
2. Web redirect addresses: `https://firmkit.ai/connect/calendar/microsoft/callback`, the same on `firmkit.cc` and `openpolsia.com`.
3. API permissions → Microsoft Graph, delegated: `offline_access`, `User.Read`, `Calendars.ReadWrite`. No admin consent for ourselves.
4. Certificates & secrets → a client secret of 24 months: note the day it ends, every connected Outlook calendar stops with it.
5. Branding: home page, terms and privacy as above. Later: publisher verification (a Microsoft partner account), so the consent screen doesn't say "unverified" and more organizations allow it.

Many organizations only let an admin allow calendar access: the page says so when Microsoft refuses.
