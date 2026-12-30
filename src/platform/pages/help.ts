// /help: "Where are you stuck?" One choice per stop founders really made
// (Firmkit company files: plans/never-stuck.md), each with what they see,
// at most three steps in the AI they picked, and "Still stuck?". Links go to
// one stop (/help#asks), with the AI picked (/help?ai=grok-bot#asks).
//
// Works without script: the AI is a radio button (CSS), a stop is a
// <details>. The script opens the stop in the address, keeps the AI in this
// browser, and says which stop and AI "Still stuck?" was for (a count:
// help-count.ts).
//
// What an organisation's admin does: Anthropic's help pages 11175166,
// 11176164 (Tools tab: for everyone, members can't go above it) and 13455879
// (Cowork's own switch), read 16 December 2026; OpenAI's 12584461;
// cursor.com/docs/grok-bot/teams; docs.x.ai/grok/connector-management. They
// don't say what a new connector starts with, so the text says what to set.
import { CLAUDE_CONNECTORS_URL } from "./clients";
import { CONFIRM_STILL } from "./account-pages";
import { BY_NAME, LINKS } from "./routines-button";
import { GET_PAID_PATH } from "../founder-step";
import { CHATGPT_LISTING, MCP_URL, SITE, appLd, claudeAddUrl, esc, faqLd, icon, page, plain, urlFor } from "./site-kit";

export const HELP_PATH = "/help";
/** Where "Still stuck?" is counted (help-count.ts) */
export const HELP_STUCK_PATH = "/api/help/stuck";
export const HELP_AIS = { claude: "Claude", "grok-bot": "Grok Bot", chatgpt: "ChatGPT", other: "Other" } as const;
export type HelpAi = keyof typeof HELP_AIS;
const AIS = Object.keys(HELP_AIS) as HelpAi[];
/** Jan reads these (connect-welcome.ts WELCOME_REPLY_TO) */
const HELP_MAIL = "jan@firmkit.ai";

/** A link that opens the AI with the message filled in, or null: to copy */
const opener = (ai: HelpAi, message: string): string | null => (ai === "claude" ? LINKS.claude!.href(message) : ai === "grok-bot" ? BY_NAME["Grok Bot"](message) : null);

const out = (href: string, text: string, cls = "") => `<a${cls ? ` class="${cls}"` : ""} href="${esc(href)}"${href.startsWith("https:") ? ' target="_blank" rel="noopener"' : ""}>${text}</a>`;
const button = (href: string, text: string) => out(href, text, "btn btn-ink");
const copy = (text: string, label = "Copy") => `<div class="cp"><pre>${esc(text)}</pre><button type="button" class="btn btn-line">${label}</button></div>`;

/** In ChatGPT we have the listing's name */
const named = (ai: HelpAi, text: string): string => (ai === "chatgpt" ? text.replaceAll("OpenPolsia", CHATGPT_LISTING.name) : text);

/** "Send this": the AI opened with it where a link can, else to copy */
function say(ai: HelpAi, text: string, label: string): string {
  const message = named(ai, text);
  const url = opener(ai, message);
  if (url) return `${button(url, `${label} in ${HELP_AIS[ai]}`)}<q>${esc(message)}</q>`;
  return `${ai === "chatgpt" ? `In a chat, type <strong>@</strong>, pick ${CHATGPT_LISTING.name} and send:` : "Send this to your AI:"}${copy(message)}`;
}

/** What an admin gets: to copy, or to send on as an email */
const CAN = `OpenPolsia builds websites and apps, publishes them and sends email, in the companies of the person who connects it. It can't read our chats, files or other connectors: it only gets what the AI sends it. It spends money only from a card that person saved. They don't sell our data or train AI on it.
${SITE}/security`;
const ADMIN_TEXT: Record<HelpAi, string> = {
  claude: `Hi, can you let us use OpenPolsia in Claude? You need to be an Owner.

1. Open https://claude.ai/admin-settings/connectors and click Add → Custom → Web. Address: ${MCP_URL}
2. Click Connect and sign in. You see its tools only then.
3. Open it, go to Tools, and set every group to "Always allow". Single tools can stay on "Always ask".
4. Only if we use Cowork: Organization settings → Cowork → Permissions, turn on: Allow "Always allow" for connector tools.

Custom roles (Enterprise)? Set the same under Roles → Connectors.

${CAN}`,
  "grok-bot": `Hi, can you let us use OpenPolsia in Grok Bot? You need to be a team admin.

In the team dashboard, open Plugins & MCPs and allow this server: ${MCP_URL}

${CAN}`,
  chatgpt: `Hi, can you let us use OpenPolsia in ChatGPT? You need to be an admin or owner.

1. Open its plugin and allow it for us. It's listed as ${CHATGPT_LISTING.name}: ${CHATGPT_LISTING.url}
2. Not possible there? Add it yourself: open https://chatgpt.com/plugins and click + → Add custom MCP server. Address: ${MCP_URL} Authentication: OAuth. Then publish it: Admin Console → Plugins → Manage Legacy Apps → Drafts → Publish.
3. Added it yourself and a tool is missing later? Refresh its tools there.

${CAN}`,
  other: `Hi, can you allow OpenPolsia in our AI? It's a connector (a remote MCP server), with OAuth sign-in: ${MCP_URL}

On Grok Business: console.x.ai → Grok Business → Connectors → Add Connector → Other.

${CAN}`
};

export interface HelpStop {
  id: string;
  /** The choice, as a person would say it */
  q: string;
  /** What they see */
  see: string;
  steps: Record<HelpAi, string[]>;
}

const all = (steps: (ai: HelpAi) => string[]) => Object.fromEntries(AIS.map((ai) => [ai, steps(ai)])) as Record<HelpAi, string[]>;

export const HELP_STOPS: HelpStop[] = [
  {
    id: "connect",
    q: "I can't connect it",
    see: "OpenPolsia isn't in your AI.",
    steps: {
      claude: [
        `${button(claudeAddUrl("help"), "Add to Claude")}<span>Then <strong>Continue</strong>, <strong>Confirm and add</strong>.</span>`,
        "<strong>Connect</strong>, sign in, <strong>Allow</strong>.",
        'On Claude\'s Free plan there is room for one. At work, <a href="#admin">your admin adds it</a>.'
      ],
      "grok-bot": [`Send this to your Bot:${copy(`Add this MCP server: ${urlFor("help")}`)}`, "Tap <strong>Authorize</strong> on its card within 10 minutes.", "Sign in, <strong>Allow</strong>."],
      chatgpt: [
        `${button(CHATGPT_LISTING.url, "Open in ChatGPT")}<span>On a computer. It's listed as <strong>${CHATGPT_LISTING.name}</strong>.</span>`,
        "<strong>Connect</strong>, sign in with the email you use here, <strong>Allow</strong>.",
        `Can't connect it there? At work, <a href="#admin">ask your admin</a>. Or ${out("https://chatgpt.com/plugins", "add it yourself")}: <strong>+</strong>, <strong>Add custom MCP server</strong>, <strong>OAuth</strong>, and paste:${copy(urlFor("help"))}`
      ],
      other: [`Find your AI: <a href="/agents">the steps for each</a>.`, `Asked for an address? Paste:${copy(urlFor("help"))}`, "Sign in, <strong>Allow</strong>."]
    }
  },
  {
    id: "nothing",
    q: "It's connected, but nothing happens",
    see: "Your AI waits until you ask for something.",
    steps: all((ai) => [
      say(ai, "Use OpenPolsia: show me my companies and what to do next.", "Start"),
      ai === "claude" ? "No answer from OpenPolsia? In the chat: <strong>+</strong>, <strong>Connectors</strong>, turn it on." : named(ai, "Does it ask to use OpenPolsia? Allow it."),
      'Still nothing? Start a new chat. At work, ask <a href="#admin">your admin</a>.'
    ])
  },
  {
    id: "asks",
    q: "It asks for permission every time",
    see: "A question before each step.",
    steps: {
      claude: [
        `${button(CLAUDE_CONNECTORS_URL, "Open Claude's connectors")}<span>Pick OpenPolsia. On a phone: in the browser, not the app.</span>`,
        "Under <strong>Tool permissions</strong>, set each group to <strong>Always allow</strong>.",
        'Greyed out, or a lock? <a href="#admin">Your admin decides</a>.'
      ],
      "grok-bot": ["On its card, choose <strong>Always allow</strong>.", "No such button? That one always asks."],
      chatgpt: ["ChatGPT asks before changes. Confirm to go on.", 'At work, <a href="#admin">your admin</a> sets what it may do.'],
      other: ["When it asks, choose the option that says always.", "None? Look in its settings, at OpenPolsia."]
    }
  },
  {
    // Jan, 16 Dec 2026: voice works well once both are set (founder-step.ts, the voice track)
    id: "voice",
    q: "I want to use it by voice",
    see: "Talk to it from your phone. Two settings, one minute.",
    steps: (() => {
      const confirm = `${button("/account", "Turn on Confirm in the chat")}<span>On your Account page, with your passkey. Then your yes in the chat does what now needs a click (payments, limits, keys, handovers), and orders in other companies' apps with your saved card. ${esc(CONFIRM_STILL)}</span>`;
      return {
        claude: [
          `${button(CLAUDE_CONNECTORS_URL, "Open Claude's connectors")}<span>Pick OpenPolsia, set each group to <strong>Always allow</strong>. On a phone: in the browser, not the app.</span>`,
          confirm,
          "In the Claude app, talk to it: voice mode, or your keyboard's dictation."
        ],
        "grok-bot": ["The first time it asks, choose <strong>Always allow</strong> on its card.", confirm, "Then talk to it in its app."],
        chatgpt: ["ChatGPT confirms each change itself, and Confirm in the chat isn't for ChatGPT (OpenAI's rules).", "For voice, use Claude or Grok Bot."],
        other: ["When it asks, choose the option that says always.", confirm, "Then talk to it."]
      };
    })()
  },
  {
    id: "admin",
    q: "My admin has to allow it",
    see: "No button to add it, a lock, or “Contact your administrator”.",
    steps: all((ai) => {
      const text = ADMIN_TEXT[ai];
      return [
        `Send this to your admin:<div class="cp long"><pre>${esc(text)}</pre><span class="two"><button type="button" class="btn btn-ink">Copy</button>${out(`mailto:?subject=${encodeURIComponent(`Can you allow OpenPolsia in ${ai === "other" ? "our AI" : HELP_AIS[ai]}?`)}&body=${encodeURIComponent(text)}`, "Email it", "btn btn-line")}</span></div>`,
        ai === "claude"
          ? `Done? ${out(CLAUDE_CONNECTORS_URL, "Open your connectors")}, <strong>Connect</strong>.`
          : ai === "chatgpt"
            ? `Done? ${out(CHATGPT_LISTING.url, "Open the plugin")}, <strong>Connect</strong>.`
            : 'Done? <a href="#connect">Connect it</a>.',
        ...(ai === "claude" ? ['Then <a href="#asks">set Always allow</a> for yourself too.'] : [])
      ];
    })
  },
  {
    id: "live",
    q: "My page isn't live",
    see: "Only you can open it.",
    steps: all((ai) => [say(ai, "Use OpenPolsia: show me my website, then put it live when I say yes.", "Put it live"), "Look at it, and say yes.", "Open the address on your phone."])
  },
  {
    id: "form",
    q: "My form saves nothing",
    see: "People sign up, and you find no one.",
    steps: all((ai) => [say(ai, "Use OpenPolsia: test the form on my website, fix it if it doesn't save, and show me my sign-ups.", "Fix it"), "Say yes to put the fix live.", "Fill in the form yourself, once."])
  },
  {
    id: "pay",
    q: "I can't pay or buy",
    see: "It asks for a card, or your customers can't pay.",
    steps: all((ai) => [
      `${button("/billing", "Add your card")}<span>Choose a monthly top-up or auto-recharge.</span>`,
      "Ask your AI again.",
      // Straight to Stripe's form, or back into it, from any AI (ChatGPT has no payment tools): get-paid.ts
      `Want to get paid yourself? ${button(GET_PAID_PATH, "Get paid")}`
    ])
  }
];

const CSS = `
.help{max-width:760px}
.help>input{position:absolute;opacity:0;pointer-events:none}
.ais{display:flex;flex-wrap:wrap;gap:8px;margin-top:24px}
.ais label{padding:9px 18px;border:1px solid var(--rule);border-radius:999px;background:var(--card);font-weight:600;font-size:15px;cursor:pointer}
.ais label:hover{border-color:var(--forest)}
${AIS.map((a) => `#ai-${a}:checked~.ais label[for=ai-${a}]`).join(",")}{background:var(--ink);color:var(--paper);border-color:var(--ink)}
${AIS.map((a) => `#ai-${a}:focus-visible~.ais label[for=ai-${a}]`).join(",")}{outline:2px solid var(--forest);outline-offset:2px}
.for{display:none;list-style:none;counter-reset:s}
${AIS.map((a) => `#ai-${a}:checked~.stops .for-${a}`).join(",")}{display:grid;gap:16px}
.stops{display:grid;gap:10px;margin-top:20px}
.stops details{background:var(--card);border:1px solid var(--rule);border-radius:16px;scroll-margin-top:16px}
.stops details[open]{border-color:var(--forest)}
.stops summary{cursor:pointer;list-style:none;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:17px 20px;font-weight:600;font-size:17px}
.stops summary::-webkit-details-marker{display:none}
.stops summary .ico{color:var(--muted);transition:transform .15s ease}
.stops details[open] summary .ico{transform:rotate(90deg)}
.stop{padding:0 20px 20px}
.see{color:var(--muted);margin-bottom:16px}
.for>li{counter-increment:s;display:grid;grid-template-columns:26px minmax(0,1fr);gap:12px}
.for>li:before{content:counter(s);width:26px;height:26px;border-radius:50%;display:grid;place-items:center;font:600 13px var(--sans);color:var(--forest);background:var(--leaf)}
.for>li>div{align-self:center;min-width:0}
.for .btn{display:flex;width:fit-content}
.for .btn+span,.for .btn+q{display:block;margin-top:8px}
.for div>.btn:not(:first-child){margin-top:8px}
.stop a:not(.btn){color:var(--forest)}
.stop .btn{padding:10px 18px;font-size:15px}
.stop q{color:var(--muted);font-size:15px}
.cp{display:grid;gap:10px;justify-items:start;width:100%;margin-top:8px}
.cp pre{width:100%;background:var(--card2);border-radius:12px;padding:12px 14px;font:14px/1.5 var(--sans);white-space:pre-wrap;overflow-wrap:anywhere}
.for .cp button{display:none;margin:0}.js .for .cp button{display:flex}.for .two .btn{margin:0}
.two{display:flex;flex-wrap:wrap;gap:10px}
.still{margin-top:20px;padding-top:16px;border-top:1px solid var(--rule);display:flex;flex-wrap:wrap;gap:6px 16px;font-size:15px}
.still b{font-weight:600}
`;

const SCRIPT = `
(function () {
  var ais = [].slice.call(document.querySelectorAll(".help>input"));
  function now() { return ais.filter(function (i) { return i.checked; })[0].value; }
  function pick(v) { var i = document.getElementById("ai-" + v); if (i) i.checked = true; }
  var want = new URLSearchParams(location.search).get("ai");
  try { want = want || localStorage.getItem("op_ai"); } catch (e) {}
  pick(want);
  ais.forEach(function (i) { i.addEventListener("change", function () { try { localStorage.setItem("op_ai", i.value); } catch (e) {} }); });
  function show() {
    var d = location.hash && document.getElementById(location.hash.slice(1));
    if (d && d.tagName === "DETAILS") { d.open = true; d.scrollIntoView(); }
  }
  addEventListener("hashchange", show);
  // The same stop again: the address doesn't change
  document.querySelectorAll(".help a[href^='#']").forEach(function (l) { l.addEventListener("click", function () { setTimeout(show); }); });
  show();
  document.querySelectorAll(".cp button").forEach(function (b) {
    b.addEventListener("click", function () {
      var pre = b.closest(".cp").querySelector("pre");
      function picked() { getSelection().selectAllChildren(pre); }
      if (navigator.clipboard) navigator.clipboard.writeText(pre.textContent).then(function () { b.textContent = "Copied"; setTimeout(function () { b.textContent = "Copy"; }, 1500); }, picked); else picked();
    });
  });
  document.querySelectorAll(".still a").forEach(function (a) {
    a.addEventListener("click", function () {
      var ai = now(), stop = a.closest("details").id;
      navigator.sendBeacon("${HELP_STUCK_PATH}", new URLSearchParams({ stop: stop, ai: ai }));
      if (a.protocol === "mailto:") a.href = a.href.split("&body=")[0] + "&body=" + encodeURIComponent("My AI: " + document.querySelector("label[for=ai-" + ai + "]").textContent + "\\n\\n");
    });
  });
})();
`;

export function helpPage(): string {
  const stop = (s: HelpStop) => `<details name="stop" id="${s.id}"><summary>${s.q}${icon("arrow")}</summary><div class="stop"><p class="see">${s.see}</p>
${AIS.map((ai) => `<ol class="for for-${ai}">${s.steps[ai].map((x) => `<li><div>${x}</div></li>`).join("")}</ol>`).join("\n")}
<p class="still"><b>Still stuck?</b>${out(`mailto:${HELP_MAIL}?subject=${encodeURIComponent(`Stuck: ${s.q}`)}`, "Email Jan")}<a href="/call">Book a call</a></p></div></details>`;
  const body = `
  <section class="sec"><div class="wrap"><div class="help">
    <h1>Where are you stuck?</h1>
    ${AIS.map((ai, i) => `<input type="radio" name="ai" id="ai-${ai}" value="${ai}"${i ? "" : " checked"}>`).join("")}
    <div class="ais">${AIS.map((ai) => `<label for="ai-${ai}">${HELP_AIS[ai]}</label>`).join("")}</div>
    <div class="stops">${HELP_STOPS.map(stop).join("\n")}</div>
  </div></div></section>
  <script>${SCRIPT}</script>`;
  const description = "Can't connect, nothing happens, your AI keeps asking, or your admin has to allow it: the fix in three steps.";
  // For search engines: Claude's steps, without the buttons
  const faq = HELP_STOPS.map((s): [string, string] => [s.q, s.steps.claude.map((x) => plain(x.replace(/<button[\s\S]*?<\/button>/g, "").replace(/<(?:q|span|pre)\b/g, " $&"))).join(" ")]);
  return page({ path: HELP_PATH, title: "Help: where are you stuck? | OpenPolsia", description, body, css: CSS, ld: [appLd(HELP_PATH, description), faqLd(faq)] });
}
