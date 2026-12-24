// The form with a website or social URL, and the sign-in window it opens:
// one source for the home page (public/mcp.html, landing.ts) and the door
// pages (for-doors.ts, for-teams.ts; the page shell adds the window:
// site-kit.ts page).
//
// The home page's (homeForm) goes on to the interview with their own AI
// (first-run.ts; hidden field to), whose first message then has the address:
// most who sign up never connect an AI, and this way we know who they are
// (Jan, 19 Dec 2026; from 18 to 19 Dec it was a Start button without a
// field). Under it a link for who has no website: the same, no address. The
// door pages' form goes to the waiting list (Jan calls those).
//
// The form (POST /waitlist, waitlist.ts): a website or social URL (LinkedIn
// first), and GO. The field says so above it and looks like one for a web
// address; browsers and password managers are told not to offer an email
// address in it. An email address typed there anyway: the field turns red,
// "We need a website or social, no email" under it, GO off and Enter does
// nothing: no way on with it (Jan, 16 Dec 2026). Without a script the server
// refuses it the same way (waitlist.ts).
//
// The window (<dialog>): the ways to sign in (sign-in-choices.ts), opened by
// GO and by the home page's Sign in. Nothing is asked of the
// server before one of them is pressed. GO then posts the form (the address
// goes in the server's cookie, as ever; never in a link) and opens the
// window when the server took it. Sign in first asks whether they are signed
// in already. Not inside an app's browser (in-app.ts: Google refuses there),
// not without a script or <dialog>, not when the server doesn't answer: then
// each is the plain form or link it is, on to /sign-in.
import { EMAIL_TYPED } from "../email-typed";
import { IN_APP_SOURCE } from "../in-app";
import { stringsOf, type Lang } from "../strings";
import { escapeHtml as esc } from "../types";
import { SIGN_IN_CHOICES_CSS, signInChoices } from "./sign-in-choices";

export interface JoinField {
  placeholder: string;
  /** More examples, shown in turn (the home page's scenes) */
  examples?: string[];
  /** What was sent, shown again */
  value?: string;
  /** What is wrong with it */
  error?: string;
  /** On to the interview after signing in, not the waiting list */
  interview?: boolean;
  /** Where it posts; none: the waiting list (the interview's own field, first-run.ts) */
  action?: string;
}

/** The field's examples, the first one its placeholder: one each for
 *  Instagram, LinkedIn and TikTok, with the language's example name */
export function fieldExamples(lang: Lang): string[] {
  const n = stringsOf(lang).landing.phName;
  return [`instagram.com/${n}`, `linkedin.com/in/${n}`, `tiktok.com/@${n}`];
}

/** The form with what goes under it */
export function joinForm(lang: Lang, v: JoinField): string {
  const s = stringsOf(lang).landing;
  // (an email address sent there: counted by the server already)
  return `<div class="joins"><form class="join" method="post" action="${esc(v.action ?? "/waitlist")}" novalidate>
      <input type="hidden" name="lang" value="${lang}"><input type="hidden" name="was" value="${v.error === s.isEmail ? "counted" : ""}">${v.interview ? `<input type="hidden" name="to" value="interview">` : ""}
      <div class="hp" aria-hidden="true"><label>Leave this empty <input name="op_hp" tabindex="-1" autocomplete="off"></label></div>
      <label for="w-url">${esc(s.url)}</label>
      <span class="f"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.4 2.6 3.7 5.6 3.7 9s-1.3 6.4-3.7 9c-2.4-2.6-3.7-5.6-3.7-9S9.6 5.6 12 3z"/></svg><input id="w-url" name="url" type="url" inputmode="url" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" data-1p-ignore data-bwignore data-lpignore="true" data-form-type="other" required maxlength="300" placeholder="${esc(v.placeholder)}"${v.examples ? ` data-ph="${esc(v.examples.join("|"))}"` : ""} value="${esc(v.value ?? "")}"${v.error ? ' aria-invalid="true"' : ""} aria-describedby="w-err"></span>
      <button class="cta" type="submit">${esc(s.cta)}<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5"/></svg></button>
    </form>
    <p class="err" id="w-err" role="alert" data-email="${esc(s.isEmail)}"${v.error ? "" : " hidden"}>${esc(v.error ?? "")}</p></div>`;
}

/** The home page's: the form and its note. No way past the field: we
 *  always want a social (or website) to learn who they are (Jan, 23 Dec 2026) */
export function homeForm(lang: Lang, v: JoinField): string {
  const s = stringsOf(lang).landing;
  return `${joinForm(lang, { ...v, interview: true })}
    <p class="snote">${esc(s.startNote)}</p>`;
}
/** Back to the field, in a bar at the bottom of a phone's screen once the
 *  form has scrolled out of view (Matt, 18 Dec 2026: watching the demo, you
 *  lose the button). Its look and its script: public/mcp.html */
export const stickyStart = (lang: Lang): string => `<div class="sticky-start" id="sticky-start"><a class="cta start" href="#w-url">${esc(stringsOf(lang).landing.start)}<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5"/></svg></a></div>`;
/** (first-run.ts FIRST_RUN_PATH: not imported, so this page's code stays small) */
const FIRST_RUN = "/start/interview";

/** Its look. The colours are the page's: --j-text (the label and what goes
 *  under it), --j-bg, --j-ink, --j-ph and --j-line (the field), --j-ring */
export const JOIN_FORM_CSS = `
.joins{flex:1 1 100%;min-width:0}
.joins>*{max-width:560px}
.join{display:flex;flex-wrap:wrap;gap:8px;font-family:var(--sans)}
.join label[for]{flex:1 0 100%;font-size:16px;font-weight:600;line-height:1.35;color:var(--j-text)}
.join .f{position:relative;flex:1 1 0;min-width:0;display:block}
.join .f svg{position:absolute;left:18px;top:50%;width:20px;height:20px;transform:translateY(-50%);fill:none;stroke:var(--j-ph);stroke-width:1.8;pointer-events:none}
.join .f input{width:100%;min-width:0;font:inherit;font-size:17px;line-height:22px;color:var(--j-ink);background:var(--j-bg);border:1px solid var(--j-line);border-radius:999px;padding:15px 20px 15px 46px;outline:none;-webkit-appearance:none;appearance:none}
.join .f input::placeholder{color:var(--j-ph);opacity:1}
.join .f input:focus{border-color:var(--forest);box-shadow:0 0 0 3px var(--j-ring)}
.join .cta{flex:none}
.join .cta[aria-busy]{opacity:.6}
.join .cta:disabled{opacity:.4;cursor:not-allowed}
.join .f input[aria-invalid=true]{border-color:#c4362c;box-shadow:0 0 0 3px rgba(196,54,44,.18)}
.join .f input[aria-invalid=true]+svg,.join .f:has(input[aria-invalid=true]) svg{stroke:#c4362c}
.join a.cta{height:56px;padding:0 34px;font-size:18px;text-decoration:none}
.snote{margin:12px 0 0;font:16px/1.45 var(--sans);color:var(--j-text)}
.err[hidden]{display:none}
.err{margin:12px 0 0;font:600 15px/1.45 var(--sans);color:#b3261e}
@media (prefers-color-scheme:dark){.join .f input[aria-invalid=true]{border-color:#ff8a7e;box-shadow:0 0 0 3px rgba(255,138,126,.2)}.join .f:has(input[aria-invalid=true]) svg{stroke:#ff8a7e}.err{color:#ff9d92}}
.hp{position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden}
@media (max-width:420px){.join .f input{font-size:16px;padding:14px 14px 14px 42px}.join .f svg{left:15px;width:18px;height:18px}.join .cta{padding:0 18px}}
`;

/** The window. Microsoft when it is on where the page is served. Its next
 *  is set by what opens it (the script); without one: the waiting list's.
 *  So is its way (sign-in.ts entryOf): nav-signin from Sign in, door-<the
 *  page's last path part> from a door page's GO, none from the home page's
 *  GO (the server knows that one by its link) */
export function signInWindow(lang: Lang): string {
  const s = stringsOf(lang);
  return `<dialog class="si" id="si" aria-label="${esc(s.signIn.title)}" data-app="${esc(IN_APP_SOURCE)}">
${signInChoices({ lang, action: "/sign-in", next: "/waitlist/thanks", microsoft: "block", way: "" })}
<button type="button" class="si-x" aria-label="${esc(s.landing.close)}"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg></button>
</dialog>`;
}

/** Its look (needs --paper or --card, --ink, --muted, --rule and --forest).
 *  Near the top on a phone, so its keyboard never covers the field */
export const SIGN_IN_WINDOW_CSS = `
.si{position:fixed;inset:0;margin:auto;width:min(384px,calc(100vw - 32px));height:max-content;max-height:calc(100dvh - 24px);overflow:auto;overscroll-behavior:contain;padding:56px 24px 20px;border:1px solid var(--rule);border-radius:20px;background:var(--card);color:var(--ink);text-align:left;box-shadow:0 30px 80px rgba(0,0,0,.35);font-family:var(--sans)}
.si:not([open]){display:none}
.si::backdrop{background:rgba(10,10,8,.55)}
.si-x{position:absolute;top:10px;right:10px;display:grid;place-items:center;width:40px;height:40px;border:0;border-radius:999px;background:none;color:var(--muted);cursor:pointer}
.si-x:hover{color:var(--ink);background:var(--rule)}
.si-x:focus-visible{outline:2px solid var(--forest);outline-offset:-2px}
.si-x svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round}
@media (max-width:480px){.si{margin:max(12px,7dvh) auto auto;padding:52px 18px 18px}}
${SIGN_IN_CHOICES_CSS}
`;

/** The landing page's: a person is there (start-flow.ts countPerson), told
 *  once, at their first mouse move, touch, scroll or key. A page that only
 *  loads (a crawler, a preview) tells nothing; nor does one opened from our
 *  own pages, or on /mcp (the same page for a browser there: its loads aren't
 *  counted either). Only the site they came from goes along, not its page. */
export const PERSON_SCRIPT = `(function () {
  var from = "", on = ["pointermove", "pointerdown", "touchstart", "wheel", "keydown"];
  try { from = document.referrer ? new URL(document.referrer).origin : ""; } catch (e) {}
  if (navigator.webdriver || !window.fetch || !window.URLSearchParams || from === location.origin || /^\\/mcp/.test(location.pathname)) return;
  function person(e) {
    if (!e.isTrusted) return;
    on.forEach(function (t) { removeEventListener(t, person, true); });
    fetch("/api/start/person", { method: "POST", credentials: "same-origin", keepalive: true, body: new URLSearchParams({ from: from, utm_source: (new URLSearchParams(location.search).get("utm_source") || "").slice(0, 100), lang: document.documentElement.lang }) }).catch(function () {});
  }
  on.forEach(function (t) { addEventListener(t, person, { capture: true, passive: true }); });
})();`;

/** One script for both. No handlers in the markup; nothing from a server. */
export const JOIN_SCRIPT = `(function () {
  var d = document.getElementById("si"), f = document.querySelector("form.join"), u = document.getElementById("w-url");
  var err = document.getElementById("w-err"), b = f && f.querySelector(".cta");
  if (!d) return;
  // X's newer app says nothing of itself: its links come from t.co
  var app = new RegExp(d.getAttribute("data-app")).test(navigator.userAgent) || (/iPhone|iPad|Android/.test(navigator.userAgent) && /^https:\\/\\/(t\\.co|(mobile\\.)?(x|twitter)\\.com)\\//.test(document.referrer));
  var can = !app && typeof d.showModal === "function" && !!window.fetch && !!window.URLSearchParams;
  function open(next, way) {
    d.querySelectorAll("input[name=next]").forEach(function (i) { i.value = next; });
    d.querySelectorAll("input[name=way]").forEach(function (i) { i.value = way || ""; });
    document.documentElement.style.overflow = "hidden";
    if (!d.open) d.showModal();
    d.querySelector(".google").focus();
  }
  // Closing gives the focus back to what opened it (the dialog's own)
  d.addEventListener("close", function () { document.documentElement.style.overflow = ""; });
  d.addEventListener("click", function (e) {
    var r = d.getBoundingClientRect();
    if (e.target === d && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)) d.close();
    if (e.target.closest(".si-x")) d.close();
  });
  var other = d.querySelector(".other"), mail = d.querySelector("input[type=email]");
  // (a phone's keyboard only when they tap the field: Microsoft is under it)
  if (other) other.addEventListener("toggle", function () { if (other.open && d.open && !mail.value && matchMedia("(pointer: fine)").matches) mail.focus(); });
  // ---- Sign in, and the home page's way on without a website: signed in, on; else the window ----
  document.querySelectorAll("a[data-sign-in]").forEach(function (a) {
    if (can) a.addEventListener("click", function (e) {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button) return;
      e.preventDefault();
      var gone = false, t = setTimeout(go, 2500);
      function go() { if (!gone) { gone = true; location.href = a.href; } }
      fetch("/api/auth/get-session", { credentials: "same-origin", headers: { Accept: "application/json" } }).then(function (r) { return r.ok ? r.json() : Promise.reject(); }).then(function (s) {
        clearTimeout(t);
        if (gone) return;
        if (s && s.user) return go();
        gone = true;
        a.focus();
        var next = a.getAttribute("data-next") || "/dashboard";
        // Start: counted here (start-flow.ts START_PRESSED_PATH), no one named
        if (next === "${FIRST_RUN}" && !d.open) fetch("/api/start/pressed", { method: "POST", credentials: "same-origin", keepalive: true }).catch(function () {});
        open(next, "nav-signin");
      }).catch(function () { clearTimeout(t); go(); });
    });
  });
  // ---- The field: an email address there goes no further ----
  if (!f || !u || !err || !b) return;
  var EMAIL = ${EMAIL_TYPED.toString()}, NO_EMAIL = err.getAttribute("data-email");
  function say(text) { err.textContent = text; err.hidden = !text; }
  function post(body) { return fetch("/waitlist", { method: "POST", credentials: "same-origin", headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" }, body: body, keepalive: true }); }
  // Counted once: that it was an email address, not which
  function count() {
    if (f.elements.was.value === "counted" || !window.fetch || !window.URLSearchParams) return;
    f.elements.was.value = "counted";
    post(new URLSearchParams({ seen: "email", lang: f.elements.lang.value })).catch(function () {});
  }
  function look() {
    var is = EMAIL.test(u.value.trim());
    b.disabled = is;
    if (is) { say(NO_EMAIL); count(); }
    else if (err.textContent === NO_EMAIL) say("");
    if (is || !err.hidden) u.setAttribute("aria-invalid", "true"); else u.removeAttribute("aria-invalid");
    return is;
  }
  look();
  u.addEventListener("input", function () {
    if (err.textContent !== NO_EMAIL) say("");
    look();
  });
  f.addEventListener("submit", function (e) {
    // (Enter with an email address in it: nothing)
    if (look()) {
      e.preventDefault();
      u.focus();
      return;
    }
    if (!can) return;
    e.preventDefault();
    if (b.hasAttribute("aria-busy")) return;
    b.setAttribute("aria-busy", "true");
    post(new URLSearchParams(new FormData(f))).then(function (r) { return r.json(); }).then(function (r) {
      b.removeAttribute("aria-busy");
      if (r.go) location.href = r.go;
      else if (r.ok) { b.focus(); open(r.next || "/waitlist/thanks", r.next ? "" : "door-" + ((location.pathname.split("/").filter(Boolean).pop() || "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").slice(0, 40) || "home")); }
      else { say(r.error || ""); look(); u.focus(); }
    }).catch(function () { f.submit(); });
  });
})();`;
