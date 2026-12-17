// The sign-up form's index.js (skills/start-my-business/signup-form.md):
// the website as a small worker app whose /signup is its own code, so it
// runs without a saved card. One source: readSkill (and the skill's
// resource) serve it as start-my-business/signup-index.js (mcp-skills.ts),
// the checks run it (newsletter-test.ts). Its files are served before the
// code (openpolsia.json SIGNUP_SETTINGS: the app folder as its assets), so
// pages never count toward the free daily limit; only a form post runs it.
// OpenPolsia's part is subscribe() (the newsletter's double opt-in and
// Turnstile, newsletter.ts); the rest is plain code the founder owns: the
// address checked, one row per address in the signups table (the one
// whoami and queryAppDb read), the hidden _gotcha field, 5 a visitor a day
// (a salted hash of the IP address, kept for the day; signup_visits, not
// handleSignup's signup_limit, whose columns differ), a thank-you page in
// the page's language.

/** apps/site/index.js */
export const SIGNUP_WORKER_TEMPLATE = `import { DurableObject } from "cloudflare:workers";
import { serveFiles, subscribe } from "./__openpolsia.js";

// The page's language and words; CONSENT: the newsletter box's label, word for word
const LANG = "en";
const CONSENT = "Email me news now and then. Unsubscribe any time.";
const TEXT = {
  thanks: "Thanks! You're on the list.",
  confirm: "Thanks! Check your inbox and confirm your subscription (the email may take a few minutes).",
  robot: "Thanks, you're signed up. For the newsletter, tick \\"I'm not a robot\\" and send the form again.",
  invalid: "Please enter a valid email address.",
  later: "Too many sign-ups today. Please try again tomorrow."
};

// The files are served before this code (openpolsia.json "assets"); a form
// posted to /signup is kept in the signups table, one row per address
export class App extends DurableObject {
  async fetch(request) {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/signup") return serveFiles(request);
    const form = await request.formData().catch(() => new FormData());
    const field = (k) => String(form.get(k) || "").trim();
    if (field("_gotcha")) return answer(TEXT.thanks); // the hidden field: only bots fill it
    const email = field("email").toLowerCase();
    if (email.length > 254 || !/^[^\\s@]+@[^\\s@]+\\.[^\\s@]{2,}$/.test(email)) return answer(TEXT.invalid, 400);
    // At most 5 a visitor a day: the IP address only as a salted hash, kept for the day
    const sql = this.ctx.storage.sql;
    const day = new Date().toISOString().slice(0, 10);
    sql.exec("CREATE TABLE IF NOT EXISTS signup_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    sql.exec("INSERT INTO signup_meta VALUES ('salt', ?) ON CONFLICT (key) DO NOTHING", crypto.randomUUID());
    const [{ value: salt }] = sql.exec("SELECT value FROM signup_meta WHERE key = 'salt'").toArray();
    const visitor = await sha256(salt + day + (request.headers.get("cf-connecting-ip") || ""));
    sql.exec("CREATE TABLE IF NOT EXISTS signup_visits (day TEXT, visitor TEXT, n INTEGER, PRIMARY KEY (day, visitor))");
    sql.exec("DELETE FROM signup_visits WHERE day < ?", day);
    const [{ n }] = sql.exec("INSERT INTO signup_visits VALUES (?, ?, 1) ON CONFLICT (day, visitor) DO UPDATE SET n = n + 1 RETURNING n", day, visitor).toArray();
    if (n > 5) return answer(TEXT.later, 429);
    let ref = null; // the page's ?ref= tag
    try { ref = new URL(request.headers.get("referer")).searchParams.get("ref")?.toLowerCase().slice(0, 40) || null; } catch {}
    sql.exec("CREATE TABLE IF NOT EXISTS signups (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE, name TEXT, ref TEXT, created_at TEXT NOT NULL)");
    const added = sql.exec("INSERT INTO signups (email, name, ref, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (email) DO NOTHING RETURNING id", email, field("name").slice(0, 100) || null, ref, new Date().toISOString()).toArray().length > 0;
    // The newsletter box: OpenPolsia checks Turnstile and emails the confirmation link
    const listed = field("newsletter") ? await subscribe(request, { email, consent: CONSENT, form: "signup", ref, token: field("cf-turnstile-response") }) : null;
    const res = answer(listed === "pending" ? TEXT.confirm : listed === "robot" ? TEXT.robot : TEXT.thanks);
    if (added) res.headers.set("x-openpolsia-signup", "1"); // the founder hears of it
    return res;
  }
}

async function sha256(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function answer(text, status = 200) {
  const page = \`<!doctype html><html lang="\${LANG}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>\${text}</title><body style="font:18px system-ui;max-width:32rem;margin:20vh auto;padding:1rem;text-align:center"><p>\${text}</p><p><a href="/">&larr;</a></p></body></html>\`;
  return new Response(page, { status, headers: { "content-type": "text/html;charset=utf-8", "cache-control": "no-store" } });
}
`;

/** apps/site/openpolsia.json: the app folder's files before the code */
export const SIGNUP_SETTINGS = `{"assets": {"directory": "."}}`;
