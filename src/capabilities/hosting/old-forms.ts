// Old sign-up forms that save nothing (Jan, 16 December 2026). Our old
// builder made pages with a form that posts to the page itself
// (action="#signup", action="", no action), or has no method (the address
// ends up in the URL). A site served from files takes one post, POST
// /signup (static-signups.ts), so those visitors were lost. When such a page
// is served, its form is pointed at /signup: there is one way to save, with
// its honeypots, limits, Turnstile and double opt-in. The founder's file
// never changes, and a page without such a form goes out untouched.
//
// A form is changed only when all of this is so; in doubt it stays as it is
// (its post is answered 405, "this form can't be sent"):
// - it posts to an HTML page of this site, or has no method and no other
//   target: never a form with a target of its own (a mailto:, another site,
//   an /api path), never an explicit method="get";
// - exactly one email field, a submit button, and else only plain fields
//   that have a name (what a visitor typed may not get lost);
// - nothing sensitive: no password, file, search or date field, no field
//   called like a card, bank account, ID, password or birth date;
// - it isn't a login, search, unsubscribe or payment form;
// - a newsletter field is a tick box that isn't ticked yet;
// - no script handles it: not on the form, and no script in the page that
//   sends something itself or cancels a submit. (A script file we don't read:
//   one that handles the form cancels the browser's own sending, and then
//   what is changed here does nothing.) onsubmit="return false" on a page
//   without any script only blocks the form: taken off.
// Not streamed: the file is in memory already, and what comes later in the
// page decides. Loaded on every server, not behind late(): it runs on
// visitors' page views.
import { escapeHtml } from "../../platform/types";

/** Longer pages are served as they are (the longest old page is 65 KB) */
export const OLD_FORM_PAGE_CHARS = 1_000_000;
const MAX_FIELDS = 10;
const TURNSTILE_JS = "https://challenges.cloudflare.com/turnstile/v0/api.js";

const PLAIN = ["", "text", "email", "tel", "url", "number", "checkbox", "radio", "hidden"];
const BUTTONS = ["submit", "image", "button", "reset"];
/** Tested without accents, on a field's attributes and the form's labels */
const SENSITIVE =
  /passw|passcode|contrasen|\bsenha|wachtwoord|mot de passe|\bpin\b|credit.?(card|kaart)|kredit.?karte|(card|karten?|kaart).?(no\b|num|holder|exp)|\bcc.?(num|name|exp|csc)|\bcv[vc]|tarjeta|cartao|carte (bancaire|de cred)|carta di cred|iban|account.?(no\b|num)|bank.?account|routing|sort.?code|rekening|passport|paspoort|pasaporte|passaporte?|ausweis|social.?sec|\b(ssn|bsn|cpf|dni|nif|curp|aadhaar|dob)\b|burgerservice|national.?id|\bid.?(no\b|num|card)|identity.?(card|no\b|num|doc)|identiteit|documento de ident|carte d.?ident|driver.{0,3}licen|tax.?(id|no\b|num)|birth|geburt|geboorte|nacimiento|nascimento|naissance|nascita/i;
/** Tested on the form's own attributes and its buttons */
const OTHER_KIND =
  /\b(log|sign)[ _-]?in\b|einloggen|inloggen|iniciar ses|connexion|se connecter|fazer login|\bsearch|\bsuche|zoeken|buscar|recherche|unsubscribe|opt.?out|abmelden|uitschrijven|desabonn|desinscri|darse de baja|cancelar|descadastr|disiscri|\bpay\b|donat|check-?out|delete/i;
const SENDS = /\bfetch\s*\(|XMLHttpRequest|sendBeacon|axios|\.ajax|\$\.post|emailjs|\.(request)?submit\s*\(/i;
const CANCELS = /^\s*(return false|(event|e)\.preventDefault\(\))\s*;?\s*(return false\s*;?)?\s*$/;
const HANDLER = /submit|click|^(data-)?hx-/i;

type Attrs = Record<string, string>;
interface Form { a: Attrs; fields: Attrs[]; words: string; buttons: string; submits: boolean; odd: boolean; closed: boolean; widget: boolean }

export interface OldFormPage {
  url: URL;
  /** Whether a path of this site is one of its HTML pages */
  isPage(pathname: string): boolean;
  /** Our Turnstile widget, where /signup asks for its token */
  siteKey?: string | null;
}

/** Text as it is compared: entities of letters read, without accents. */
const plain = (s: string) =>
  s
    .replace(/&([a-z])(acute|grave|circ|tilde|uml|cedil);/gi, "$1")
    .replace(/&#(\d{1,6});/g, (_, n) => String.fromCodePoint(Number(n)))
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/_/g, " ");
const isEmail = (a: Attrs) => a.type === "email" || (PLAIN.includes(a.type) && /e-?mail/i.test(a.name || ""));
const typeOf = (a: Attrs) => (a.type || "").trim().toLowerCase();

/** The page with its old sign-up forms pointed at /signup, or the same text. */
export async function saveOldForms(html: string, p: OldFormPage): Promise<string> {
  if (html.length > OLD_FORM_PAGE_CHARS || !/<form\b/i.test(html) || !/e-?mail/i.test(html)) return html;
  try {
    const { forms, change } = await read(html, p);
    return change.size ? await write(html, p, forms, change) : html;
  } catch (e) {
    console.error("old forms: page served as it is", String(e).slice(0, 200));
    return html;
  }
}

async function read(html: string, p: OldFormPage): Promise<{ forms: Form[]; change: Set<Form> }> {
  const forms: Form[] = [];
  let open: Form | null = null;
  let code = "";
  let scripts = false;
  let js = false;
  let leave = false;
  const attrs = (el: Element): Attrs => Object.fromEntries([...(el.attributes as unknown as Iterable<[string, string]>)]);
  const field = (el: Element) => {
    const a = attrs(el);
    if (!open) return void (leave ||= "form" in a);
    a.type = typeOf(a);
    const button = el.tagName === "button" || BUTTONS.includes(a.type);
    if ("form" in a || Object.keys(a).some((k) => HANDLER.test(k) || (button && k.startsWith("formaction")) || (button && k.startsWith("formmethod")))) open.odd = true;
    if (button) {
      open.submits ||= el.tagName === "button" ? !["button", "reset"].includes(a.type) : ["submit", "image"].includes(a.type);
      open.buttons += ` ${a.value || ""} ${a["aria-label"] || ""}`;
    } else {
      if (el.tagName !== "input") a.type = "";
      open.fields.push(a);
      open.words += ` ${[a.name, a.id, a.placeholder, a["aria-label"], a.title, a.autocomplete].filter(Boolean).join(" ")}`;
    }
  };
  await new HTMLRewriter()
    .on("base, meta[http-equiv='content-security-policy' i]", { element: () => void (leave = true) })
    .on("form", {
      element(el) {
        // A form in a form: what belongs to which isn't ours to guess
        if (open) return void (leave = true);
        const form: Form = { a: attrs(el), fields: [], words: "", buttons: "", submits: false, odd: false, closed: false, widget: false };
        forms.push((open = form));
        el.onEndTag(() => {
          form.closed = true;
          open = null;
        });
      }
    })
    .on("input, select, textarea, button", { element: field })
    .on("form .cf-turnstile", { element: () => void (open && (open.widget = true)) })
    .on("form label", { text: (t) => void (open && (open.words += t.text + (t.lastInTextNode ? " " : ""))) })
    .on("form button", { text: (t) => void (open && (open.buttons += t.text)) })
    .on("script", {
      element(el) {
        const type = typeOf(attrs(el));
        js = !type || type === "module" || type.includes("javascript");
        scripts ||= js;
      },
      text: (t) => void (js && (code += t.text))
    })
    .transform(new Response(html))
    .arrayBuffer();
  if (leave || SENDS.test(code) || (/submit/i.test(code) && code.includes("preventDefault"))) return { forms, change: new Set() };
  // A form without a method: the page may read what it puts in the URL
  const readsQuery = /location\.search|URLSearchParams/.test(code);
  return { forms, change: new Set(forms.filter((f) => isOldSignup(f, p, scripts, readsQuery))) };
}

function isOldSignup(f: Form, p: OldFormPage, scripts: boolean, readsQuery: boolean): boolean {
  const { a, fields } = f;
  if (!f.closed || f.odd || !f.submits || fields.length > MAX_FIELDS) return false;
  // Where it goes now: nowhere that takes a post
  const action = (a.action || "").trim();
  const self = !action || action.startsWith("#");
  const method = (a.method || "").trim().toLowerCase();
  if (method ? method !== "post" : !self || readsQuery) return false;
  if (!self) {
    const to = URL.canParse(action, p.url) ? new URL(action, p.url) : null;
    if (!to || to.origin !== p.url.origin || /^\/signup\/?$/.test(to.pathname) || !p.isPage(to.pathname)) return false;
  }
  if (a.target && a.target.toLowerCase() !== "_self") return false;
  if (Object.keys(a).some((k) => HANDLER.test(k) && !(k === "onsubmit" && !scripts && CANCELS.test(a[k])))) return false;
  // What it asks
  if (fields.filter(isEmail).length !== 1) return false;
  for (const x of fields) {
    if (!PLAIN.includes(x.type)) return false;
    if (!x.name && !isEmail(x)) return false;
    if (x.name?.toLowerCase() === "newsletter" && (x.type !== "checkbox" || "checked" in x)) return false;
  }
  return !SENSITIVE.test(plain(f.words)) && !OTHER_KIND.test(plain([f.buttons, action, a.id, a.class, a.name, a.role, a["aria-label"]].join(" ")));
}

async function write(html: string, p: OldFormPage, forms: Form[], change: Set<Form>): Promise<string> {
  let n = 0;
  let open: Form | null = null;
  let js = html.includes(TURNSTILE_JS);
  return new HTMLRewriter()
    .on("form", {
      element(el) {
        const form = forms[n++];
        if (!change.has(form)) return;
        open = form;
        el.onEndTag(() => void (open = null));
        el.setAttribute("action", "/signup");
        el.setAttribute("method", "post");
        // Read as a plain form post (static-signups.ts)
        for (const k of ["enctype", "accept-charset", "onsubmit"]) if (k in form.a) el.removeAttribute(k);
        // Shown only when the visitor has to do something: the page keeps its looks
        if (p.siteKey && !form.widget) {
          el.append(`<div class="cf-turnstile" data-sitekey="${escapeHtml(p.siteKey)}" data-appearance="interaction-only"></div>` + (js ? "" : `<script src="${TURNSTILE_JS}" async defer></script>`), { html: true });
          js = true;
        }
      }
    })
    .on("input", {
      element(el) {
        // The browser sends nothing for a field without a name
        if (open && isEmail({ type: typeOf({ type: el.getAttribute("type") || "" }), name: el.getAttribute("name") || "" }) && !/email/i.test(el.getAttribute("name") || "")) el.setAttribute("name", "email");
      }
    })
    .transform(new Response(html))
    .text();
}
