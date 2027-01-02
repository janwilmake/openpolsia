// What the code has and /mcp (and /claude/mcp) don't serve yet: the one list.
// The stores review what /mcp and /claude/mcp list, so those stay as they
// were (scripts/mcp-freeze-test.ts holds them to a snapshot) until a part is
// released. /mcp/latest (mcp-paths.ts) serves the code's whole list, these
// too; the stable edition (mcp-stable.ts) takes them away everywhere else:
// out of tools/list, and a call that uses one is refused as if it weren't
// there.
//
// Texts too: a tool's description (UNRELEASED_TEXTS), the server
// instructions (UNRELEASED_INSTRUCTIONS) and a skill file's
// (UNRELEASED_SKILL_TEXTS) are served at /mcp as they were, and a view
// (UNRELEASED_VIEWS) at the address and with the HTML /mcp had.
//
// Releasing one: delete its entry (a view: the old HTML file it names too),
// then update the snapshot (OP_FREEZE_UPDATE=1 node scripts/check.mjs
// mcp-freeze) in the same PR, and have the stores' listings synced and
// reviewed where they need it.
//
// Keyed by the tool's name as tools/list has it. tool: the working tool
// behind it, when tool-surface.ts lists it under another name (moveToCompany
// is move). A field inside an input property: fields.
//
// The other way round (LATEST_UNLISTED): a listed tool /mcp keeps that the
// code replaced. /mcp/latest doesn't list it; a call to it still answers
// there, as an old name does (tool-surface.ts OLD_NAMES), for open chats.

import approvals11HTML from "./mcp-apps/approvals-11.html";
import { SETUP_PLAN_LINE } from "../platform/setup-plan";
import { CUSTOMER_DATA_LABEL, CUSTOMER_DATA_OLD_LABEL } from "../platform/subprocessors";

export interface Unreleased {
  /** The working tool, when it isn't the listed name (tool-surface.ts) */
  tool?: string;
  /** The whole tool */
  whole?: true;
  /** Its input properties not released yet */
  properties?: readonly string[];
  /** Values of an enum property not released yet (property -> values) */
  values?: Readonly<Record<string, readonly string[]>>;
  /** The working tools behind such a value (an action's, tool-surface.ts)
   *  -> the value: hidden by their own name too */
  tools?: Readonly<Record<string, string>>;
  /** Fields inside an input property ("payload.quote"), as /mcp has them:
   *  null (it hasn't it) or its schema there. A call that gives one, or a
   *  value that schema doesn't take (a list of texts with something else in
   *  it), is refused; only where the call's own arguments are these. */
  fields?: { in: Readonly<Record<string, FieldSchema | null>>; only?: Readonly<Record<string, string>> };
}
export type FieldSchema = Readonly<{ description: string; type: "array"; items: Readonly<{ type: "string" }> }>;

export const UNRELEASED: Readonly<Record<string, Unreleased>> = {
  // An EU company on the owner's choice (research/eu-region.md)
  createCompany: { properties: ["region"] },
  // A whole company into another one, by a script (mcp-move-company.ts;
  // skills/start-my-business/move-company.md)
  moveToCompany: { tool: "move", values: { kind: ["company", "payments"] } },
  // A long inbox in parts
  // ..., its search, folders and conversations (email/mail-ai.ts)
  listMail: { properties: ["skip", "query", "folder", "address", "thread", "cursor"] },
  // Who liked and reposted an X post (x-engagement.ts; #869). Released: the
  // /social page says it too (pages/capabilities.ts: X's note, "Numbers per post")
  socialMedia: { values: { action: ["engagement"] }, tools: { postEngagement: "engagement" } },
  // An email the founder reads and sends from a card in the chat (email/mail-draft.ts),
  // and the code that card sends with
  draftMail: { whole: true },
  // Folders, read or not, and what markNoReply does
  sortMail: { whole: true },
  decideApproval: { tool: "decideCard", properties: ["code"] },
  // One tool for an app hosted here: an own app as the founder, or another
  // company's app with Open Access as the company (app-call.ts)
  useApp: { whole: true },
  // The company's own Linux computer (tools/computer.ts), for now only for
  // companies of the platform's own founder
  computer: { whole: true },
  // Public pages, posts and ads of other businesses (capabilities/research),
  // for now only for companies of the platform's own founder
  research: { whole: true },
  // People's own calendars (capabilities/calendar)
  calendar: { whole: true },
  changeCalendar: { whole: true },
  // An invite link for a friend, without an email address (invite-link.ts),
  // and a Claude organisation's people in by themselves (claude-org.ts): at
  // /mcp only on the company's page, whoever it is on for (EMA_COMPANIES)
  manageTeam: { tool: "members", properties: ["several", "claudeOrganisation", "domain"], values: { action: ["inviteLink", "autoConnect", "autoConnectOff", "letBackIn"] } },
  // A post on X that answers or quotes another one (social/post-parent.ts),
  // and a thread whose posts have their own images or video
  requestApproval: {
    tool: "proposeCard",
    fields: {
      in: { "payload.replyTo": null, "payload.quote": null, "payload.thread": { description: "post: up to 10 posts after the first (a thread)", type: "array", items: { type: "string" } } },
      only: { kind: "post" }
    }
  },
  // The skill for it (UNRELEASED_SKILLS)
  readSkill: { values: { skill: ["edit-video"] } },
  // The company's setup plan (platform/setup-plan.ts; Firmkit company files:
  // plans/setup-plan.md). Its line in whoami, companyOverview and the
  // answers that finish an item, and the plan in the instructions in place
  // of the setup line, come only at /mcp/latest too (mcp.ts latest)
  updateCompany: { properties: ["setup"] },
  // A link for someone without an account to set a new secret, and its
  // cancelling (mcp-secret.ts "OPEN link")
  uploadSecretLink: { properties: ["open", "hours"] },
  // A person's own account in their companies' inboxes (social/inbox-share.ts)
  connectSocial: { properties: ["share", "shareAccount"] },
  // A phone number's name (phone/phone-name.ts)
  setupPhone: { tool: "phoneNumber", properties: ["numberName"], values: { action: ["name"] } },
  // (phoneNumber itself: setupPhone's line above)
  buyPhoneNumber: { properties: ["numberName"] },
  manageSecret: { values: { action: ["cancelLink"] }, tools: { cancelSecretLink: "cancelLink" } }
};

/** Listed at /mcp (frozen), not at /mcp/latest, where the named tool took
 *  its place; a call to it there still answers as before. Releasing the
 *  new one: delete the old one's line in tool-surface.ts and its entry
 *  here, with the snapshot update. */
export const LATEST_UNLISTED: Readonly<Record<string, string>> = {
  // useApp does what it did (an own app as the founder)
  useAppAsFounder: "useApp",
  // draftMail drafts replies too
  draftReply: "draftMail",
  // sortMail does what it did, for several at once
  markNoReply: "sortMail"
};

/** Whole skills not served at /mcp and /claude/mcp yet: not listed, not read,
 *  not in the instructions. Each also a value of readSkill's skill, above. */
export const UNRELEASED_SKILLS: readonly string[] = ["edit-video"];

/** Skill files not served at /mcp and /claude/mcp yet ("<skill>/<path>"):
 *  the recipes of what is above. No released file names them. */
export const UNRELEASED_SKILL_FILES: readonly string[] = [
  "start-my-business/move-company.md",
  // The founder's own calendars for the booking app (capabilities/calendar)
  "add-booking/template-calendar.md",
  "add-phone/template-browser.md",
  "add-phone/template-browser-page.md",
  // An AI on the phone (phone-ai.ts), off until the owner turns it on; at release also SKILL.md's edit below
  "add-phone/ai.md",
  "add-phone/template-ai.md"
];

/** A text the code has and /mcp doesn't yet: [as the code has it, as /mcp
 *  keeps it]. Plain text (quotes and newlines as they read); every place it
 *  is in goes back. "" as the second: /mcp has no such part. Each must be
 *  found where it is said to be (mcp-freeze-test.ts). */
/** A working tool's schema for the error of a call by its own name (an old
 *  chat's): without the arguments and values above, at every address */
export function releasedSchema<T extends object>(tool: string, schema: T): T {
  const properties = { ...((schema as { properties?: Record<string, { enum?: string[] }> }).properties ?? {}) };
  for (const u of Object.values(UNRELEASED))
    if (u.tool === tool) {
      for (const k of u.properties ?? []) delete properties[k];
      for (const [k, values] of Object.entries(u.values ?? {})) if (properties[k]?.enum) properties[k] = { ...properties[k], enum: properties[k].enum!.filter((v) => !values.includes(v)) };
    }
  return { ...schema, properties };
}

export type TextEdit = readonly [latest: string, released: string];

/** A listed tool's texts (its description, its inputSchema's and
 *  outputSchema's), by the name tools/list has */
export const UNRELEASED_TEXTS: Readonly<Record<string, readonly TextEdit[]>> = {
  // A daily ideas run may write a company's setup plan (setup-plan.ts, Jan 26 Dec 2026)
  dailyIdeas: [["it writes only KPI values it read (updateCompany kpis, source routine) and, when what it read shows it, a setup plan (updateCompany setup, source routine)", "it writes only KPI values it read (updateCompany kpis, source routine)"]],
  // A post's confirm link works a day (stripe-approval-link.ts POST_LINK_TTL_MS)
  decideApproval: [["the post's confirm link for the founder (one use, 24 hours)", "the post's confirm link for the founder (one use, 15 minutes)"]],
  // An invite link (manageTeam inviteLink) is withdrawn by its id
  manageTeam: [["The person's email; revoke: also an open link's id", "The person's email"]],
  // A domain takes its email and "*" along, an app its catch-all (domain-manage.ts)
  moveToCompany: [
    ['its email setup and "*" go along. app', "not while the company's email or \"*\" runs on it. app"],
    ["its own domains (also a catch-all *.example.com) move with it", "its own domains move with it"],
    // The Stripe account with every app that uses it
    [' Several apps use it: kind "payments" (name: the company) moves it with all of them at once. ', " "]
  ],
  // The skill for the computer
  readSkill: [[", edit-video. Without skill", ". Without skill"]],
  // Large files, and video with a post (social-video.ts)
  uploadFiles: [
    [" Offer it yourself when they have a file, photo or video for you, also from a phone.", ""],
    ["; a larger file goes straight to storage, up to 5 GB with a card, 100 MB without", ""]
  ],
  // Texting US numbers has a page of its own (phone/texting-page.ts), no paperwork steps;
  // a number's name (UNRELEASED.setupPhone)
  setupPhone: [
    ["assign, name: like +14155550123", "assign: like +14155550123"],
    [`\n"name" (number, numberName): Names one of the company's numbers, so everyone knows which line it is (phoneStatus and the inbox app show it; callers don't). Also to change a name.`, ""],
    [
      `"shaken", "submit", "remove": Paperwork steps: readSkill add-phone, Paperwork.\n"a2p", "campaign": Text US numbers: readSkill add-phone, Texting US numbers. Sends nothing: it gives the founder's page, what to fill in, the price and the waiting time.`,
      '"shaken", "a2p", "campaign", "submit", "remove": Paperwork steps: readSkill add-phone, Paperwork.'
    ]
  ],
  // Open links, and the page for admins too (UNRELEASED.uploadSecretLink)
  uploadSecretLink: [
    ["The founder (or another admin of the company) opens it signed in and pastes", "The founder opens it signed in (as the owner) and pastes"],
    [" open: true, only when the key can only be made by someone without an account here (else the normal link): anyone with that link sets it in a browser without signing in, a new name only, once, within hours (default 24). The founder sends it by a private channel and gets an email when it is set; manageSecret cancelLink cancels it.", ""]
  ],
  listSecrets: [[" openLinks: open links nobody used yet.", ""]],
  // The setup plan (UNRELEASED.updateCompany)
  updateCompany: [
    [", or its setup plan (setup)", ""],
    // The switch's new name (platform/subprocessors.ts CUSTOMER_DATA_LABEL). At release: the old name goes from updateCompany's answer too
    [`"${CUSTOMER_DATA_LABEL}" (the company page's card Stricter privacy)`, `"${CUSTOMER_DATA_OLD_LABEL}"`],
    ["apps don't show its files or details to people signed in (env.COMPANY)", "apps with sign-in can read its files (env.COMPANY)"]
  ],
  uploadLink: [["; the answer's largeFiles command takes files up to 5 GB with a card, 100 MB without", ""]],
  requestApproval: [
    ["On X a post can answer (replyTo) or quote another one, also a card not posted yet: it then goes out after that one. ", ""],
    [" One video per post, on every network but Reddit and Google Business Profile: up to 5 GB, uploaded and made smaller here where the network needs it.", ""],
    [". Not here yet: uploadFiles or uploadLink", ""],
    ["A post on X can cost money (costs in the answer): say it before their yes. ", ""],
    ["post: its video, a company file (MP4, MOV or WebM); tiktok and youtube need it here", "post on tiktok or youtube: a company file (MP4, MOV or WebM)"]
  ],
  // socialMedia engagement (#869)
  socialMedia: [
    [", who liked and reposted a post on X", ""],
    ["Links to share outside a post card (a bio, a newsletter, a directory, a group; a post on a network goes out with requestApproval): the live page with", "Links the founder posts by hand: the live page with"]
  ]
};

/** The server instructions (mcp.ts mcpInstructions), in every founder state */
export const UNRELEASED_INSTRUCTIONS: readonly TextEdit[] = [
  // A daily ideas run may write a company's setup plan (setup-plan.ts)
  ["you change nothing but each company's numbers and setup plan)", "you change nothing but each company's numbers)"],
  // Files the AI offers to take, and video with a post (social-video.ts)
  ["\n\nA photo, video or other file the founder has and the work needs: get it here yourself, without being asked (uploadLink with a shell; else uploadFiles, a drop zone in the chat, also on a phone). Up to 5 GB a file with a card on the account, 100 MB without.", ""],
  [" Its images or video go with it (a large video is uploaded, and made smaller where a network needs that, before it posts): never tell them to post on a network themselves when an account there can be connected.", ""],
  // socialMedia engagement (#869)
  [", and socialMedia engagement who liked and reposted an X post", ""],
  // The setup plan (UNRELEASED.updateCompany)
  ["\n\n" + SETUP_PLAN_LINE, ""]
];

/** A skill file's text ("<skill>/<path>", as skills/ has it) */
export const UNRELEASED_SKILL_TEXTS: Readonly<Record<string, readonly TextEdit[]>> = {
  "launch/legal.md": [["{; Twilio for calls and texts}{; OpenAI for AI calls}. (Each app's openpolsia.json says which:", "{; Twilio for phone calls and texts}. (Each app's openpolsia.json says which it uses:"]],
  // An AI on the phone (ai.md above); two lesser remarks made room for it
  "add-phone/SKILL.md": [
    ["written out in the caller's language. This app", "written out in the caller's language (without the text if that fails). This app"],
    [" and numberName, a short name for it: ask what the line is for", ""],
    ["says what waits.\n5. The founder wants an AI to answer or call: ai.md. Off until the owner turns it on.", "says what waits. A recording of a few seconds without words isn't emailed."]
  ],
  // People's own calendars in place of a secret address and a feed (capabilities/calendar)
  "add-booking/template.md": [
    ["  calendar: null, // true: the owner's own calendars (connected on their account page) block times and get each booking; someone else's: their email\n  // Weekly hours in the founder's time zone; a day", "  // Weekly hours in the founder's time zone; a day"]
  ],
  "add-booking/template-server.md": [
    ["if (!mayOffer(this) || !freeSlots(CONFIG,", "if (!freeSlots(CONFIG,"],
    ["const slots = !mayOffer(this) ? [] : freeSlots(CONFIG,", "const slots = freeSlots(CONFIG,"],
    ["env.RESEND_KEY is there, the founder's own calendars with config.js\n// calendar (or only busy times, from env.BUSY_ICAL_URL), and a video room\n// per booking with config.js meet (env.MEET).", "env.RESEND_KEY is there, busy times from env.BUSY_ICAL_URL, and a video\n// room per booking with config.js meet (env.MEET)."],
    ["for (const c of [\"meeting_id\", \"ref\", \"calendar_id\"])", "for (const c of [\"meeting_id\", \"ref\"])"],
    ["    await this.readBusy(true);\n    await toCalendar(this);\n    const due =", "    await this.readBusy(true);\n    const due ="],
    ["import { busyTimes, hasBusy, mayOffer, needsInvite, notRead, toCalendar } from \"./calendar.js\";\nimport { freeSlots, invite,", "import { freeSlots, parseBusy, invite,"],
    ["  // The founder's busy times (calendar.js), kept for BUSY_EVERY\n", "  // Busy times from the founder's secret iCal address, kept for BUSY_EVERY\n"],
    ["    if (!hasBusy(this.env) || (!force", "    const src = this.env.BUSY_ICAL_URL;\n    if (!src || (!force"],
    ["      const busy = await busyTimes(this, now - DAY, now + (CONFIG.daysAhead + 2) * DAY);\n", "      const res = await fetch(src.replace(/^webcal:/i, \"https:\"), { headers: { accept: \"text/calendar\" } });\n      if (!res.ok) throw new Error(\"the calendar answered \" + res.status);\n      const text = await res.text();\n      if (!text.includes(\"BEGIN:VCALENDAR\")) throw new Error(\"that address isn't an iCal feed\");\n      const busy = parseBusy(text, CONFIG.timeZone, now - DAY, now + (CONFIG.daysAhead + 2) * DAY);\n"],
    ["      this.meta(\"busy_at\", String(now - BUSY_EVERY + MIN));\n      await notRead(this, e);\n", "      console.error(\"busy times not read: \" + (e?.message || e));\n      this.meta(\"busy_at\", String(now - BUSY_EVERY + MIN));\n"],
    ["    await this.readBusy(!!CONFIG.calendar);\n    const id = newId(12);", "    await this.readBusy(false);\n    const id = newId(12);"],
    ["      await this.room(id);\n      await toCalendar(this, id);\n      await this.notify(id, \"confirmed\");", "      await this.room(id);\n      await this.notify(id, \"confirmed\");"],
    ["    else await this.room(b.id), await toCalendar(this, b.id);\n", "    else await this.room(b.id);\n"],
    ["        await toCalendar(this, id);\n        await this.notify(id, \"cancelled\");", "        await this.notify(id, \"cancelled\");"],
    ["${room ? room + \"\\n\" : \"\"}${link}`, needsInvite(this, b, kind) ? attach : null, b.email);", "${room ? room + \"\\n\" : \"\"}${link}`, attach, b.email);"]
  ],
  "add-booking/SKILL.md": [
    ["template-server.md (index.js), template-calendar.md (calendar.js) and template-lib.md (lib.js) are its six files", "template-server.md (index.js) and template-lib.md (lib.js) are its five files"],
    ["Write the six files", "Write the five files"],
    ["## The founder's own calendar\n\nOffer it: times taken in their calendars aren't offered, and each confirmed booking goes into the calendar they chose (a cancelled one leaves it). `calendar` says whether one is connected; if not, `changeCalendar` connect gives the link (Google, Outlook, Apple, Fastmail or another CalDAV server). Then in config.js `calendar: true` (the company owner's; someone else's: their email), deploy, and check /api/slots: no times at all means it couldn't be read (\"busy times not read\" in `appLogs` says why): the page offers nothing when its last look is over an hour old. In a company with more people a calendar only shares free or busy until its person turns on adding for this company: ask them, and with their yes `changeCalendar` share, level on. Without it the page works, and they add bookings from the email. A preview reads their real busy times and adds nothing. Skip the two sections below then: the feed would show each booking twice.\n\n## Busy times by a secret address\n\nWithout a connected calendar: times in it aren't offered either. It needs the calendar's secret", "## Busy times from the founder's calendar\n\nOptional: times in their own calendar aren't offered. It needs the calendar's secret"],
    ["## A feed of the bookings\n\nEvery", "## The founder's calendar\n\nEvery"]
  ],
  // A daily ideas run may write a company's setup plan (setup-plan.ts)
  "setup-routines/SKILL.md": [
    ["I only keep each company's numbers and setup plan up to date.", "I only keep each company's numbers up to date."],
    ["It only keeps each company's numbers (its KPIs) and setup plan up to date.", "It only keeps each company's numbers (its KPIs) up to date."],
    [" A company whose `setupNext` (in `dailyIdeas`) no longer fits what you read: `updateCompany` with `setup` (the whole list), `source: \"routine\"`.", ""]
  ],
  // draftMail in place of draftReply (/mcp keeps that one: LATEST_UNLISTED), its card in the chat
  "answer-email/SKILL.md": [
    ["- `draftMail` drafts an email the founder sends: a reply, a new one, or one you forward (forward). With sendAt it goes out later: after the founder's press it is planned, not sent (its status says which; they take it back in the mail app). It is a card in `listApprovals` too. To change a draft, call it again with its id. A reply goes out from", "- `draftReply` makes an email_reply card. It goes out from"],
    ["Each draft shows as a card in the chat: the founder can change it there and sends it with its Send button. You can't send it for them, so don't try `decideApproval` approve where the card shows. In a client without cards, give who it goes to, the subject and the text: on the founder's clear word for that draft, `decideApproval` (approve, with their edits as text, or reject).", "Then `listApprovals`: the founder approves (sends), edits or rejects each draft there. Without apps it lists them as text: on the founder's clear word for a card, `decideApproval` (approve, with their edits as text, or reject)."],
    ["`draftMail`", "`draftReply`"],
    // ... and sortMail in place of markNoReply; the search and the folders
    ["- To find an earlier email: `listMail` with query. Where the company's email has folders: folder lists the conversations in it, thread (the id of an email in it) gives a whole one with its files. Email in spam waits for no answer.\n", ""],
    ["Then `sortMail` as noReply. A plain", "Then `markNoReply` without saidNo. A plain"],
    ["`sortMail` as saidNo (", "`markNoReply` with saidNo true ("],
    ["`sortMail` as saidNo:", "`markNoReply` with saidNo:"],
    ["`sortMail` as noReply.", "`markNoReply`."],
    ["`sortMail`", "`markNoReply`"]
  ],
  // useApp in place of useAppAsFounder (/mcp keeps that one: LATEST_UNLISTED)
  "start-my-business/SKILL.md": [
    // manageTeam inviteLink
    [" Starting this with a friend? I'll make a link to add them.\" (`manageTeam inviteLink`) No yes", "\" No yes"],
    ["(a payment link or a checkout, test mode first).\n", "(a payment link or a checkout, test mode first). A first sale is the strongest proof that the idea works.\n"],
    ["An image (with `alt`) or a video of up to 5 GB goes with it as `media` (its path from `listFiles`).", "An image goes with it as `media` (its path from `listFiles` or the drop zone's message) and `alt`."],
    ["`useApp`", "`useAppAsFounder`"],
    // The setup plan (UNRELEASED.updateCompany; the file is at its most: a shorter sentence makes room)
    ["(real values only), then `setup` (the setup plan). Keep them current; a chat that only reads writes nothing.", "(real values only). Keep both current when something in them changes; a chat that only reads writes nothing."]
  ],
  "start-my-business/account-and-team.md": [
    // One registered elsewhere moves as a whole too (domain-manage.ts outsideDomain)
    ["A domain registered here, or with its DNS or email here, moves with", "A domain registered here (bought or moved in) moves with"],
    // A domain takes its "*" along, an app its catch-all (domain-manage.ts)
    ["and its email setup and \"*\" (no new verification; mail history stays).", "and its email setup (no new verification; mail history stays), not while \"*\" runs on it (the answer says what to do instead)."],
    // A background move takes the Stripe account along (app-move-job.ts)
    ["With the phone it moves in the call.", "With the phone or Stripe payments it moves in the call."],
    ["needs withDomains: true: they all move at the switch (a catch-all too), and", "needs withDomains: true: they all move at the switch, and"],
    ["- `manageTeam inviteLink`: \"add my friend\" without an email. For one person, or a few (`several` true, at most 10), always members; the founder sends it from the answer's share page. No question first; say what friends will see. The founder gets an email when someone joins. `revoke` with the link's id (`team` invites) withdraws it.\n", ""],
    // manageTeam autoConnect (its own description says the rest: this skill is at its size limit)
    ["- A whole Claude Team at once: `manageTeam autoConnect` (how: /docs#claude-team here).\n", ""],
    ["- Before an invite by email: not told", "- Before an invite: not told"],
    // Open secret links (UNRELEASED.uploadSecretLink); the tool's own description has what went from here to make room
    ["- `uploadSecretLink`: the founder, or another admin of the company, opens the link signed in and pastes the value.", "- `uploadSecretLink`: the founder opens the link in a browser, signed in as the company's owner, and pastes the value."],
    ["and `listSecrets` shows its new date.\n- Can only someone without an account here make the key (a colleague, a supplier)? `open: true`: anyone with that link sets it, once, without signing in (a new name only; `hours` 1 to 24). Else the normal link. The founder sends it by a private channel and checks the email they get when it's set. `manageSecret cancelLink` cancels it.\n", "and `listSecrets` shows its new date.\n"],
    ["The most specific wins (app > company > account).\n", "The same name may be on several levels: the most specific wins (app > company > account). `manageSecret move` moves or copies one to another level later.\n"],
    ["and what to paste.\n- names (up to 20)", "and what to paste. E.g. `1. Open [App Store Connect → Integrations](https://appstoreconnect.apple.com/access/integrations/api)`, `2. Click Generate API Key, role App Manager`, `3. Paste the key below`. https links only (the page shows each link's host), lists, **bold** and `code`; at most 2,000 characters.\n- names (up to 20)"]
  ],
  // (Google and Microsoft sign-in stays on with the switch: customer-data.ts)
  "start-my-business/customer-login.md": [
    ["on: not in the browser;", "on: not in the browser until Google or Microsoft has a DPA;"],
    ["`useApp`", "`useAppAsFounder`"],
    [`"${CUSTOMER_DATA_LABEL}"`, `"${CUSTOMER_DATA_OLD_LABEL}"`]
  ],
  "start-my-business/ai-in-apps.md": [
    [`With "${CUSTOMER_DATA_LABEL}" on (the company page's card Stricter privacy) its apps can use only makers that have one:`, "A company that holds customer data (its switch on the company page) can use only makers with a data processing agreement:"]
  ],
  "start-my-business/apps.md": [
    ["for chats without a shell. Offer it. With path, the one file gets that name.", "for chats without a shell. With path, the one file gets that name."],
    ["changeAppData, useApp\n", "changeAppData, useAppAsFounder\n"],
    ["- `useApp` acts as", "- `useAppAsFounder` acts as"]
  ],
  // The setup plan (UNRELEASED.updateCompany)
  "weekly-review/SKILL.md": [[" Then whoami's `setupPlan`: when the week showed the business needs something else (an item that doesn't fit, a new need, the order, a channel: first paying customers turn socials' company-later into company), write it again with `updateCompany` `setup`, the whole list, and say what changed in one line.", ""]],
  "grow/SKILL.md": [
    ["Pinterest takes one JPEG or PNG or a video (`media`) and links the website.", "Pinterest takes one JPEG or PNG (`media`) and links the website."],
    ["LinkedIn JPEG, PNG or GIF.\n- Video: one per post (`media`), not on Reddit or gbp. Not here yet: open `uploadFiles` (social.md).", "LinkedIn JPEG, PNG or GIF; no video there. An X account connected before images says to connect X again."],
    ["also `sortMail` as saidNo.", "also `markNoReply` with saidNo true."],
    ["`useApp`", "`useAppAsFounder`"]],
  "grow/pipeline.md": [
    ["you act on it with `useApp` (For Claude).", "you act on it with `useAppAsFounder` (For Claude)."],
    ["(For Claude: `useApp` with the preview's address, as deployApp gives it)", "(For Claude: `useAppAsFounder` env preview)"],
    ["with `useApp` app \"pipeline/<route>\" (the preview's address with the route to test),", "with `useAppAsFounder` app \"pipeline\" (env \"preview\" to test),"]
  ],
  "grow/pipeline-api.md": [["// JSON routes (useApp):", "// JSON routes (useAppAsFounder):"]],
  "compliance-pack/SKILL.md": [
    ["Then only providers with a DPA get its data (except sign-in with Google or Microsoft in its apps, and payments; phone stays off, and in a company that had it on earlier, email and that sign-in wait for the owner's yes)", "Then only providers with a signed DPA get its data"],
    ["but not in the browser (", "but not in the browser until Google or Microsoft has a DPA ("],
    ["`useApp`", "`useAppAsFounder`"],
    // The switch's new name, in the card Stricter privacy (platform/subprocessors.ts)
    [`"${CUSTOMER_DATA_LABEL}" (\`updateCompany\` with \`customerData\`, the owner or an admin; also on the company's page, under Stricter privacy)`, `"${CUSTOMER_DATA_OLD_LABEL}" (\`updateCompany\` with \`customerData\`, the owner or an admin; also on the company's page)`],
    // Git repos of EU companies in the EU (git/repo-store.ts)
    ["an EU company's Git repos are stored there too, older ones once they have been moved (a push or a clone can be received at any Cloudflare data centre first; repos not moved yet, and old copies of moved ones until they are deleted, are outside it); other companies' Git repos have no region;", "Git repos are not EU-only;"],
    ["from 22 December 2026, or in the EU at its owner's request;", "from 22 December 2026;"],
    // The owner's block of AI and phone outside the EU (platform/outside-eu.ts)
    [" in an EU company, AI models and phone may process or keep data outside the EU, unless its owner blocks them, or hasn't allowed them yet in an older one (`whoami` says which; services apps use through the company's own keys aren't blocked);", ""]
  ],
  "launch/payments.md": [
    ["- `useApp` with another company's open app's address: as this company (owner or admin); a 402 has a `buy` link for the founder, and an Agents buying link when its payer hasn't allowed it (after their yes, call again). What you send reaches that company at once, also to ask a price: before a name or address, get the founder's OK.\n", ""],
    // Orders in Open Access (app-open-gate.ts), only by useApp
    [
      "- An order: something with its own exact price (a shirt, a booking) a person approves. Only for `useApp` on the live app, with live payments:\n  1. Asked without `Firmkit-Order`, check the request, work out the price and answer 402 with `X-Order-Price: <cents>` (whole, in your Stripe account's currency: 50 to 10000 in EUR, 60 to 12000 in USD; shipping and tax included) and JSON `{\"order\": \"<what they get, one line, at most 300 characters>\"}`. A quote is free; do and keep nothing yet. The body: at most 4,000 characters, all shown to the buyer (never ask for secrets). Personal data only in the body (the path is logged); give a price without it too.\n  2. After their yes in the chat (\"Confirm in the chat\" on, a saved card) their card is charged on your Stripe, and the same method, path and body come again with `Firmkit-Order: fkor_...` and `Firmkit-Order-Price: <cents>`. Visitors can't send these. Work out the price again: another one is a 409.\n  3. Save the order under its `Firmkit-Order` first (same id: same order), place it, answer 2xx within 25 seconds with what the buyer needs (number, delivery). Any other answer means not placed: the buyer is refunded in full, so never fail after placing it. `X-Price` doesn't count here. No answer: the money is held and you get an email; refund it in Stripe, or set its metadata to order = placed.\n  Returns and later refunds are yours (stripeWrite).\n",
      ""
    ],
    // Agents buying: one mandate per payer (agent-mandate.ts), no switch per company
    [
      "- Other companies' agents top up alone when the person who pays for that company allowed Agents buying (a box when they save a card, or on their account page: the link in useApp's 402; one monthly most, €20 by default, across their companies). An app whose single call can cost more than one top-up is never paid this way: use an order.\n",
      "- Other companies' agents top up alone if the owner turns on Agents buying. An app whose single call can cost more than one top-up is never paid this way.\n"
    ]
  ],
  // socialMedia engagement (#869)
  "grow/social.md": [
    // Socials per channel (social-channels.ts; the setup plan's socials channels)
    ["- Which kind each channel needs is the setup plan's choice (socials' `channels` in `setupPlan`): `personal`, `company-later` (personal for now) or `company` (only the company's own counts). Connect that kind (`personal` true or false). Once there are paying customers or ads, make company-later company (`updateCompany setup`). Never make an account for the founder: walk them through the line's Next, then give the link.\n", ""],
    ["Each fits the network's length. On X each can have its own images or video: {\"text\", \"media\", \"alt\"} in place of the text (such a card goes only to X). When one fails, approving again posts only the rest.", "Each fits the network's length."],
    ["- `replyTo` (X only): the post it answers, by link or id. X lets apps answer only posts that mention the account or quote it. Its own older posts can be tried: X may refuse, then nothing is posted. Any other: quote it.\n- `quote` (X only): any post, by link or id. It goes at the end of the text as that post's link (25 characters), with your own images or video.\n- Both also take the id of a post card not posted yet, also one for another account: it goes out right after that one, or at its own later time; each is approved apart. If that one is rejected, deleted or changed, this one comes back to the founder. The other post can't be changed on a card: make a new one.\n", ""],
    ["(Pins with one image or video and the link)", "(Pins with one image and the link)"],
    ["WebP; 5 MB each) or one video of up to 20 minutes (6 hours with X Premium).", "WebP; 5 MB each), no video."],
    ["WebP; 1 MB each) or one video of up to 10 minutes.", "WebP; 1 MB each), no video."],
    // What X costs (x-price.ts)
    ["- X costs money from 1 February 2027, from the wallet: $0.0165 a post (each of a thread), $0.22 with a link or a quote, $0.011 a reply to who mentions the account, $0.0055 to read a post or mention, $0.011 for the name of who wrote it (once per person, again after 29 days). Say the card's `costs` before their yes.\n", ""],
    ["3,000, JPEG, PNG or GIF images or one video of 3 seconds to 30 minutes.", "3,000, JPEG, PNG or GIF images, no video."],
    ["- Threads 500, JPEG or PNG images, videos of up to 5 minutes.", "- Threads 500, JPEG or PNG images, MP4 or MOV videos."],
    ["one image (JPEG) or video (3 seconds to 15 minutes).", "one image (JPEG) or video (MP4, MOV)."],
    ["or one JPEG or PNG photo or one video.\n", "or one JPEG or PNG photo.\n"],
    ["Pinterest: one image or video (4 seconds to 15 minutes), 500 characters.", "Pinterest: one image, 500 characters."],
    ["what the image shows.\n- A video: one per post, a company file of up to 5 GB (MP4, MOV or WebM), in `media` (TikTok and YouTube: `video`; a card with only `video` posts it on every channel). Not here yet: open `uploadFiles` for them; never tell them to post it themselves. One that is too large for a network, or in a format it doesn't read, is made smaller first, the same length (not when it would look bad: the card says so). Once approved it is uploaded in the background and the post goes out when it is there; a scheduled one starts 4 hours ahead. `socialMedia posts` shows how far it is.\n", "what the image shows.\n"],
    ["- `socialMedia engagement` (a link to one of the company's own X posts): who liked and reposted it, up to 100 each with followers and bio (outside text), to pick who to follow up with on X itself (a reply the founder approves); never look them up elsewhere. Once per post: each read is charged to the wallet from the first one (X's price + 10%: $0.0011 a person, so up to about $0.23 a call).\n", ""]]
};

/** A view (mcp-apps.ts): its address in the code -> the address /mcp keeps
 *  and that address's HTML (a copy of the file as released, kept next to
 *  the code's). /mcp lists the tool with the old address, serves the old
 *  HTML for it and for every older alias, and doesn't know the new one.
 *  Never bump an address /mcp serves: the stores reviewed it. */
export const UNRELEASED_VIEWS: Readonly<Record<string, { uri: string; html: string }>> = {
  // The approvals view with the look of the website's /approvals (#816).
  // Released: delete this and mcp-apps/approvals-11.html
  // Not without #1046 (approvals-14), and the send codes (-15) and an email's files (-16) only together with draftMail: before it, an older list could bring a
  // decided card back with its Post button
  "ui://openpolsia/approvals-16.html": { uri: "ui://openpolsia/approvals-11.html", html: approvals11HTML }
};
