# What each app can do

Read the part of the app you are (`whoami`, `connection.app`). From each maker's own documentation, 12 and 13 December 2026 (Claude and Grok Bot: 18 December). Plans and limits change: when the founder sees something else, believe what they see.

## Claude (web, desktop, phone)

- Can: scheduled tasks that run in the cloud, also with the computer off, and use the founder's connectors. Hourly, daily, on weekdays or weekly.
- Plans: Pro, Max, Ultra, Team and Enterprise. On Free, say: "Scheduled tasks need a paid Claude plan; until then, ask me for your ideas whenever you want them." On Team and Enterprise an Owner can have turned them off.
- Who creates it: you propose the task in this chat (name, schedule, prompt) and the founder clicks **Schedule**. When the message box shows "Chat" and "Cowork", this chat can't: the founder opens claude.ai/scheduled-task (**Scheduled** in the sidebar, also on the phone), **New task**, **Set up manually**, and pastes the name and prompt you give them. A task includes all their connectors: they may remove the others.
- Their list: claude.ai/scheduled-task. Changing or removing a task is done there too, when you have no tool for it; a task there also runs on demand.
- A connector tool set to "Always ask" makes a run wait for their answer or go on without it, so no email comes: `dailyIdeas`, `sendIdeas` and the reading tools need "Always allow" under claude.ai/customize/connectors. New to Claude, they are still on "Always ask": say this in the same message as the task.
- Each run counts toward the plan's usage (claude.ai/settings/usage).

## Grok Bot

You are Grok Bot when that is your own name (`connection.app` then says "unknown").

- Can: routines, owned by the Bot, that run on a schedule also while the founder is away, with the connectors added to the Bot. In Premium, Super and Ultra of The X Subscription (and SuperGrok or X Premium+).
- Who creates it: you do, from this chat: the routine as part 1 says, every day at 08:07. It runs in the time zone under **Settings**, **Bot**, **Timezone**: check that it is theirs.
- Approval: a card a routine raises while they are away expires after 30 minutes, and then nothing is done. So the first time `dailyIdeas` or `sendIdeas` shows a card, they tap **Always allow**; or they add a rule under Custom Rules: OpenPolsia's dailyIdeas and sendIdeas, **Allow automatically**.
- Run now: on a computer, open the routine and **Test**. No Test (on the phone): do the run here in the chat (part 1, step 5).
- Their list: the Bot's name at the top of the chat, **Details** (on the phone: the Bot's profile, **Routines**). The switch pauses one; the bin deletes it. After a long time away the Bot may ask whether to keep routines running: yes keeps them.

## Claude Code

You are Claude Code when you have a shell or the /schedule command, also when `connection.app` says "Claude".

- Can: cloud scheduled tasks, formerly routines (a research preview: behaviour and limits may change), on Pro, Max, Ultra, Team and Enterprise, signed in with a claude.ai account (not an API key).
- Who creates it: you do, with /schedule: `/schedule list` first, then create. No repository, and only the OpenPolsia connector. A cron of five fields is in UTC.
- Cloud runs only have connectors added at claude.ai/customize/connectors. `connection.app` "Claude": it is there. "Claude Code": it was added in the terminal (`claude mcp add`) and stays on this computer. Then the founder first adds OpenPolsia there (Add to ▾, Claude, on the dashboard) and signs in.
- Their list: claude.ai/code/routines. **Run now** there starts one at once.
- Never `/loop` or an in-session cron for this: it stops with the session.

## ChatGPT

- Can: scheduled tasks, and they can use connected apps ("supported apps", says OpenAI's help, article 10291617). It doesn't say whether an app you added yourself counts, so the first run decides.
- A step that sends or changes something may wait for the founder's approval, and the task pauses until then: `sendIdeas` can be one. They approve it in that run, and allow it in the app's permissions when ChatGPT offers that.
- Who creates it: you, in this chat. Free allows one run a day, which is enough. 3 active tasks on Free and Go, 5 on Plus, 10 on Business and Edu, 15 on Pro and Enterprise. Their list: **Scheduled** in ChatGPT.
- The first run reached OpenPolsia and the email came: it works. It didn't: remove the task and say "ChatGPT's scheduled task can't reach OpenPolsia for you yet. Ask me for your ideas whenever you want them, or let Claude on a paid plan do it every day."

## Cursor

- Can: Automations (cursor.com/automations), cloud agents on a schedule that can use MCP servers. Cursor's own docs now also call it Grok Build.
- Plans: one that has Cloud Agents (Premium and higher, Teams, Enterprise; not Free or Plus). Runs are billed as cloud agent usage.
- First the founder adds OpenPolsia for cloud agents: cursor.com/agents, the MCP menu, a custom HTTP server with https://openpolsia.com/mcp, and signs in. The one in the app on their computer is another connection.
- Who creates it: you, with /automate from a local session; else the founder at cursor.com/automations. Without a repository, with the OpenPolsia MCP server as its tool.
- Say: "OpenPolsia hasn't tested this in Cursor yet, so let's look at the first run together."

## Any other app, or unknown

When you have a scheduling tool of your own and its runs can use this connector: create it, run it once, and keep it only when that run reached OpenPolsia.

Otherwise say: "I don't know a way to run this by itself in this app." Offer the ideas now, in this chat (`dailyIdeas` with founderAsks true), and that Claude on a paid plan can send them every day.
