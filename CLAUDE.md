# Agent notes

- Plans, research and business ideas live in the Firmkit company's files on OpenPolsia (research/, plans/), not in this public repo. Only technical design notes go in research/ here.
- **TODO.md lives in the Firmkit company's files** (top level, `TODO.md`), not in this repo, so Jan can talk it through with his AI. Read and change it with the openpolsia MCP (company "firmkit": readFile/editFile `TODO.md`). Code comments that say "TODO.md" mean that document. Keep it short: only open items, by owner; delete done or wrong ones.

## The Firmkit company documents

The Firmkit company's files (FIRM.md, TODO.md, plans/, research/, crm/playbook.md) are the company brain; this repo is the code.

- **Keep them current.** When a change here makes something in them untrue (a feature shipped, a price, a decision, a TODO item done), update the document in the same session, with editFile.
- **At the start of a coding session, look the other way too.** List the Firmkit documents changed in the last 7 days (listFiles, company "firmkit"; check FIRM.md, TODO.md, plans/ and research/ first). If one asks for something the code doesn't do yet, or says something the code contradicts, tell Jan in one or two lines and suggest the repo change. Don't build it unasked.

## Consistency: change a thing everywhere, or not at all

A shared element changed in one place and forgotten in another is the most common mistake here. Before you call a change done:

1. **Find every copy.** `git grep` the old text, link, name or path across `src/`, `public/`, `skills/`, `scripts/` (tests, evals) and `migrations/` comments. Shared elements live in more places than the obvious one:
   - **Footer and nav:** guide/SEO pages (`src/platform/pages/`), the static pages in `public/` (docs, pricing, terms, privacy, security, dpa), the home page (`public/mcp.html`), the dashboard and domain pages (`siteFooter`).
   - **Brand words and names** (Firmkit/OpenPolsia, product terms like FIRM.md, page names): both brands, all six languages of the home page, emails, MCP instructions and tool descriptions, skills, evals, `llms.txt`, the sitemap.
   - **Prices and offers:** the door pages, `/pricing`, MCP instructions, skills, emails, the terms.
   - **Links to a moved page:** internal links, footer, nav, sitemap, a 301 in `GUIDE_REDIRECTS`.
2. **Change all of them in the same PR**, or list in the PR body each place you deliberately left out and why (e.g. "home page footer unchanged: the founder wants the landing as is").
3. **Prefer one source.** If the same block is copied in several files, make it one component or a serve-time marker instead of editing the copies; then it can't drift again.
4. **Add a check** in `scripts/` that fails when a copy is out of line (e.g. every public page's footer has the same sections in the same order).
5. **Say what you didn't do.** When reporting, name the places still on the old version instead of saying "done".

## Fewer parts: a mini Raptor review in every PR

Before a PR is ready, look at the subsystem it touches as a whole (the folder and its tables, routes, tools, switches), not only the diff. Answer in the PR body under **Fewer parts**, a few lines:

1. **Same job twice?** Does this add a mechanism for a job something already does (approvals, sending email, moving data, usage counting, sign-in, background jobs, rate limits)? Then use or extend that one instead.
2. **What does it make obsolete?** Code, a table, a switch, a tool alias, a test of old behaviour: delete it in this PR.
3. **Each new part earns its place:** a new table, setting, tool, route, cron or external service names the requirement it serves and why an existing part can't.
4. **One thing that can go:** something in the touched subsystem that no requirement needs any more. Small: delete it here. Bigger: one line in the body as a follow-up for `/raptor-review`.

"Nothing" is a fine answer when it's true. Deleting what users use, or data, still needs Jan's yes; frozen surfaces (the store review) wait. The full method: the raptor-review skill (`~/.claude/skills/raptor-review/`).

The numbers: each PR gets a **Fewer parts** comment from CI (`.github/workflows/parts.yml`) with paths (cyclomatic complexity of `src/`), functions, lines, D1 tables and MCP tools before → after, the touched subsystems and the functions that grew most; locally `node scripts/parts.mjs --base origin/main`.
