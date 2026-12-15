# Agent notes

- Plans, research and business ideas live in the Firmkit company's files on OpenPolsia (research/, plans/), not in this public repo. Only technical design notes go in research/ here.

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
