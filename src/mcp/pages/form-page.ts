// The look and the fields of a form page (page() of mcp-secret.ts): sections
// as cards, short labels, side by side where there is room, light and dark,
// no script. A form declares its fields once (platform/form-prefill.ts
// FormField); fieldHTML draws one, with its answer, what is wrong with it and
// whether the founder's AI filled it in. FORM_CSS is all under .form: a page
// on its own adds FORM_COLORS (the texting form, the ads confirm page), one in
// the dashboard's look FORM_DASHBOARD (the domain page, the DPA card).
import { escapeHtml } from "../../platform/types";
import type { FormField } from "../../platform/form-prefill";

const e = escapeHtml;

/** For a page of its own (page(), consentPage()): the paper and ink of the dashboard, and the page's width */
export const FORM_COLORS = `
:root{color-scheme:light dark;--bg:#f7f5ef;--fg:#14130f;--muted:#63625a;--line:rgba(20,19,15,.16);--card:#fffdf8;--edge:#8b8a80;--forest:#2f5d46;--leaf:rgba(47,93,70,.09);--red:#b42318;--rose:rgba(180,35,24,.07);--warn:#fbf1d9;--warn-line:#d9a441}
@media (prefers-color-scheme:dark){:root{--bg:#10120f;--fg:#ecebe5;--muted:#a3a39a;--line:rgba(236,235,229,.17);--card:#171a16;--edge:#77776e;--forest:#8fc3a5;--leaf:rgba(143,195,165,.12);--red:#f08a80;--rose:rgba(240,138,128,.09);--warn:#2a2414;--warn-line:#8a6d2b}}
main:has(.form){max-width:680px;padding:40px 20px 64px}
@media (max-width:519px){main:has(.form){padding:24px 14px 48px}}`;

/** For a form on a page with DASHBOARD_CSS (platform/pages/account-pages.ts), whose colors have other names */
export const FORM_DASHBOARD = `
.form{color-scheme:light dark;--bg:var(--paper);--fg:var(--ink);--line:var(--rule);--edge:#8b8a80;--rose:rgba(180,35,24,.07);--warn:#fbf1d9;--warn-line:#d9a441}
@media (prefers-color-scheme:dark){.form{--edge:#77776e;--warn:#2a2414;--warn-line:#8a6d2b}}
.form h2{font-family:var(--sans);text-transform:none;letter-spacing:0;color:var(--ink);overflow-wrap:anywhere}`;

export const FORM_CSS = `
.form{font-size:15px;line-height:1.5}
.form h1{font-size:clamp(26px,5vw,34px);line-height:1.15;letter-spacing:-.5px;margin:0 0 8px}
.form .lead{color:var(--muted);font-size:16px;margin:0 0 20px}
.form section{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:20px;margin:0 0 16px;min-width:0}
.form .top{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px 12px;margin:0 0 14px}
.form h2{font-size:18px;font-weight:650;line-height:1.3;margin:0}
.form h3{font-size:14px;font-weight:600;margin:18px 0 6px}
.form p{margin:0 0 12px}
.form .note{color:var(--muted);font-size:14px}.form .after{display:block;margin:10px 0 0}
.form .tag{font-size:12.5px;line-height:1.4;border-radius:999px;padding:2px 10px;background:var(--leaf);color:var(--forest)}
.form .grid{display:grid;grid-template-columns:1fr 1fr;gap:16px 14px;align-items:end}
.form .f{grid-column:1/-1;min-width:0;border:0;margin:0;padding:0}
@media (min-width:520px){.form .f.half{grid-column:auto}}
.form div.f>label,.form legend{display:block;font-size:14px;font-weight:600;padding:0;margin:0 0 5px}
.form div.f>label .tag{font-weight:400;margin-left:6px;white-space:nowrap}
.form .opt{font-weight:400;color:var(--muted)}
.form .hint{display:block;color:var(--muted);font-size:13px;margin:-3px 0 6px}
.form input:not([type=checkbox]):not([type=radio]),.form select,.form textarea{display:block;width:100%;min-height:44px;margin:0;font:inherit;font-weight:400;font-size:16px;padding:9px 12px;border:1px solid var(--edge);border-radius:10px;background:var(--bg);color:inherit}
.form textarea{min-height:66px;field-sizing:content;resize:vertical;line-height:1.45}
.form [aria-invalid=true]{border-color:var(--red)!important}
.form :is(input,select,textarea,button,summary,a):focus-visible{outline:2px solid var(--forest);outline-offset:2px}
.form .err{display:block;color:var(--red);font-size:13.5px;margin-top:5px}
.form label.f{display:grid;gap:5px;font-size:14px;font-weight:600;color:inherit}
.form .yes{display:block;position:relative;padding:7px 0 7px 28px;font-size:15px;font-weight:400;color:inherit;cursor:pointer}
.form .yes input{position:absolute;left:0;top:10px;width:18px;height:18px;margin:0;accent-color:var(--forest)}
.form .pick{display:flex;gap:10px;align-items:flex-start;padding:7px 0;font-weight:400;cursor:pointer}
.form .pick input{width:18px;height:18px;margin:2px 0 0;flex:none;accent-color:var(--forest)}
.form dl{display:grid;grid-template-columns:minmax(90px,150px) 1fr;gap:8px 16px;margin:0}
.form dt{color:var(--muted)}.form dd{margin:0;overflow-wrap:anywhere}
.form details{border-top:1px solid var(--line);margin-top:16px;padding-top:12px}
.form summary{display:inline-flex;align-items:center;min-height:32px;cursor:pointer;color:var(--forest);font-weight:600;border-radius:6px;list-style:none}
.form summary::-webkit-details-marker{display:none}
.form summary::after{content:"";width:7px;height:7px;margin:-3px 0 0 8px;border:solid currentColor;border-width:0 2px 2px 0;transform:rotate(45deg)}
.form details[open]>summary{margin-bottom:12px}
.form details[open]>summary::after{transform:rotate(225deg);margin-top:4px}
.form .say{border-radius:12px;padding:14px 16px;margin:0 0 16px;border:1px solid var(--warn-line);background:var(--warn);overflow-wrap:anywhere}
.form .say.bad{border-color:var(--red);background:var(--rose)}
.form .say ul{margin:6px 0 0;padding-left:20px}.form .say p:last-child{margin:0}
.form .pre{white-space:pre-line}
.form blockquote{margin:0 0 4px;padding:10px 14px;border-left:3px solid var(--forest);background:var(--leaf);border-radius:0 8px 8px 0;font-size:14.5px;overflow-wrap:anywhere}
.form table{width:100%;border-collapse:collapse}
.form td{padding:9px 0;border-bottom:1px solid var(--line);vertical-align:top}
.form td:last-child{text-align:right;white-space:nowrap;padding-left:16px;font-variant-numeric:tabular-nums}
.form tr:last-child td{border-bottom:0;font-weight:600;padding-top:12px}
.form td small{display:block;color:var(--muted);font-size:13px;font-weight:400}
.form button{margin:0;background:var(--fg);color:var(--bg);border:1px solid var(--fg);white-space:normal;min-height:46px;font-size:16px;font-weight:600;padding:10px 22px;border-radius:999px}
.form button.quiet{background:transparent;color:var(--fg);border-color:var(--edge)}
.form .acts{display:flex;flex-wrap:wrap;gap:10px;margin:0 0 12px}
.form .first{position:absolute;width:1px;height:1px;min-height:0;padding:0;overflow:hidden;clip-path:inset(50%);border:0}
@media (max-width:519px){.form section{padding:16px}.form dl{grid-template-columns:1fr;gap:0}.form dd{margin:0 0 10px}.form .acts button{width:100%}}
@media (forced-colors:active){.form section,.form .tag{border:1px solid}}`;

/** Enter in a field presses the form's first button: this one, never the yes */
export const enterGoes = (name: string, value: string): string => `<button type="submit" class="first" name="${e(name)}" value="${e(value)}" tabindex="-1" aria-hidden="true">Go on</button>`;

export interface FieldState {
  value?: string | string[];
  error?: string;
  /** The founder's AI filled it in */
  ai?: boolean;
}

export function fieldHTML(f: FormField, s: FieldState): string {
  const id = `f-${f.name}`;
  const one = Array.isArray(s.value) ? (s.value[0] ?? "") : (s.value ?? "");
  const said = [f.hint ? `${id}-hint` : "", s.error ? `${id}-err` : ""].filter(Boolean).join(" ");
  const about = `${said ? ` aria-describedby="${said}"` : ""}${s.error ? ` aria-invalid="true"` : ""}`;
  const name = `${e(f.label)}${f.optional && f.kind !== "radio" ? ` <span class="opt">(optional)</span>` : ""}${s.ai ? ` <span class="tag">from your AI</span>` : ""}`;
  const hint = f.hint ? `<span class="hint" id="${id}-hint">${e(f.hint)}</span>` : "";
  const error = s.error ? `<span class="err" id="${id}-err">${e(s.error)}</span>` : "";
  const max = f.max ?? 200;
  if (f.kind === "many" || f.kind === "radio") {
    const on = new Set(([] as string[]).concat(s.value ?? []));
    const type = f.kind === "many" ? "checkbox" : "radio";
    return `<fieldset class="f"${about}><legend>${name}</legend>${hint}${(f.options ?? []).map(([v, l]) => `<label class="pick"><input type="${type}" name="${e(f.name)}" value="${e(v)}"${on.has(v) ? " checked" : ""}> <span>${e(l)}</span></label>`).join("")}${error}</fieldset>`;
  }
  const attrs = `id="${id}" name="${e(f.name)}"${f.auto ? ` autocomplete="${f.auto}"` : ""}${about}`;
  const input =
    f.kind === "pick"
      ? `<select ${attrs}><option value="">Pick one</option>${(f.options ?? []).map(([v, l]) => `<option value="${e(v)}"${one === v ? " selected" : ""}>${e(l)}</option>`).join("")}</select>`
      : f.kind === "area"
        ? `<textarea ${attrs} maxlength="${max}">${e(one)}</textarea>`
        : `<input type="${f.type ?? "text"}" ${attrs} value="${e(one)}" maxlength="${max}">`;
  return `<div class="f${f.half ? " half" : ""}"><label for="${id}">${name}</label>${hint}${input}${error}</div>`;
}
