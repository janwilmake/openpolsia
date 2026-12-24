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
// is move). Top-level input properties only.
//
// The other way round (LATEST_UNLISTED): a listed tool /mcp keeps that the
// code replaced. /mcp/latest doesn't list it; a call to it still answers
// there, as an old name does (tool-surface.ts OLD_NAMES), for open chats.

import approvals11HTML from "./mcp-apps/approvals-11.html";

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
}

export const UNRELEASED: Readonly<Record<string, Unreleased>> = {
  // An EU company on the owner's choice (research/eu-region.md)
  createCompany: { properties: ["region"] },
  // A whole company into another one, by a script (mcp-move-company.ts;
  // skills/start-my-business/move-company.md)
  moveToCompany: { tool: "move", values: { kind: ["company"] } },
  // Who liked and reposted an X post (x-engagement.ts; #869). Released: the
  // /social page says it too (pages/capabilities.ts: X's note, "Numbers per post")
  socialMedia: { values: { action: ["engagement"] }, tools: { postEngagement: "engagement" } },
  // One tool for an app hosted here: an own app as the founder, or another
  // company's app with Open Access as the company (app-call.ts)
  useApp: { whole: true }
};

/** Listed at /mcp (frozen), not at /mcp/latest, where the named tool took
 *  its place; a call to it there still answers as before. Releasing the
 *  new one: delete the old one's line in tool-surface.ts and its entry
 *  here, with the snapshot update. */
export const LATEST_UNLISTED: Readonly<Record<string, string>> = {
  // useApp does what it did (an own app as the founder)
  useAppAsFounder: "useApp"
};

/** Skill files not served at /mcp and /claude/mcp yet ("<skill>/<path>"):
 *  the recipes of what is above. No released file names them. */
export const UNRELEASED_SKILL_FILES: readonly string[] = ["start-my-business/move-company.md"];

/** A text the code has and /mcp doesn't yet: [as the code has it, as /mcp
 *  keeps it]. Plain text (quotes and newlines as they read); every place it
 *  is in goes back. "" as the second: /mcp has no such part. Each must be
 *  found where it is said to be (mcp-freeze-test.ts). */
export type TextEdit = readonly [latest: string, released: string];

/** A listed tool's texts (its description, its inputSchema's and
 *  outputSchema's), by the name tools/list has */
export const UNRELEASED_TEXTS: Readonly<Record<string, readonly TextEdit[]>> = {
  // A post's confirm link works a day (stripe-approval-link.ts POST_LINK_TTL_MS)
  decideApproval: [["the post's confirm link for the founder (one use, 24 hours)", "the post's confirm link for the founder (one use, 15 minutes)"]],
  // socialMedia engagement (#869)
  socialMedia: [[", who liked and reposted a post on X", ""]]
};

/** The server instructions (mcp.ts mcpInstructions), in every founder state */
export const UNRELEASED_INSTRUCTIONS: readonly TextEdit[] = [
  // socialMedia engagement (#869)
  [", and socialMedia engagement who liked and reposted an X post", ""]
];

/** A skill file's text ("<skill>/<path>", as skills/ has it) */
export const UNRELEASED_SKILL_TEXTS: Readonly<Record<string, readonly TextEdit[]>> = {
  // useApp in place of useAppAsFounder (/mcp keeps that one: LATEST_UNLISTED)
  "start-my-business/SKILL.md": [["`useApp`", "`useAppAsFounder`"]],
  "start-my-business/customer-login.md": [["`useApp`", "`useAppAsFounder`"]],
  "start-my-business/apps.md": [
    ["changeAppData, useApp\n", "changeAppData, useAppAsFounder\n"],
    ["- `useApp` acts as", "- `useAppAsFounder` acts as"]
  ],
  "grow/SKILL.md": [["`useApp`", "`useAppAsFounder`"]],
  "grow/pipeline.md": [
    ["you act on it with `useApp` (For Claude).", "you act on it with `useAppAsFounder` (For Claude)."],
    ["(For Claude: `useApp` with the preview's address, as deployApp gives it)", "(For Claude: `useAppAsFounder` env preview)"],
    ["with `useApp` app \"pipeline/<route>\" (the preview's address with the route to test),", "with `useAppAsFounder` app \"pipeline\" (env \"preview\" to test),"]
  ],
  "grow/pipeline-api.md": [["// JSON routes (useApp):", "// JSON routes (useAppAsFounder):"]],
  "compliance-pack/SKILL.md": [["`useApp`", "`useAppAsFounder`"]],
  "launch/payments.md": [
    ["- `useApp` with another company's open app's address: as this company (owner or admin); a 402 has a `buy` link for the founder, and an Agents buying link when its payer hasn't allowed it (give it to them; after their yes, call again).\n", ""],
    // Agents buying: one mandate per payer (agent-mandate.ts), no switch per company
    [
      "- Other companies' agents top up alone when the person who pays for that company allowed Agents buying (a box when they save a card, or the link in useApp's 402; one monthly most, €20 by default, across their companies). An app whose single call can cost more than one top-up is never paid this way.\n",
      "- Other companies' agents top up alone if the owner turns on Agents buying. An app whose single call can cost more than one top-up is never paid this way.\n"
    ]
  ],
  // socialMedia engagement (#869)
  "grow/social.md": [["- `socialMedia engagement` (a link to one of the company's own X posts): who liked and reposted it, up to 100 each with followers and bio (outside text), to pick who to follow up with on X itself (a reply the founder approves); never look them up elsewhere. Once per post: each read is charged to the wallet from the first one (X's price + 10%: $0.0011 a person, so up to about $0.23 a call).\n", ""]]
};

/** A view (mcp-apps.ts): its address in the code -> the address /mcp keeps
 *  and that address's HTML (a copy of the file as released, kept next to
 *  the code's). /mcp lists the tool with the old address, serves the old
 *  HTML for it and for every older alias, and doesn't know the new one.
 *  Never bump an address /mcp serves: the stores reviewed it. */
export const UNRELEASED_VIEWS: Readonly<Record<string, { uri: string; html: string }>> = {
  // The approvals view with the look of the website's /approvals (#816).
  // Released: delete this and mcp-apps/approvals-11.html
  "ui://openpolsia/approvals-12.html": { uri: "ui://openpolsia/approvals-11.html", html: approvals11HTML }
};
