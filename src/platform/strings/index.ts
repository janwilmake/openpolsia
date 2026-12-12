// The languages of the landing page and the start flow. One file of strings
// each (en.ts says how), written ahead of time.
import { en, type Strings } from "./en";

export type { Strings };
export const LANGS = { en } satisfies Record<string, Strings>;
export type Lang = keyof typeof LANGS;
export const DEFAULT_LANG: Lang = "en";

export const stringsOf = (lang: Lang): Strings => LANGS[lang];
export const isLang = (v: unknown): v is Lang => typeof v === "string" && Object.prototype.hasOwnProperty.call(LANGS, v);

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** A string with its {names} filled in, as plain text. */
export const fill = (s: string, vars: Record<string, string> = {}): string => s.replace(/\{(\w+)\}/g, (all, k) => vars[k] ?? all);

/** The same as HTML: escaped, *words* in `tag`. */
export const rich = (s: string, vars: Record<string, string> = {}, tag = "strong"): string =>
  esc(s)
    .replace(/\*([^*]+)\*/g, `<${tag}>$1</${tag}>`)
    .replace(/\{(\w+)\}/g, (all, k) => (vars[k] === undefined ? all : esc(vars[k])));
