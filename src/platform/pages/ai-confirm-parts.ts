// The form "Confirm your AI" (ai-confirm.ts): one box per connection of the
// person, for one company. On /attest/<company> and on the company's page.
import { ATTEST_NOTE, ATTEST_PATH, attestText, orgAttestText } from "../customer-data";
import type { ToConfirm } from "../ai-confirm";
import { escapeHtml } from "../types";

/** For the company's page (mcp-consent.ts has its own) */
export const CONFIRM_CSS = `
.confirm-ai{padding:2px 0 14px;font-size:14px}
.confirm-ai p{margin:6px 0}
.confirm-ai .tick{display:flex;gap:10px;align-items:flex-start;padding:6px 0;font-weight:600;overflow-wrap:anywhere}
.confirm-ai .tick input{margin-top:4px;flex:none}
.confirm-ai small{font-weight:400;font-size:13.5px;color:var(--muted)}`;

/** "3 Jan 2027" */
const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

/** Posts to /attest/<company>. back: "company" returns to the company's page; next: checked by nextOf */
export function confirmForm(c: ToConfirm, o: { back?: "company"; next?: string | null; missing?: boolean; button?: string } = {}): string {
  const box = (name: string, value: string, label: string, note: string) =>
    `<label class="tick"><input type="checkbox" name="${name}" value="${escapeHtml(value)}"><span>${escapeHtml(label)} <small>${escapeHtml(note)}</small></span></label>`;
  const ends = (until: string | null, otherwise: string) => (until ? `confirmed until ${day(until)}` : otherwise);
  const [soon, never] = [[...c.trusts, ...c.apps].some((x) => x.until), [...c.trusts, ...c.apps].some((x) => !x.until)];
  const name = escapeHtml(c.name);
  // (what happens without a tick: one confirmed before works on until its date)
  const without = [never ? `Without a tick it gets nothing of ${name}${soon ? ", if it isn't confirmed yet" : ""}.` : "", soon ? `One that is confirmed keeps working until its date.` : ""].filter(Boolean).join(" ");
  return `<form class="confirm-ai" method="post" action="${ATTEST_PATH}/${encodeURIComponent(c.id)}">${o.back ? `<input type="hidden" name="back" value="${o.back}">` : ""}${o.next ? `<input type="hidden" name="next" value="${escapeHtml(o.next)}">` : ""}
${c.trusts.map((t) => box("trust", t.id, orgAttestText(c.name, t.domain), ends(t.until, "your one tick counts for all of them"))).join("")}${c.apps.length ? `<p>For each app you tick, you confirm: “${escapeHtml(attestText(c.name))}”</p>` : ""}
${c.apps.map((a) => box("grant", a.grantId, a.client, ends(a.until, `connected ${day(a.connected)}`))).join("")}
${o.missing ? `<p class="wrong" role="alert">Tick at least one to confirm. Nothing was stored.</p>` : ""}<p class="hint muted">${escapeHtml(ATTEST_NOTE)} It counts 180 days. ${without}</p>
<button type="submit" class="${o.button ?? "sec sm"}">Confirm</button></form>`;
}

/** The dashboard's lines, one per company (toAsk) */
export const confirmLines = (list: ToConfirm[]): string =>
  list
    .map((c) => {
      const all = [...c.apps, ...c.trusts];
      const first = all.map((a) => a.until).sort((a, b) => (a ?? "").localeCompare(b ?? ""))[0];
      const link = (text: string) => `<a href="${ATTEST_PATH}/${encodeURIComponent(c.id)}">${text}</a>`;
      return `<p class="notice warn">${first ? `Your AI confirmation for ${escapeHtml(c.name)} ends on ${day(first)}. ${link("Confirm again")}` : `${escapeHtml(c.name)} only works with AI accounts covered by a data processing agreement. ${link("Confirm yours")}`}</p>`;
    })
    .join("");
