// Old sign-up forms that save nothing (Jan, 16 December 2026). Our old
// builder made pages with a form that posts to the page itself
// (action="#signup", action="", no action), or has no method (the address
// ends up in the URL). A site served from files takes one post, POST
// /signup (static-signups.ts), so those visitors were lost. When such a page
// is served, its form is pointed at /signup: there is one way to save, with
// its honeypots, limits, Turnstile and double opt-in. The founder's file
// never changes, and a page without such a form goes out untouched.
//
// Only for a company whose owner we told, and who didn't say no
// (AppRecord.oldForms; platform/old-forms-gate.ts). The form's address is
// OLD_FORM_ACTION, so a page that is still open after a no saves nothing either.
//
// A form is taken over only when everything in it is known (words, names:
// below); anything else in it, and it stays as it is (its post is answered
// 405, "this form can't be sent"). So a password, a card, an ID number, health
// or a child's name stay out in every language, without a list of them:
// - it posts to an HTML page of this site, or has no method and no other
//   target: never a form with a target of its own (a mailto:, another site,
//   an /api path), never an explicit method="get";
// - exactly one email field; every other field is a plain one with a name in
//   NAMES, with words of its own (placeholder, label, text before it);
// - every word a visitor reads in the form (labels, notes, options,
//   placeholders) is in WORDS or TEXT; a word of one or two letters only from
//   SHORT, and never an ID's (IDS: "Your ID", "Seu RG");
// - the heading just before it, the paragraphs after that heading, and what
//   aria-describedby points to say nothing of what NEAR lists (a passport,
//   symptoms, a child, a login...): that prose is too free for a list of what
//   is known, so there it is the other way around;
// - nothing chosen beforehand (a ticked box or radio), and a yes (consent,
//   terms, marketing...) only as a tick box; a field called as a honeypot
//   only when out of sight;
// - its button says what a sign-up says: words in WORDS or ACTIONS, one of
//   them in SIGNS_UP ("Send" alone could be anything);
// - no script handles it: not on the form or around it, and no script in the
//   page that sends something itself or cancels a submit. (A script file we
//   don't read: one that handles the form cancels the browser's own sending,
//   and then what is changed here does nothing.) onsubmit="return false" on a
//   page without any script only blocks the form: taken off.
// Not streamed: the file is in memory already, and what comes later in the
// page decides. Behind late(): a server loads it with the first page that
// may have such a form, of a company that takes part (withSavedForms,
// static-signups.ts).
import { escapeHtml } from "../../platform/types";
import { OLD_FORM_ACTION } from "./app-serve";

const MAX_FIELDS = 10;
const TURNSTILE_JS = "https://challenges.cloudflare.com/turnstile/v0/api.js";

const PLAIN = ["", "text", "email", "tel", "url", "checkbox", "radio", "hidden"];
const BUTTONS = ["submit", "image", "button", "reset"];
const words = (s: string) => new Set(s.split(" "));
// All compared in lower case, without accents. Before adding a word: what
// does it mean in the other languages, and what can it say with the words
// that are here? ("sin" is an ID number in Canada, "ein" one in the US.)
/** Field names, without - _ and spaces */
const MAILS = words("email mail emailaddress youremail workemail emailadres correo correoelectronico courriel");
const PERSON = "name yourname fullname firstname lastname nombre nombrecompleto apellido apellidos nome nomecompleto sobrenome cognome nom prenom vorname nachname naam voornaam achternaam";
const NAMES = words(
  PERSON +
    " phone phonenumber tel telephone telefono telefone telefon telefoon mobile whatsapp company companyname organisation organization business businessname businesstype empresa negocio tiponegocio entreprise societe azienda firma unternehmen bedrijf bedrijfsnaam " +
    "website url site city ciudad cidade ville citta stadt stad country pais pays paese land language idioma role industry sector type " +
    "message mensaje mensagem nachricht bericht messaggio comment comments question questions project subject interest interests source ref formname newsletter consent terms privacy"
);
/** Fields for bots (static-signups.ts HONEYPOTS): nobody fills them in. Only
 *  when out of sight: a visible one is a question, and the form stays as it is */
const HONEY = words("gotcha hp honeypot websiteurl");
/** A yes to something: only as a tick box the visitor ticks themselves */
const CONSENT = /consent|terms|privacy|newsletter|marketing|agree|accept|opt ?in|gdpr|rgpd|subscri|acepto|aceito|accepte|datenschutz|einwillig|akkoord|toestemming|nieuwsbrief|promo/;
/** The only words of one or two letters that are known, with what an
 *  apostrophe leaves (it's, we'll, m'inscris), and example marks (ej, ex) */
const SHORT = words("a e i o y s t d l m n ll re ve ej ex eg up am as if so go ou se si al ao os um di da ke");
/** Never known, whatever else is there: numbers that identify a person */
const IDS = words("id ids ci rg ni bsn ssn dni nif nie nin cpf sin ein tin pin iban cvv cvc");
/** A person's name in its placeholder: an example, not a question (e.g. Mary Smith) */
const EXAMPLE = /^\p{Lu}[\p{Ll}'-]+( \p{Lu}[\p{Ll}'-]+){0,2}$/u;
const FOR_EXAMPLE = /^(e\. ?g|ex|ej|p\. ?ej|bijv|z\. ?b)\.?:?\s+/i;
/** autocomplete: what a browser may fill in */
const FILLS = words("on off email name given-name family-name organization tel url address-level2 country country-name");
/** In a form's text and on its button */
const WORDS = words(
  "your you my me us we the a an and or of to for with about on at is do what how more no not only first free early access list waitlist waiting new news newsletter updates update launch demo guide checklist template sample audit quote plan idea ideas project business company team email e mail inbox interest interested weekly question questions message help now today one contact reply website check call quotes estimate alerts starter review off top picks style tips brand branding pilot sprint " +
    "tu tus mi mis su de del el la las los un una y o para por con que quiero acceso anticipado lista gratis gratuito gratuita negocio empresa correo mensaje proyecto novedades presupuesto mas informacion auditoria diagnostico gratuito probar probarlo conversar saber " +
    "seu sua meu minha do da os as um uma em e quero acesso antecipado novidades orcamento proposta mensagem roteiro diagnostico " +
    "votre mon ma je le les des du et au pour acces anticipe liste gratuit veux il mio tua per accesso consulenza lista preventivo diagnosi mein meine die der und fur kostenlos warteliste mijn de het een en voor gratis wachtlijst din till nu vantelistan"
);
/** Only in a form's text */
const TEXT = words(
  "name names last full work phone telephone mobile number whatsapp address city town country region language preferred industry sector type role best describes group organisation organization optional required select choose option other enter please tell would like know need looking want get does it our own which are if any will can be by it's we'll i in from per use used details request respond never share spam ever every month monthly day within send messages bulk marketing contacted signing has have most example jane john doe smith service services shop store local agency restaurant salon cleaning price pricing logo agent real estate brokerage roofing plumbing hvac electrical contractor trades studio beauty app digital handmade vintage goods items downloads sell buy delivery freelancer specialist specialists association general flyers channel subscribers same three current commercial crm ltd lda leave this empty blank owner owners founder privacy policy terms conditions agree receive emails unsubscribe time anytime comment comments subject site web english spanish " +
    "nombre apellido apellidos completo electronico telefono movil numero ciudad pais idioma tipo sector opcional obligatorio selecciona elige elegi opcion otro otra necesitas gustaria saber pregunta preguntas solo usamos datos contactarte contactarle responderte enviamos usan sus sobre esta este tienda servicios profesional profesionales restaurante maria academia gimnasio inmobiliaria comercio peluqueria barberia administrador fincas " +
    "nome sobrenome melhor telefone celular cidade opcional seus dados sem apenas responder " +
    "nom prenom adresse professionnel professionnelle entreprise societe telephone ville pays facultatif obligatoire question projet vos donnees aucun " +
    "tuo cognome azienda telefono citta paese messaggio facoltativo lavoro " +
    "dein deine ihr ihre vorname nachname firma unternehmen telefon telefonnummer stadt land nachricht optional " +
    "je jouw uw naam voornaam achternaam mailadres emailadres bedrijf bedrijfsnaam telefoon telefoonnummer stad bericht optioneel vraag " +
    "ditt namn postadress az cimed neved nama alamat anda"
);
/** Only on a button */
const ACTIONS = words(
  "join sign up start started subscribe register reserve request get send notify spot hear updated count founding club tips pack lesson book replies shortlist assessment " +
    "unirme apuntarme inscribirme registrarme suscribirme solicitar recibir empieza empezar participar receber inscrever inscrevo cadastrar m inscris inscrire abonner recevoir etre prevenu iscrivimi iscriviti richiedi voglio ricevere eintragen registrieren abonnieren anfordern checkliste inschrijven anmal dig feliratkozom"
);
const SIGNS_UP =
  /\b(join|wait(ing )?list|early|notify|sign (me )?up|subscribe|register|reserve|request|get|started|start free|count me in|send me|book (my|a|your)|send my|keep me|unirme|apuntarme|inscribirme|registrarme|suscribirme|solicitar|recibir|quiero|empieza|quero|participar|receber|inscrev\w+|cadastrar|je m inscris|inscrire|abonner|recevoir|je veux|etre prevenu|iscrivimi|iscriviti|richiedi|voglio|ricevere|eintragen|registrieren|abonnieren|anfordern|inschrijven|anmal dig|feliratkozom)\b/;
/** The heading just before a form is the site's own prose, too free for a
 *  list of what's known: there, what a form may not be about (tested without
 *  accents, in lower case). The form itself still has only known words. */
const NEAR =
  /passport|pasaporte|passaporte?|passeport|reisepass|paspoort|identity|identidad|identidade|identite|ausweis|legitimatie|\b(ssn|bsn|dni|nif|nie|cpf|nino|personnummer)\b|\b(id|ci|rg|ni|nin|sin|tin|ein) ?(number|numero|nummer|no\b|nr|card|#)|\b(your|my|tu|su|seu|sua|du|votre|ihre|uw|je) (id|ci|rg|ni)\b|social security|seguridad social|seguro social|securite sociale|sozialversicherung|national insurance|codice fiscale|tax (id|number)|driver'?s? licen|licencia de conducir|permis de conduire|fuhrerschein|rijbewijs|passw|kennwort|wachtwoord|contrasena|\bsenha|mot de passe|\bpin\b|card (number|details)|numero de (tarjeta|carte|cartao)|kartennummer|\biban\b|bank ?account|account number|numero de cuenta|conta bancaria|kontonummer|rekeningnummer|routing number|sort code|\bcv[vc]\b|sympt|sintom|\bhealth|\bsalud\b|\bsaude\b|\bsante\b|gesundheit|gezondheid|illness|disease|enfermedad|doenca|maladie|krankheit|ziekte|pregnan|embaraz|gravid|schwanger|zwanger|enceinte|incinta|allerg|medic(al|ation|ine)|medicament|medikament|diagnosis|diagnosed|disabilit|discapacidad|handicap|mental|therap|terapi|religio|ethnic|etnia|etnic|sexual|criminal|antecedentes|casier judiciaire|vorstraf|strafblad|conviction|\bchild|\bkids?\b|\bnin[oa]s?\b|\bhij[oa]s?\b|crianca|\bfilh[oa]s?\b|enfant|\bkinder|\bbab(y|ies)\b|\bbebes?\b|\bages? \d|birth|nacimiento|cumpleanos|nascimento|naissance|geburt|geboorte|\bdob\b|log ?in\b|sign ?in\b|iniciar ses|\bentrar\b|\baccedi\b|anmelden|connexion|se connecter|inloggen|logga in/;
/** (!important: the page's own rules for its fields) */
const OUT_OF_SIGHT = ["position:absolute", "width:1px", "height:1px", "min-width:0", "min-height:0", "margin:-1px", "padding:0", "border:0", "opacity:0", "clip-path:inset(50%)", "pointer-events:none"].map((r) => r + "!important").join(";");
/** Says of itself, in its id, class or address, that it is something else */
const OTHER_KIND = /log ?in|sign ?in|log ?on|auth|passw|reset|forgot|recover|verif|account|\bpay|checkout|donat|order|unsub|delete|remove|search|patient|medical/i;
const SENDS = /\bfetch\s*\(|XMLHttpRequest|sendBeacon|axios|\.ajax|\$\.post|emailjs|\.(request)?submit\s*\(/i;
const CANCELS = /^\s*(return false|(event|e)\.preventDefault\(\))\s*;?\s*(return false\s*;?)?\s*$/;
const HANDLER = /submit|click|^(data-)?hx-|^data-(action|controller)/i;
/** The same anywhere in the page: on an element around the form, say */
const HANDLERS = /[\s"'](on|@|x-on:|v-on:|ng-)submit\b|\bdata-(action|controller)\b|\bhx-(post|get|put)\b/gi;

type Attrs = Record<string, string>;
type Field = Attrs & { type: string };
/** text: every word in it but its buttons'; bare: fields with no words of
 *  their own; outside: the heading or paragraph just before it */
interface Form { a: Attrs; fields: Field[]; bare: Field[]; text: string; outside: string; described: string[]; buttons: string[]; submits: boolean; odd: boolean; closed: boolean; widget: boolean }

export interface OldFormPage {
  url: URL;
  /** Whether a path of this site is one of its HTML pages */
  isPage(pathname: string): boolean;
  /** Our Turnstile widget, where /signup asks for its token */
  siteKey?: string | null;
}

/** Text as it is compared: entities of letters read (others are a gap), lower case, without accents. */
const plain = (s: string) => letters(s).toLowerCase();
const letters = (s: string) =>
  s
    .replace(/&([a-z])(acute|grave|circ|tilde|uml|cedil);/gi, "$1")
    .replace(/&#(\d{1,6});/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&(#x[0-9a-f]+|rsquo|apos);/gi, (_, e) => (e[0] === "#" ? String.fromCodePoint(Math.min(parseInt(e.slice(2), 16), 0x10ffff)) : "'"))
    .replace(/&[a-z]+\d*;/gi, " ")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\u2019/g, "'");
/** Every word in it is in one of these (numbers and signs say nothing), and
 *  none is an ID's */
const known = (text: string, ...sets: Set<string>[]) =>
  (text.replace(/\b(e\. ?g|i\. ?e|z\. ?b|p\. ?ej)\b\.?/g, " ").match(/\p{L}+('\p{L}+)*/gu) || []).every((w) => !IDS.has(w) && (sets.some((s) => s.has(w)) || w.split("'").every((x) => !IDS.has(x) && (SHORT.has(x) || sets.some((s) => s.has(x))))));
/** Hidden by itself (a field for bots, or what holds one) */
const hides = (a: Attrs) =>
  "hidden" in a || a["aria-hidden"] === "true" || a.tabindex?.trim() === "-1" || /display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(\.0*)?\s*(;|$|!)|(left|top)\s*:\s*-\d{3,}/i.test(a.style || "") || /(^|\s)(hp|honeypot|hidden|d-none|visually-hidden|sr-only)(\s|$)/i.test(a.class || "");
const nameOf = (a: Attrs) => plain(a.name || "").replace(/[\s_-]/g, "");
/** The email field: by its type (then a name is optional), or a text field called so */
const isEmail = (a: Attrs) => (a.type === "email" ? !a.name || MAILS.has(nameOf(a)) : (a.type === "" || a.type === "text") && MAILS.has(nameOf(a)));
const typeOf = (a: Attrs) => (a.type || "").trim().toLowerCase();

/** An element without content (no end tag to wait for) */
const empty = (el: Element) => /^(area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/i.test(el.tagName);
/** The site's own name, from its address ("roar-kingdom": roar, kingdom) */
const brandOf = (p: OldFormPage) => new Set(plain(p.url.hostname.replace(/^www\./, "").split(".")[0]).split(/[^a-z]+/).filter((w) => w.length > 3 && !OTHER_KIND.test(w)));

/** The page with its old sign-up forms pointed at /signup, or the same text. */
export async function saveOldForms(html: string, p: OldFormPage): Promise<string> {
  const { forms, change } = await read(html, p);
  return change.size ? write(html, p, forms, change) : html;
}

async function read(html: string, p: OldFormPage): Promise<{ forms: Form[]; change: Set<Form> }> {
  const forms: Form[] = [];
  const labels: { for: string; text: string }[] = [];
  let open: Form | null = null;
  let label: { for: string; text: string } | null = null;
  let button = false;
  // Words since the last field: what stands before the next one
  let before = "";
  // Outside a form, the last heading and the paragraphs after it. (No end
  // tags here: an element has one end-tag handler, the form's and the
  // button's are taken)
  let block = "";
  // Inside an element that hides what it holds
  let hidden = 0;
  let code = "";
  let scripts = false;
  let js = false;
  let leave = false;
  const attrs = (el: Element): Attrs => Object.fromEntries([...(el.attributes as unknown as Iterable<[string, string]>)]);
  const field = (el: Element) => {
    const a = attrs(el) as Field;
    if (!open) return void (leave ||= "form" in a);
    a.type = typeOf(a);
    const isButton = el.tagName === "button" || BUTTONS.includes(a.type);
    if ("form" in a || "aria-labelledby" in a || Object.keys(a).some((k) => HANDLER.test(k) || (isButton && /^form(action|method)/.test(k)))) open.odd = true;
    if (HONEY.has(nameOf(a)) && !(hidden || hides(a) || a.type === "hidden")) open.odd = true;
    if (a["aria-describedby"]) open.described.push(...a["aria-describedby"].trim().split(/\s+/));
    // (an example name says nothing; the field's label still has to)
    const example = !isButton && PERSON.split(" ").includes(nameOf(a)) && !known(plain(a.placeholder || ""), WORDS, TEXT) && EXAMPLE.test(letters(a.placeholder || "").trim().replace(FOR_EXAMPLE, ""));
    const says = [example ? "" : a.placeholder, a["aria-label"], a.title, a.alt].filter(Boolean).join(" ");
    if (isButton) {
      open.submits ||= el.tagName === "button" ? !["button", "reset"].includes(a.type) : ["submit", "image"].includes(a.type);
      open.buttons.push(`${el.tagName === "button" ? "" : a.value || ""} ${says} `);
      if (el.tagName === "button") {
        button = true;
        el.onEndTag(() => void (button = false));
      }
      return;
    }
    if (el.tagName !== "input") a.type = "";
    open.fields.push(a);
    open.text += ` ${says} `;
    // (a list's words are its options, which come after it)
    if (el.tagName !== "select" && !HONEY.has(nameOf(a)) && !["email", "hidden", "checkbox", "radio"].includes(a.type) && !/\p{L}/u.test(says + before)) open.bare.push(a);
    before = "";
  };
  await new HTMLRewriter()
    .on("base, meta[http-equiv='content-security-policy' i]", { element: () => void (leave = true) })
    .on("form", {
      element(el) {
        // A form in a form: what belongs to which isn't ours to guess
        if (open) return void (leave = true);
        const a = attrs(el);
        const form: Form = { a, fields: [], bare: [], text: "", outside: block, described: (a["aria-describedby"] || "").trim().split(/\s+/).filter(Boolean), buttons: [], submits: false, odd: false, closed: false, widget: false };
        forms.push((open = form));
        before = "";
        button = false;
        el.onEndTag(() => {
          form.closed = true;
          open = null;
        });
      },
      text(t) {
        if (!open) return;
        const text = t.text + (t.lastInTextNode ? " " : "");
        if (button) open.buttons[open.buttons.length - 1] += text;
        else {
          open.text += text;
          before += text;
        }
      }
    })
    .on("input, select, textarea, button", { element: field })
    .on("h1, h2, h3, h4, h5, h6, p, legend", {
      element: (el) => void (open || (/^h\d$/i.test(el.tagName) ? (block = "") : (block += " "))),
      text: (t) => void (!open && (block = (block + t.text + (t.lastInTextNode ? " " : "")).slice(-3000)))
    })
    .on("form [hidden], form [aria-hidden], form [tabindex], form [style], form [class]", {
      element(el) {
        if (!open || empty(el) || /^(button|form)$/i.test(el.tagName) || !hides(attrs(el))) return;
        hidden++;
        el.onEndTag(() => void hidden--);
      }
    })
    .on("form .cf-turnstile", { element: () => void (open && (open.widget = true)) })
    // A picture can be a field's label; an option's words can be an attribute
    .on("form img, form svg, form [label]", { element: (el) => void (open && (open.text += ` ${el.tagName === "img" ? el.getAttribute("alt") ?? "picture" : el.getAttribute("label") ?? el.getAttribute("aria-label") ?? ""} `)) })
    .on("label[for]", {
      element: (el) => void labels.push((label = { for: el.getAttribute("for")!, text: "" })),
      text: (t) => void (label && (label.text += t.text))
    })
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
  const cancels = (f: Form) => !scripts && "onsubmit" in f.a && CANCELS.test(f.a.onsubmit);
  if (leave || SENDS.test(code) || (/submit/i.test(code) && code.includes("preventDefault")) || (html.match(HANDLERS)?.length ?? 0) > forms.filter(cancels).length) return { forms, change: new Set() };
  // A form without a method: the page may read what it puts in the URL
  const readsQuery = /location\.search|URLSearchParams/.test(code);
  // aria-describedby: the words of the elements it names
  // aria-describedby: the words of the elements it names (a second read,
  // only for a page that has one)
  const described = [...new Set(forms.flatMap((f) => f.described))];
  if (described.length) {
    if (described.some((id) => !/^[\w-]{1,100}$/.test(id))) return { forms, change: new Set() };
    const byId = new Map<string, string>();
    let rewriter = new HTMLRewriter();
    for (const id of described.slice(0, 50)) rewriter = rewriter.on(`[id="${id}"]`, { text: (t) => void byId.set(id, ((byId.get(id) ?? "") + t.text + (t.lastInTextNode ? " " : "")).slice(0, 2000)) });
    await rewriter.transform(new Response(html)).arrayBuffer();
    for (const f of forms) f.outside += " " + f.described.map((id) => byId.get(id) ?? "").join(" ");
  }
  return { forms, change: new Set(forms.filter((f) => isOldSignup(f, p, cancels(f), readsQuery, labels))) };
}

function isOldSignup(f: Form, p: OldFormPage, cancels: boolean, readsQuery: boolean, labels: { for: string; text: string }[]): boolean {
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
  if (Object.keys(a).some((k) => HANDLER.test(k) && !(k === "onsubmit" && cancels))) return false;
  if (OTHER_KIND.test([action, a.id, a.class, a.name, a.role].join(" ").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]/g, " "))) return false;
  // What it asks
  if (fields.filter(isEmail).length !== 1) return false;
  let text = `${f.text} ${a["aria-label"] || ""} ${a.title || ""}`;
  for (const x of fields) {
    const own = labels.filter((l) => x.id && l.for === x.id).map((l) => l.text).join(" ");
    text += ` ${own}`;
    if (!isEmail(x) && !(PLAIN.includes(x.type) && x.type !== "email" && (NAMES.has(nameOf(x)) || HONEY.has(nameOf(x))))) return false;
    if (f.bare.includes(x) && !/\p{L}/u.test(own)) return false;
    // Nothing chosen already: that is nobody's answer, and no yes but a tick
    if ("checked" in x || "selected" in x) return false;
    if (CONSENT.test(plain(x.name || "")) && x.type !== "checkbox") return false;
    if (x.autocomplete && !x.autocomplete.toLowerCase().trim().split(/\s+/).every((t) => FILLS.has(t))) return false;
  }
  // An address as an example (you@example.com) says nothing more
  if (!known(plain(text).replace(/[^\s@]+@[^\s@]+\.[a-z.]+|\bsin spam\b/g, " "), WORDS, TEXT)) return false;
  // The heading or paragraph just before it, and what its fields point to,
  // may say what it asks too ("Your passport number", "Describe your symptoms")
  if (NEAR.test(plain(f.outside).replace(/\s+/g, " "))) return false;
  // On its button, the site's own name too ("Join Roar Kingdom")
  const brand = brandOf(p);
  return f.buttons.every((b) => {
    const says = plain(b).replace(/\s+/g, " ");
    return SIGNS_UP.test(says.replace(/'/g, " ")) && known(says.replace("count me in", "count"), WORDS, ACTIONS, brand);
  });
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
        el.setAttribute("action", OLD_FORM_ACTION);
        el.setAttribute("method", "post");
        // Read as a plain form post (static-signups.ts)
        for (const k of ["enctype", "accept-charset", "onsubmit"]) if (k in form.a) el.removeAttribute(k);
        // A field for bots, as in our recipes: out of the page's flow, so nothing moves
        let more = `<input type="text" name="website_url" tabindex="-1" autocomplete="off" aria-hidden="true" style="${OUT_OF_SIGHT}">`;
        // Shown only when the visitor has to do something: the page keeps its looks
        if (p.siteKey && !form.widget) {
          more += `<div class="cf-turnstile" data-sitekey="${escapeHtml(p.siteKey)}" data-appearance="interaction-only"></div>` + (js ? "" : `<script src="${TURNSTILE_JS}" async defer></script>`);
          js = true;
        }
        el.append(more, { html: true });
      }
    })
    .on("input", {
      element(el) {
        // The browser sends nothing for a field without a name
        const name = el.getAttribute("name") || "";
        if (open && isEmail({ type: typeOf({ type: el.getAttribute("type") || "" }), name }) && !/email/i.test(name)) el.setAttribute("name", "email");
      }
    })
    .transform(new Response(html))
    .text();
}
