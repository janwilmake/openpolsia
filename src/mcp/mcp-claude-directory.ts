// Claude's connector directory, at its own address /claude/mcp (Jan's
// decision, 19 Dec 2026): a smaller edition to be listed with first, parts
// added back one by one after the listing. Its automatic review refused
// /mcp three times for "acts on a platform through a personal session": the
// social accounts and posts. So this address has none of that: no social
// account, post, comment or DM, and no WhatsApp; nor ads, nor working in an
// app as the founder (useAppAsFounder). Websites, apps, domains, email,
// Stripe, files, the team, the phone and approving in the chat are all here.
// By address, not by client: whoever connected at /mcp keeps everything
// (Postiz does the same: /mcp-oauth-claude).
//
// Adding a part back: take it out of the lists below, deploy, then "Sync from
// server" in the portal and have the listing's change reviewed. Order (Jan):
// posts to accounts already connected, then a link to connect one, then
// comments and DMs.
import type { McpCallAnswer } from "./mcp-tools";
import type { Edition, EditionTool } from "./editions";

/** The listed tools this edition has none of (tool-surface.ts) */
export const DIRECTORY_LISTED_OUT = ["connectSocial", "socialMedia", "socialInbox", "replySocial", "changePost", "connectUnipile", "useAppAsFounder", "useApp", "adsStatus", "adCampaign", "adBalance", "research", "calendar", "changeCalendar"] as const;

/** The working tools behind them, also under their old names: a chat or a
 *  skill that still calls one gets the refusal */
export const DIRECTORY_HIDDEN_TOOLS = [
  "connectSocial", "socialAccountsApp", "pickSocialAccount", "inviteSocial", "socialLink", "disconnectSocial", "connectUnipile",
  "socialMedia", "listSocialAccounts", "listPosts", "postEngagement", "shareLinks", "socialInbox", "replySocial", "changePost", "reschedulePost", "deletePost",
  // The founder's posting rule (decideApproval postingRule)
  "postRule",
  "ads", "adsStatus", "adCampaign", "adBalance",
  "callApp", "useAppAsFounder", "useApp",
  // Reads the same networks (and isn't released: unreleased.ts)
  "research",
  // Not released either, and its page can ask for an app password
  "calendar", "changeCalendar"
];
const SOCIAL_TOOLS = DIRECTORY_HIDDEN_TOOLS.slice(0, DIRECTORY_HIDDEN_TOOLS.indexOf("ads"));
const APP_TOOLS = ["callApp", "useAppAsFounder", "useApp"];

const is = (v: unknown, ...of: string[]) => typeof v === "string" && of.includes(v.trim());

export function directoryHides(tool: string, args: Record<string, unknown> = {}): boolean {
  if (DIRECTORY_HIDDEN_TOOLS.includes(tool) || tool === "connectionToken") return true;
  if (tool === "proposeCard" || tool === "requestApproval") return is(args.kind, "post");
  if (tool === "phone") return is(args.action, "whatsapp", "templates", "template", "whatsappRegister", "whatsappOff");
  return false;
}

export function directoryRefusal(origin: string, tool = ""): string {
  const site = `The founder can do it on the website: ${origin}/dashboard.`;
  if (APP_TOOLS.includes(tool)) return "Not in this version: working in an app as the founder. They can do it in the app itself, signed in.";
  if (tool === "research") return "Not in this version: research on other businesses' pages.";
  if (tool === "calendar" || tool === "changeCalendar") return `Not in this version: calendars. ${site}`;
  if (tool === "phone") return `Not in this version: WhatsApp. ${site}`;
  if (tool === "connectionToken") return `Not in this version: an API token (it would be for the whole of ${origin}/mcp). ${site}`;
  if (tool === "decideCard") return `Not decided here: posts, social messages and ads aren't in this version. ${site}`;
  if (SOCIAL_TOOLS.includes(tool) || tool === "proposeCard" || tool === "requestApproval") return `Not in this version: social accounts and posts. Write the text in the chat; the founder posts it themselves. ${site}`;
  return `Not in this version: ads. ${site}`;
}

/** The cards it has, by name: a new kind of card, or of what approving one
 *  does, isn't here until it is added (editions-test.ts finds each in src/) */
export const DIRECTORY_CARD_KINDS = ["email_reply", "newsletter", "decision", "other"];
export const DIRECTORY_CARD_ACTIONS = [
  "newsletter_send", "repo_clone_link", "restore_app_db", "allow_script_without_undo", "add_secret",
  "stripe_live_request", "stripe_onboard", "stripe_branding_live", "stripe_app_rule", "stripe_owner_account", "stripe_shared_link"
];

// ---------- The listed tools' texts ----------

type TextEdit = [from: string | RegExp, to: string];
/** Each must be found in the tool's texts (editions-test.ts): a changed text
 *  can't leave one behind unseen */
export const DIRECTORY_TEXTS: Record<string, TextEdit[]> = {
  // The setup plan's menu without posts and ads (setup-plan.ts POSTS_ITEMS; /mcp/latest only)
  // ... and socials' channels (social-channels.ts)
  updateCompany: [
    [/"(?:socials|whatsapp|ads)",/g, ""],
    [/,"channels":\{"description":"socials only[^"]*","type":"array","items":\{"type":"object","properties":\{[\s\S]*?\},"required":\["channel","need"\],"additionalProperties":false\}\}/, ""]
  ],
  readSkill: [[" run-ads,", ""]],
  requestApproval: [
    [": a post to publish, an offer", ": an offer"],
    [/ A post is never posted by this call[\s\S]*?readSkill grow, social\.md\./, ""],
    ["post, email_reply, decision or other", "email_reply, decision or other"]
  ],
  listApprovals: [
    ["email reply drafts, posts, decisions", "email reply drafts, decisions"],
    ["email_reply, post, decision or other", "email_reply, decision or other"],
    ['\\"Live Stripe\\", \\"Post\\", ...', '\\"Live Stripe\\", ...']
  ],
  decideApproval: [
    [", stop an app from moving live money on its own, or ask for or stop the founder's posting rule (you approving your own posts)", ", or stop an app from moving live money on its own"],
    [/ A post: posts it only when[\s\S]*?their click posts it\./, ""],
    ["A live Stripe request or an ad campaign only gets", "A live Stripe request only gets"],
    ["A live Stripe rule, a posting rule, and a handover", "A live Stripe rule, and a handover"],
    ["can email customers, post publicly or move real money", "can email customers or move real money"],
    [/ A post: show the founder the text[^"]*?never assumed\./, ""]
  ],
  manageTeam: [
    ["their social accounts stop there", "accounts they connected stop there"],
    ["settings, domains, social accounts, cards", "settings, domains, cards"]
  ],
  phoneStatus: [["are for sale, which documents a country asks for, and its WhatsApp Business number and templates", "are for sale, and which documents a country asks for"]],
  setupPhone: [[", file the paperwork a number needs, and make WhatsApp message templates", ", and file the paperwork a number needs"]],
  buyPhoneNumber: [["give one back, take WhatsApp off it, or close", "give one back, or close"], ["close, whatsappOff: true", "close: true"]]
};

/** A field for posts: its description starts with it ("post: the exact text",
 *  "A post card: the networks ..."), so a new one goes too */
const POST_FIELD = /^(?:an? )?post(?::| on | card)|^TikTok: |^YouTube: |^Reddit: |posting rule|^Per network the company posted/i;
const POST_FIELDS: Record<string, string[]> = { decideApproval: ["timeZone"] };

function withoutPostFields(schema: any, also: string[] = []): any {
  if (Array.isArray(schema)) return schema.map((s) => withoutPostFields(s, also));
  if (!schema || typeof schema !== "object") return schema;
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(schema)) out[k] = k === "properties" ? v : withoutPostFields(v, also);
  if (schema.properties) {
    const kept = Object.entries(schema.properties as Record<string, any>).filter(([k, p]) => !also.includes(k) && !(typeof p?.description === "string" && POST_FIELD.test(p.description)));
    out.properties = Object.fromEntries(kept.map(([k, p]) => [k, withoutPostFields(p, also)]));
    if (Array.isArray(schema.required)) out.required = schema.required.filter((k: string) => Object.hasOwn(out.properties, k));
  }
  return out;
}

const FIELDS_OUT = ["requestApproval", "decideApproval", "listApprovals", "companyOverview"];

export function forDirectory<T extends EditionTool>(tool: T): T {
  const texts = Object.hasOwn(DIRECTORY_TEXTS, tool.name) ? DIRECTORY_TEXTS[tool.name] : null;
  let t: T = tool;
  if (FIELDS_OUT.includes(tool.name)) {
    const also = POST_FIELDS[tool.name];
    t = { ...t, ...(t.inputSchema ? { inputSchema: withoutPostFields(t.inputSchema, also) } : {}), ...(t.outputSchema ? { outputSchema: withoutPostFields(t.outputSchema, also) } : {}) };
  }
  if (tool.name === "requestApproval") {
    const p = t.inputSchema.properties;
    t = { ...t, inputSchema: { ...t.inputSchema, properties: { ...p, kind: { ...p.kind, enum: p.kind.enum.filter((k: string) => k !== "post") } } } };
  }
  if (tool.name === "readSkill") {
    const p = t.inputSchema.properties;
    t = { ...t, inputSchema: { ...t.inputSchema, properties: { ...p, skill: { ...p.skill, enum: p.skill.enum.filter((s: string) => !DIRECTORY_HIDDEN_SKILLS.includes(s)) } } } };
  }
  if (!texts) return t;
  // Over all its texts at once, as JSON: a text edit never adds a quote
  const edited = texts.reduce((s, [from, to]) => s.replace(from as string, () => to), JSON.stringify({ description: t.description, inputSchema: t.inputSchema, outputSchema: t.outputSchema }));
  return { ...t, ...JSON.parse(edited) };
}

// ---------- The skills ----------

export const DIRECTORY_HIDDEN_SKILLS = ["run-ads"];

/** Files about what isn't here */
const FILES_OUT = ["grow/social.md"];

const FIRST_POST = `## The first post

Good on day one, also before there is a website. Not for a business that is someone else's (a client's): skip it. This version has no social accounts: you write the post, the founder posts it.

1. Write it from what you know (their words, the interview, their page): 2 to 5 short sentences as they'd say it, one idea, nothing invented, no wall of hashtags. A business: what they do, for whom, one true detail, its link. An idea: what they're starting and for whom, and a question ("Who wants to try it?"); with the page's link once it is live.
2. Show it whole in the chat, ready to copy. The website's link gets ?ref=<where they post it>, so \`getAnalytics\` shows what it brought.
`;
const POSTING = `## Posting

This version has no social accounts: you write the post, the founder posts it. One idea per post, plain words, nothing invented, no wall of hashtags; show it whole in the chat, ready to copy, with the website's link tagged ?ref=<where they post it> (\`getAnalytics\` shows what each brought). Never say you posted.
`;
/** Sections about it, by file and heading: what is there instead */
export const DIRECTORY_SECTIONS: Record<string, Record<string, string>> = {
  "start-my-business/SKILL.md": { "The first post": FIRST_POST },
  // (no share links here, so no messages step: founder-step.ts DM_STEPS)
  "grow/SKILL.md": { Posting: POSTING, "Messages to people you know": "" },
  "add-phone/SKILL.md": { WhatsApp: "" }
};
/** Sentences about it in the other files, rewritten; each must be found
 *  (editions-test.ts). What nobody rewrote yet is cut by withoutNamed */
export const DIRECTORY_SKILL_TEXTS: Record<string, [from: string, to: string][]> = {
  "start-my-business/SKILL.md": [
    ["a phone number, ads, emails)", "a phone number, emails)"],
    [" Ads come from the same balance (the ad budget + 10%): add that to the amount and say both.", ""],
    ["with the page's link, as a card (`requestApproval` kind post). The founder's approval posts it from the connected accounts (`connectSocial`), its link tagged per network (?ref=linkedin); a channel without an account: offer `connectSocial`; never say you posted before the card's result has the link. An image goes with it as `media` (its path from `listFiles` or the drop zone's message) and `alt`.", "with the page's link, tagged per network (?ref=linkedin), ready to copy: the founder posts it. Never say you posted."],
    ["`useAppAsFounder` does those actions as the founder (signed in, the app's own rules apply), `queryAppDb` reads;", "the founder does those actions in the app, signed in; `queryAppDb` reads;"]
  ],
  "start-my-business/customer-login.md": [
    ["Sign in with Google or Microsoft to use company data in apps (or `useAppAsFounder`), for 12 hours;", "Sign in with Google or Microsoft to use company data in apps, for 12 hours;"],
    ["until Google or Microsoft has a DPA; `useAppAsFounder` still works.", "until Google or Microsoft has a DPA."],
    ["- `useAppAsFounder` (you, as the founder) comes in signed in: handleAuth checks it and `allowed`, and getUser returns the founder with via \"agent\" and their own team role, also for a POST. Call", "- Call"],
    ["ask them to sign in once; `useAppAsFounder` shows what getUser gives the founder (team \"owner\").", "ask them to sign in once."]
  ],
  "start-my-business/apps.md": [
    ["## Data: queryAppDb, changeAppData, useAppAsFounder", "## Data: queryAppDb, changeAppData"],
    ["- `useAppAsFounder` acts as the person this connection belongs to, as someone on the app's team does. The app's allowed() refuses someone not on its team. Routes: the recipe's \"For Claude\" section (e.g. POST /api/events); read data with `queryAppDb`.", "- What the app's team does in it, the founder does there, signed in (the app's allowed() refuses someone not on its team); read data with `queryAppDb`."]
  ],
  "start-my-business/account-and-team.md": [["(phone, domain renewal, live payments, ads)", "(phone, domain renewal, live payments)"]],
  "start-my-business/for-someone-else.md": [["(apps with code, phone, ads, email on its domain)", "(apps with code, phone, email on its domain)"], [", or `buyDomain` to buy one), their social accounts (`connectSocial`).", ", or `buyDomain` to buy one)."]],
  "grow/SKILL.md": [
    ["Under 10 visitors and no sign-up: first the messages to people the founder knows (below).\n\n", ""],
    [" A post goes out only when the founder approves its card (or you approve it under their posting rule): never say you posted before the card's result has its link.", " You write posts, the founder posts them: never say you posted."],
    ["(https://<website>/?ref=linkedin): `socialMedia shareLinks` makes them, with the post filled in.", "(https://<website>/?ref=linkedin)."],
    ["`useAppAsFounder` acts there as the founder, `queryAppDb` reads;", "the founder does those actions in the app, signed in; `queryAppDb` reads;"],
    ["a post with the exact text (kind post), outreach drafts", "a post with the exact text, for the founder to post (kind decision), outreach drafts"]
  ],
  "grow/pipeline.md": [
    ["signs in (`team`); you act on it with `useAppAsFounder` (For Claude).", "signs in (`team`)."],
    ["3. File one test event on the preview (For Claude: `useAppAsFounder` env preview) and check it:", "3. Let the founder add one test lead on the preview, signed in, and check it:"],
    ["You act on the pipeline as the founder with `useAppAsFounder` app \"pipeline\" (env \"preview\" to test), JSON bodies; read with", "The founder and their team work in the pipeline, signed in; you read with"]
  ],
  "launch/SKILL.md": [
    ["Or a launch post: a card with the exact text and the link (`requestApproval` kind post). The founder's approval posts it from their connected accounts, with ?ref=<network> on the link (how: the grow skill, Posting).", "Or a launch post: the exact text with the link (?ref=<network>), ready to copy; the founder posts it."],
    [" `socialMedia shareLinks` gives the links, tagged per channel.", ""]
  ],
  "launch/local-orders.md": [[" (The company's number can be its WhatsApp number here: the add-phone skill. Then those messages come to the company.)", ""]],
  "launch/launch-day.md": [
    ["the founder posts from their own accounts: by the share links, or by approving a post card (`requestApproval` kind post) that posts from the accounts they connected (`connectSocial`; the grow skill, Posting).", "the founder posts from their own accounts."],
    ["`socialMedia shareLinks` gives, per channel, the live address tagged ?ref=<channel> (getAnalytics counts each as a source) and, where the network has one, a link that opens the post filled in. Pass the post as text, without the link (it is added). One call per post; channels as they", "Give each channel the live address tagged ?ref=<channel> (getAnalytics counts each as a source). Channels as they"],
    [", each from `socialMedia shareLinks`.", ", each with its own tagged link."]
  ],
  "launch/payments.md": [[", makes a clone link, posts a post (only under the founder's posting rule; otherwise the post's confirm link for them). text is a card's editable text (an email reply's body, a post's text, a decision's note)", ", makes a clone link. text is a card's editable text (an email reply's body, a decision's note)"], ["Approving can email customers, post publicly or move real money", "Approving can email customers or move real money"]],
  "client-work/monthly.md": [["(`getAnalytics`, `socialMedia posts`, `stripeStatus`, `queryAppDb`)", "(`getAnalytics`, `stripeStatus`, `queryAppDb`)"], [" socialMedia posts (what went out in the last 30 days, with its numbers);", ""]],
  "compliance-pack/SKILL.md": [[" has a DPA (`useAppAsFounder` still works).", " has a DPA."], ["`team` (how many people have access), `socialMedia accounts` and `listSecrets`", "`team` (how many people have access) and `listSecrets`"]]
};

/** What a served text may not name: the hidden tools, and a card that posts */
export const DIRECTORY_NAMES = /\b(?:connectSocial|socialAccountsApp|socialMedia|socialInbox|replySocial|changePost|connectUnipile|useAppAsFounder|useApp|adsStatus|adCampaign|adBalance|run-ads)\b|\bkind post\b|\bpost cards?\b|\bposting rule\b|\bsocial\.md\b|\b(?:phoneStatus|setupPhone) (?:whatsapp|templates?)\b|\bcloseWhatsApp\b/;

/** A section (a heading to the next of its level) replaced */
function withSection(text: string, heading: string, by: string): string {
  const lines = text.split("\n");
  const from = lines.findIndex((l) => /^#+ /.test(l) && l.replace(/^#+ /, "") === heading);
  if (from < 0) return text;
  const level = lines[from].match(/^#+/)![0].length;
  const next = lines.findIndex((l, i) => i > from && /^#+ /.test(l) && l.match(/^#+/)![0].length <= level);
  return [...lines.slice(0, from), ...(by ? [...by.trimEnd().split("\n"), ""] : []), ...(next < 0 ? [] : lines.slice(next))].join("\n");
}

/** A safety net for a skill changed later: outside code, the sentences that
 *  name what isn't here are left out; a line with nothing else goes whole */
function withoutNamed(text: string): string {
  let code = false;
  const out: string[] = [];
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) code = !code;
    if (code || !DIRECTORY_NAMES.test(line)) {
      out.push(line);
      continue;
    }
    const start = line.match(/^\s*(?:[-*] |\d+\. )?(?:\*\*[^*]+\*\* ?)?/)![0];
    const kept = line.slice(start.length).split(/(?<=[.!?:;]["')]?) (?=[A-Z"`(*])/).filter((s) => !DIRECTORY_NAMES.test(s));
    if (kept.length) out.push(start + kept.join(" "));
  }
  return out.join("\n");
}

export function directorySkillFile(skill: string, path: string, text: string): string | null {
  const file = `${skill}/${path}`;
  if (DIRECTORY_HIDDEN_SKILLS.includes(skill) || FILES_OUT.includes(file)) return null;
  const sections = Object.entries(DIRECTORY_SECTIONS[file] ?? {}).reduce((t, [heading, by]) => withSection(t, heading, by), text);
  const edited = (DIRECTORY_SKILL_TEXTS[file] ?? []).reduce((t, [from, to]) => t.replace(from, () => to), sections);
  return path.endsWith(".md") ? withoutNamed(edited) : edited;
}

// ---------- The answers ----------

const ANSWER_NAMES = /\b(?:connectSocial|socialMedia|socialInbox|replySocial|changePost|useAppAsFounder|useApp|adsStatus|adCampaign|adBalance)\b/g;

/** Our own lines in answers on what needs a card: exactly these, so nothing
 *  a founder wrote changes (editions-test.ts finds each in src/) */
export const DIRECTORY_ANSWER_TEXTS: readonly string[] = [
  "Worker apps, phone, ads and email on an own domain",
  "(site, apps, phone number, ads, emails)",
  "a phone number, ads, buying a domain",
  "a phone number, ads and more email"
];
export const withoutAds = (text: string): string => DIRECTORY_ANSWER_TEXTS.reduce((t, line) => t.replaceAll(line, line.replace(", ads", "")), text);
function answerWithoutAds<T extends McpCallAnswer>(answer: T): T {
  if ("unknownTool" in answer || !answer.content.some((c) => c.type === "text" && withoutAds(c.text) !== c.text)) return answer;
  return { ...answer, content: answer.content.map((c) => (c.type === "text" ? { ...c, text: withoutAds(c.text) } : c)) };
}

export const CLAUDE_DIRECTORY_EDITION: Edition = {
  id: "claude-directory",
  hiddenTools: DIRECTORY_HIDDEN_TOOLS,
  hides: directoryHides,
  refusal: directoryRefusal,
  hiddenCard: (card) => !DIRECTORY_CARD_KINDS.includes(card.kind) || (card.action !== null && !DIRECTORY_CARD_ACTIONS.includes(card.action)),
  forTool: forDirectory,
  hiddenSkills: DIRECTORY_HIDDEN_SKILLS,
  skillFile: directorySkillFile,
  noted: (given, origin) => {
    const answer = answerWithoutAds(given);
    if ("unknownTool" in answer || (answer.isError && answer.content.some((c) => c.type === "text" && /^Not (?:in this version|decided here)/.test(c.text)))) return answer;
    const named = [...new Set(answer.content.flatMap((c) => (c.type === "text" ? (c.text.match(ANSWER_NAMES) ?? []) : [])))];
    if (!named.length) return answer;
    return { ...answer, content: [...answer.content, { type: "text", text: `Not in this version: ${named.join(", ")}. The founder does that on the website: ${origin}/dashboard.` }] };
  },
  lacks: ["posts", "ads"]
};
