// The draft website of the start flow (start-draft.ts): what the model may
// answer (short text in fixed fields, checked here) and our template that
// makes the page of it. The model never writes HTML: every field is plain
// text, checked against the rules below and escaped. A field that breaks a
// rule fails the whole answer (start-draft.ts asks again, at most twice).
//
// It is a teaser: it should make someone want the real one, which their own AI
// builds. The pictures are outline drawings the model picks by name
// (start-draft-icons.ts). The page is one file with inline CSS, no script and
// nothing from other sites, after skills/start-my-business/landing-page.md, so the founder's
// agent can carry on with it. Its form posts to /signup (static-signups.ts):
// in the preview those are test sign-ups, kept apart from the live list.
// Where our Turnstile widget is on, the form has it, or the live page's
// sign-ups would be refused.
import { iconSVG, isDraftIcon, type DraftIcon } from "./start-draft-icons";
import { readWeek, type DraftWeek } from "./start-first-week";
import { escapeHtml } from "./types";

export const DRAFT_LANGS = ["en", "nl", "pt-br", "es", "fr", "de"] as const;
export type DraftLang = (typeof DRAFT_LANGS)[number];
export const draftLang = (v: unknown): DraftLang => {
  const s = String(v ?? "").toLowerCase();
  return (DRAFT_LANGS as readonly string[]).includes(s) ? (s as DraftLang) : s === "pt" ? "pt-br" : "en";
};

/** What the page's own words are, per language. */
const WORDS: Record<DraftLang, { html: string; email: string; placeholder: string }> = {
  en: { html: "en", email: "Your email address", placeholder: "you@example.com" },
  nl: { html: "nl", email: "Je e-mailadres", placeholder: "jij@voorbeeld.nl" },
  "pt-br": { html: "pt-BR", email: "Seu e-mail", placeholder: "voce@exemplo.com.br" },
  es: { html: "es", email: "Tu correo electrónico", placeholder: "tu@ejemplo.es" },
  fr: { html: "fr", email: "Votre adresse e-mail", placeholder: "vous@exemple.fr" },
  de: { html: "de", email: "Deine E-Mail-Adresse", placeholder: "du@beispiel.de" }
};

// ---------- The themes ----------

export interface DraftTheme {
  /** For the model: which businesses it fits */
  fits: string;
  bg: string;
  ink: string;
  muted: string;
  band: string;
  accent: string;
  onAccent: string;
  /** The sign-up band: its background and text */
  deep: string;
  onDeep: string;
  display: string;
  weight: number;
  radius: string;
  css: string;
}

const SANS = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
const SERIF = 'Georgia, "Iowan Old Style", "Times New Roman", serif';

export const DRAFT_THEMES = {
  warm: {
    fits: "food, care, trades, local services",
    bg: "#fbf6ee", ink: "#2a1d14", muted: "#6a574a", band: "#f2e5d3", accent: "#a8431c", onAccent: "#ffffff", deep: "#3a2418", onDeep: "#fdf3e7",
    display: SERIF, weight: 700, radius: "16px",
    css: `.art{border-radius:50% 50% 24px 24px}.art i:nth-child(1){inset:12% -10% auto 46%;aspect-ratio:1;border-radius:50%;background:#e9b872}.art i:nth-child(2){inset:auto 38% -18% -12%;aspect-ratio:1;border-radius:50%;background:#cf7a4a;opacity:.55}`
  },
  editorial: {
    fits: "writers, coaches, consultants, courses",
    bg: "#ffffff", ink: "#16181d", muted: "#565b66", band: "#f4f4f1", accent: "#1f3a5f", onAccent: "#ffffff", deep: "#16181d", onDeep: "#f6f6f3",
    display: SERIF, weight: 500, radius: "2px",
    css: `header{border-bottom:1px solid #16181d}.points{display:block}.points li{display:grid;grid-template-columns:1fr 1.6fr;gap:.4rem 2rem;border-top:1px solid #c9cbd0;border-radius:0;background:none;padding:1.4rem 0}.points li{grid-template-columns:3.1rem 1fr 1.6fr;align-items:center}.points li span{margin:0}.points p{margin:0}.art{border-radius:0}.art i:nth-child(1){inset:0 0 0 72%;background:#1f3a5f}.art i:nth-child(2){inset:72% 28% 0 0;background:#c8b68a}`
  },
  bold: {
    fits: "apps, technology, gadgets, sport, nightlife",
    bg: "#0e1014", ink: "#f5f6f8", muted: "#a9afbb", band: "#181b22", accent: "#d6ff3f", onAccent: "#11140a", deep: "#d6ff3f", onDeep: "#11140a",
    display: SANS, weight: 800, radius: "10px",
    css: `h1{letter-spacing:-.035em}.art{border-radius:24px}.art i:nth-child(1){inset:-20% -20% auto 30%;aspect-ratio:1;border-radius:50%;background:#d6ff3f}.art i:nth-child(2){inset:auto 45% -25% -15%;aspect-ratio:1;border-radius:50%;background:#5b6cff}.art .big{color:#f5f6f8}.join .btn{background:#11140a;color:#f5f6f8}`
  },
  fresh: {
    fits: "services for businesses, software, cleaning, health, finance help",
    bg: "#f7faf9", ink: "#10241f", muted: "#4c615b", band: "#e4f0ec", accent: "#0b6b57", onAccent: "#ffffff", deep: "#0c3b32", onDeep: "#eefaf6",
    display: SANS, weight: 700, radius: "12px",
    css: `h1{letter-spacing:-.025em}.art{border-radius:28px}.art i:nth-child(1){inset:-10% -10% 45% 35%;border-radius:40px;transform:rotate(18deg);background:#78c9b1}.art i:nth-child(2){inset:55% 40% -15% -10%;border-radius:40px;transform:rotate(18deg);background:#0b6b57;opacity:.75}`
  },
  playful: {
    fits: "kids, pets, events, hobbies, makers, sweets",
    bg: "#fffaf0", ink: "#24173f", muted: "#5d5175", band: "#ffe9a8", accent: "#c2256f", onAccent: "#ffffff", deep: "#3d2176", onDeep: "#fff6dd",
    display: SANS, weight: 800, radius: "22px",
    css: `h1{letter-spacing:-.03em}.art{border-radius:36px;transform:rotate(2.5deg)}.art i:nth-child(1){inset:8% 8% auto 52%;aspect-ratio:1;border-radius:50%;background:#ff8f5a}.art i:nth-child(2){inset:auto 50% 6% 6%;aspect-ratio:1;border-radius:28% 72% 60% 40%/50% 40% 60% 50%;background:#7a4fe0}.points li:nth-child(2){transform:rotate(-1deg)}`
  },
  calm: {
    fits: "wellbeing, nature, home, travel, crafts, beauty",
    bg: "#f6f5f0", ink: "#26302a", muted: "#58645b", band: "#e6e9df", accent: "#4a6146", onAccent: "#ffffff", deep: "#2f3f33", onDeep: "#f3f5ec",
    display: SERIF, weight: 500, radius: "999px",
    css: `.hero .wrap{grid-template-columns:1fr;text-align:center;justify-items:center}.hero .lead{margin-inline:auto}.art{width:100%;aspect-ratio:21/8;border-radius:32px}.art .big{inset:8% 34%}.art .tag{width:9%;padding:2.2%}.art .one{top:16%;right:22%}.art .two{bottom:16%;left:22%}.art i:nth-child(1){inset:34% -10% -60% 30%;border-radius:50%;background:#8fa586}.art i:nth-child(2){inset:48% 40% -70% -15%;border-radius:50%;background:#4a6146;opacity:.8}.points li{border-radius:24px}`
  }
} satisfies Record<string, DraftTheme>;
export type DraftThemeId = keyof typeof DRAFT_THEMES;
export const DRAFT_THEME_IDS = Object.keys(DRAFT_THEMES) as DraftThemeId[];

// ---------- What the model may answer ----------

export interface DraftText {
  lang: DraftLang;
  name: string;
  headline: string;
  subline: string;
  /** The large picture: what the business is about */
  icon: DraftIcon;
  points: { title: string; text: string; icon: DraftIcon }[];
  button: string;
  signup: string;
  theme: DraftThemeId;
  /** The steps after the first message (start-first-week.ts); null: the plain ones */
  week: DraftWeek[] | null;
}

/** The longest each field may be (characters). */
export const DRAFT_MAX = { name: 32, headline: 64, subline: 200, title: 48, text: 150, button: 32, signup: 130 } as const;
const FIELDS = ["lang", "name", "headline", "subline", "points", "button", "signup", "theme", "icon", "week"];
/** A picture we don't have (the only field that isn't worth asking again for) */
const icon = (v: unknown, or: DraftIcon): DraftIcon => (isDraftIcon(v) ? v : or);

/** Control, direction and zero-width characters */
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/;
/** Markup, code and quoting of it */
const MARKUP = /[<>{}[\]\\`|=~^*_#]/;
/** An address: a scheme, an @, or a dot inside a word ("shop.example") */
const ADDRESS = /:\/\/|@|\bwww\b|[\p{L}\p{N}]\.[\p{L}]{2,}/u;
/** Money, percentages, stars and other symbols */
const SYMBOL = /[\p{Sc}%‰\p{So}]/u;
const numbersIn = (s: string) => s.match(/\p{N}+/gu) ?? [];

/** One field as plain text, or why it isn't. known: the digits it may have. */
function plain(v: unknown, max: number, known: ReadonlySet<string>): string | { error: string } {
  if (typeof v !== "string") return { error: "not text" };
  const s = v.normalize("NFC").trim();
  if (!s) return { error: "empty" };
  if (s.length > max) return { error: `over ${max} characters` };
  if (HIDDEN.test(s)) return { error: "hidden characters" };
  if (MARKUP.test(s)) return { error: "markup" };
  if (ADDRESS.test(s)) return { error: "an address" };
  if (SYMBOL.test(s)) return { error: "a price or symbol" };
  if (numbersIn(s).some((n) => !known.has(n))) return { error: "a number" };
  if (!/\p{L}/u.test(s)) return { error: "no words" };
  return s;
}

export type DraftAnswer = { refuse: true } | { draft: DraftText } | { error: string };

/** The model's answer, checked. line: the visitor's own words (the only
 *  numbers the page may have are those in the business's name there, as in
 *  "Bakery 1900"). */
export function readDraftAnswer(raw: string, line: string): DraftAnswer {
  const text = String(raw ?? "");
  const from = text.indexOf("{");
  const to = text.lastIndexOf("}");
  if (from < 0 || to < from || text.length > 8000) return { error: "no JSON" };
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(text.slice(from, to + 1));
  } catch {
    return { error: "no JSON" };
  }
  if (!o || typeof o !== "object" || Array.isArray(o)) return { error: "no object" };
  if (o.refuse !== undefined) return o.refuse === true ? { refuse: true } : { error: "refuse" };
  const extra = Object.keys(o).filter((k) => !FIELDS.includes(k));
  if (extra.length) return { error: "fields we don't have" };
  if (!(DRAFT_LANGS as readonly unknown[]).includes(o.lang)) return { error: "lang" };
  if (typeof o.theme !== "string" || !(DRAFT_THEME_IDS as string[]).includes(o.theme)) return { error: "theme" };

  const typed = new Set(numbersIn(line));
  const name = plain(o.name, DRAFT_MAX.name, typed);
  if (typeof name !== "string") return { error: `name: ${name.error}` };
  const known = new Set(numbersIn(name));
  const out: Record<string, string> = {};
  for (const k of ["headline", "subline", "button", "signup"] as const) {
    const t = plain(o[k], DRAFT_MAX[k], known);
    if (typeof t !== "string") return { error: `${k}: ${t.error}` };
    out[k] = t;
  }
  if (!Array.isArray(o.points) || o.points.length !== 3) return { error: "points: three" };
  const points: DraftText["points"] = [];
  for (const p of o.points as Record<string, unknown>[]) {
    if (!p || typeof p !== "object" || Object.keys(p).some((k) => k !== "title" && k !== "text" && k !== "icon")) return { error: "points: title, text and icon" };
    const title = plain(p.title, DRAFT_MAX.title, known);
    if (typeof title !== "string") return { error: `points: ${title.error}` };
    const body = plain(p.text, DRAFT_MAX.text, known);
    if (typeof body !== "string") return { error: `points: ${body.error}` };
    points.push({ title, text: body, icon: icon(p.icon, "check") });
  }
  return { draft: { lang: o.lang as DraftLang, name, headline: out.headline, subline: out.subline, points, button: out.button, signup: out.signup, theme: o.theme as DraftThemeId, icon: icon(o.icon, "sparkles"), week: readWeek(o.week, (v, max) => plain(v, max, known)) } };
}

// ---------- The page ----------

/** The whole page (apps/site/index.html). turnstile: our widget's site key,
 *  where it is on. */
export function draftPageHTML(d: DraftText, o: { turnstile?: string | null } = {}): string {
  const t: DraftTheme = DRAFT_THEMES[d.theme];
  const w = WORDS[d.lang];
  const e = escapeHtml;
  const key = o.turnstile && /^[A-Za-z0-9_-]{1,80}$/.test(o.turnstile) ? o.turnstile : null;
  // Two small pictures beside the large one, not the same again
  const tags = d.points.map((p) => p.icon).filter((x, i, all) => x !== d.icon && all.indexOf(x) === i).slice(0, 2).map((x, i) => `<span class="tag ${i ? "two" : "one"}">${iconSVG(x)}</span>`).join("");
  // A long headline a size down: three lines or so, not six
  const size = d.headline.length > 44 ? "clamp(2.1rem, 4.5vw, 3.3rem)" : "clamp(2.4rem, 5.6vw, 4.2rem)";
  return `<!doctype html>
<html lang="${w.html}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${e(d.name)}: ${e(d.headline)}</title>
<meta name="description" content="${e(d.subline)}">
<style>
:root {
  --bg: ${t.bg}; --ink: ${t.ink}; --muted: ${t.muted}; --band: ${t.band};
  --accent: ${t.accent}; --on-accent: ${t.onAccent}; --deep: ${t.deep}; --on-deep: ${t.onDeep};
  --font: ${SANS};
  --display: ${t.display};
  --radius: ${t.radius}; --max: 70rem;
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--ink); font: 17px/1.6 var(--font); }
a { color: inherit; }
.wrap { max-width: var(--max); margin: 0 auto; padding: 0 1.5rem; }
header .wrap { display: flex; gap: 1rem; align-items: center; justify-content: space-between; padding-block: 1.1rem; }
.logo { font: ${t.weight} 1.3rem/1.2 var(--display); text-decoration: none; overflow-wrap: anywhere; }
.btn { display: inline-block; background: var(--accent); color: var(--on-accent); border: 0; border-radius: var(--radius); padding: .85rem 1.5rem; font: 600 1rem/1.3 var(--font); text-decoration: none; text-align: center; cursor: pointer; transition: transform .2s, box-shadow .2s; }
.btn:hover { transform: translateY(-2px); box-shadow: 0 8px 20px rgb(0 0 0 / .18); }
header .btn { padding: .6rem 1.1rem; font-size: .92rem; }
h1, h2, h3 { font-family: var(--display); font-weight: ${t.weight}; line-height: 1.1; margin: 0; overflow-wrap: break-word; text-wrap: balance; }
h1 { font-size: ${size}; }
h2 { font-size: clamp(1.7rem, 3.6vw, 2.6rem); }
h3 { font-size: 1.25rem; line-height: 1.25; }
.lead { font-size: 1.2rem; color: var(--muted); max-width: 36rem; margin: 1.25rem 0 2rem; text-wrap: pretty; }
.hero .wrap { display: grid; gap: 3rem; grid-template-columns: 1.25fr 1fr; align-items: center; padding-block: clamp(2.5rem, 7vw, 5.5rem); }
.art { position: relative; overflow: hidden; aspect-ratio: 1 / 1; background: var(--band); }
.art i { position: absolute; display: block; }
.art span { position: absolute; display: grid; }
.art svg { width: 100%; height: 100%; }
.art .big { inset: 19%; color: var(--ink); }
.art .big svg { stroke-width: 1.15; }
.art .tag { width: 23%; aspect-ratio: 1; padding: 5.5%; border-radius: 50%; background: var(--bg); color: var(--accent); box-shadow: 0 10px 30px rgb(0 0 0 / .14); }
.art .one { top: 9%; right: 8%; }
.art .two { bottom: 8%; left: 8%; }
.band { background: var(--band); }
.band .wrap { padding-block: clamp(2.5rem, 6vw, 4.5rem); }
.points { display: grid; gap: 1.25rem; grid-template-columns: repeat(3, 1fr); list-style: none; padding: 0; margin: 0; }
.points li { background: var(--bg); border-radius: min(var(--radius), 22px); padding: 1.6rem; }
.points span { display: grid; width: 3.1rem; height: 3.1rem; padding: .7rem; border-radius: min(var(--radius), 18px); background: var(--accent); color: var(--on-accent); margin-bottom: 1.1rem; }
.points p { margin: .5rem 0 0; color: var(--muted); }
.join { background: var(--deep); color: var(--on-deep); }
.join .wrap { display: grid; gap: 1.75rem; justify-items: center; text-align: center; padding-block: clamp(3rem, 8vw, 5.5rem); }
.join h2 { max-width: 40rem; }
form { display: flex; flex-wrap: wrap; justify-content: center; gap: .7rem; width: 100%; max-width: 34rem; }
input[type=email] { flex: 1 1 15rem; min-width: 0; padding: .85rem 1.1rem; border: 1px solid rgb(0 0 0 / .25); border-radius: var(--radius); font: inherit; background: #fff; color: #111; }
form .btn { flex: 0 1 auto; }
footer { color: var(--muted); font-size: .9rem; padding-block: 1.6rem; }
${t.css}
@media (max-width: 760px) {
  .hero .wrap { grid-template-columns: 1fr; gap: 2.25rem; }
  .art { aspect-ratio: 4 / 3; }
  .art .big { inset: 14% 22%; }
  .art .tag { width: 18%; padding: 4.4%; }
  .points, .points li { grid-template-columns: 1fr !important; }
  header .btn { display: none; }
  form .btn { flex: 1 1 100%; }
}
@media (prefers-reduced-motion: no-preference) {
  .hero .wrap > * { animation: rise .45s ease-out both; }
  .hero .wrap > :nth-child(2) { animation-delay: .1s; }
}
@keyframes rise { from { opacity: 0; translate: 0 16px; } }
</style>${key ? `\n<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>` : ""}
</head>
<body>
<header><div class="wrap">
  <a class="logo" href="/">${e(d.name)}</a>
  <a class="btn" href="#join">${e(d.button)}</a>
</div></header>
<main>
<section class="hero"><div class="wrap">
  <div>
    <h1>${e(d.headline)}</h1>
    <p class="lead">${e(d.subline)}</p>
    <a class="btn" href="#join">${e(d.button)}</a>
  </div>
  <div class="art" aria-hidden="true"><i></i><i></i><span class="big">${iconSVG(d.icon)}</span>${tags}</div>
</div></section>
<section class="band"><div class="wrap">
  <ul class="points">
${d.points.map((p) => `    <li><span>${iconSVG(p.icon)}</span><h3>${e(p.title)}</h3><p>${e(p.text)}</p></li>`).join("\n")}
  </ul>
</div></section>
<section class="join" id="join"><div class="wrap">
  <h2>${e(d.signup)}</h2>
  <form method="post" action="/signup">
    <input type="email" name="email" required maxlength="200" autocomplete="email" placeholder="${e(w.placeholder)}" aria-label="${e(w.email)}">
    <button class="btn" type="submit">${e(d.button)}</button>${key ? `\n    <div class="cf-turnstile" data-sitekey="${key}"></div>` : ""}
  </form>
</div></section>
</main>
<footer><div class="wrap">${e(d.name)}</div></footer>
</body>
</html>
`;
}
