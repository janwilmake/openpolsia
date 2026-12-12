# What each app can do

Read the part of the app you are (`whoami`, `connection.app`). From each maker's own documentation, 12 December 2026. Plans and limits change: when the founder sees something else, believe what they see.

## Claude (web, desktop, phone)

- Can: scheduled tasks that run in the cloud, also with the computer off, and use the founder's connectors. Hourly, daily, on weekdays or weekly.
- Plans: Pro, Max, Ultra, Team and Enterprise. On Free, say: "Scheduled tasks need a paid Claude plan; until then, ask me for your weekly review whenever you want it." On Team and Enterprise an Owner can have turned them off.
- Who creates them: you propose each task in this chat (name, schedule, the full prompt) and the founder clicks **Schedule**. When the message box shows "Chat" and "Cowork", this chat can't: the founder opens claude.ai/scheduled-task, **New task**, **Set up manually**, and pastes the name and prompt you give them.
- Their list: claude.ai/scheduled-task. Changing a task's prompt is done there too, when you have no tool for it.
- Each run counts toward the plan's usage (claude.ai/settings/usage). Claude publishes no maximum number of tasks.
- A run can stop at a connector tool that is set to "Always ask": the founder answers in that run, or sets it to "Always allow" under claude.ai/customize/connectors.

## Claude Code

You are Claude Code when you have a shell or the /schedule command, also when `connection.app` says "Claude".

- Can: cloud scheduled tasks, formerly routines (a research preview: behaviour and limits may change), on Pro, Max, Ultra, Team and Enterprise, signed in with a claude.ai account (not an API key).
- Who creates them: you do, with /schedule: `/schedule list` first, then create, or update the one that is there. No repository, and only the OpenPolsia connector. A cron of five fields is in UTC. At most one run an hour per task.
- Cloud runs only have connectors added at claude.ai/customize/connectors. `connection.app` "Claude": it is there. "Claude Code": it was added in the terminal (`claude mcp add`) and stays on this computer. Then the founder first adds OpenPolsia there (Add to Claude on the dashboard) and signs in.
- Their list: claude.ai/code/routines. **Run now** there starts one at once. Each run uses plan usage, and there are hourly limits far above what this needs.
- Never `/loop` or an in-session cron for this: it stops with the session.

## ChatGPT

Say: "ChatGPT can run scheduled tasks, but OpenAI doesn't say that they can use a connector you added yourself, and a step that changes something waits for your approval, so your routines can't run by themselves here."

What does work, offer both:

- Now, in this chat: the weekly review (readSkill weekly-review) for the companies that need one. And one ChatGPT task, "every Monday at 9: remind me to ask for my weekly review", which needs no connector. ChatGPT allows 3 active tasks on Free and Go, 5 on Plus, 10 on Business and Edu, 15 on Pro and Enterprise.
- By themselves: Claude on a paid plan can run them. The founder adds OpenPolsia there and sends the same message.

Never create a ChatGPT task that is meant to work in OpenPolsia by itself.

## Cursor

- Can: Automations (cursor.com/automations), cloud agents on a schedule that can use MCP servers. Cursor's own docs now also call it Grok Build.
- Plans: one that has Cloud Agents (Premium and higher, Teams, Enterprise; not Free or Plus). Runs are billed as cloud agent usage.
- First the founder adds OpenPolsia for cloud agents: cursor.com/agents, the MCP menu, a custom HTTP server with https://openpolsia.com/mcp, and signs in. The one in the app on their computer is another connection.
- Who creates it: you, with /automate from a local session; else the founder at cursor.com/automations. Without a repository, with the OpenPolsia MCP server as its tool.
- Say: "OpenPolsia hasn't tested this in Cursor yet, so let's look at the first run together." Create the weekly one only, run it once, and the daily one after that run reached OpenPolsia.

## Any other app, or unknown

When you have a scheduling tool of your own and its runs can use this connector: create the weekly one only, run it once, and keep it only when that run reached OpenPolsia.

Otherwise say: "I don't know a way to run routines by themselves in this app." Offer the weekly review now, in this chat, and that Claude on a paid plan can run them.
