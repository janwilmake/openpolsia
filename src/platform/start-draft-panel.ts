// What the visitor sees of their draft website in the start flow
// (start-draft.ts makes it): the preview, large, with one line under it. It
// comes in when it is ready, or goes away without a word. The flow's pages
// call these as hooks (start-hooks.ts); its own call is GET /api/start/draft.
import { type Brand } from "./brand";
import { draftSeen, readyDraft, startDraft } from "./start-draft";
import { draftOf, idleDraft } from "./start-draft-state";
import { draftLang, type DraftLang } from "./start-draft-page";
import { firstMessage, firstWeek, storedWeek, type DraftWeek, type FirstWeek } from "./start-first-week";
import { hasNoCompany, pendingOnboarding } from "./onboarding";
import { escapeHtml, type Env } from "./types";

export const START_DRAFT_PATH = "/api/start/draft";
type Step = "ai" | "connect" | "done";
const STEPS: readonly string[] = ["ai", "connect", "done"];

interface Words {
  making: string;
  /** Not connected yet: the one line under the preview */
  connect: string;
  /** Connected */
  done: string;
  /** The small link on the step before */
  look: string;
  open: string;
  title: string;
  /** Under the button that gives the answer. [terms] and [privacy] are links */
  agree: string;
}

const WORDS: Record<DraftLang, Words> = {
  en: {
    making: "Making a first draft of your website…",
    connect: "A first draft, written by AI. Connect your own AI and it builds the real one.",
    done: "A first draft, written by AI. Your own AI builds the real one.",
    look: "Your draft website is ready: have a look",
    open: "Open",
    title: "Your draft website",
    agree: "By continuing, you agree to the [terms:Terms] and the [privacy:Privacy policy], and confirm you are 18 or older."
  },
  nl: {
    making: "We maken een eerste opzet van je website…",
    connect: "Een eerste opzet, geschreven door AI. Koppel je eigen AI, die bouwt de echte.",
    done: "Een eerste opzet, geschreven door AI. Je eigen AI bouwt de echte.",
    look: "De eerste opzet van je website is klaar: kijk maar",
    open: "Openen",
    title: "De eerste opzet van je website",
    agree: "Als je doorgaat, ga je akkoord met de [terms:voorwaarden] en het [privacy:privacybeleid] en bevestig je dat je 18 jaar of ouder bent."
  },
  "pt-br": {
    making: "Criando um primeiro rascunho do seu site…",
    connect: "Um primeiro rascunho, escrito por IA. Conecte a sua própria IA e ela cria o site de verdade.",
    done: "Um primeiro rascunho, escrito por IA. A sua própria IA cria o site de verdade.",
    look: "O rascunho do seu site está pronto: dê uma olhada",
    open: "Abrir",
    title: "O rascunho do seu site",
    agree: "Ao continuar, você concorda com os [terms:Termos] e a [privacy:Política de privacidade] e confirma que tem 18 anos ou mais."
  },
  es: {
    making: "Creando un primer borrador de tu web…",
    connect: "Un primer borrador, escrito por IA. Conecta tu propia IA y ella hace la web de verdad.",
    done: "Un primer borrador, escrito por IA. Tu propia IA hace la web de verdad.",
    look: "El borrador de tu web está listo: échale un vistazo",
    open: "Abrir",
    title: "El borrador de tu web",
    agree: "Al continuar, aceptas los [terms:Términos] y la [privacy:Política de privacidad] y confirmas que tienes 18 años o más."
  },
  fr: {
    making: "Nous préparons une première version de votre site…",
    connect: "Une première version, écrite par une IA. Connectez votre propre IA : elle crée le vrai site.",
    done: "Une première version, écrite par une IA. Votre propre IA crée le vrai site.",
    look: "La première version de votre site est prête : jetez un œil",
    open: "Ouvrir",
    title: "La première version de votre site",
    agree: "En continuant, vous acceptez les [terms:Conditions] et la [privacy:Politique de confidentialité] et confirmez avoir 18 ans ou plus."
  },
  de: {
    making: "Wir machen einen ersten Entwurf deiner Website…",
    connect: "Ein erster Entwurf, von einer KI geschrieben. Verbinde deine eigene KI, sie baut die richtige.",
    done: "Ein erster Entwurf, von einer KI geschrieben. Deine eigene KI baut die richtige.",
    look: "Der Entwurf deiner Website ist fertig: schau ihn dir an",
    open: "Öffnen",
    title: "Der Entwurf deiner Website",
    agree: "Wenn du weitermachst, stimmst du den [terms:Nutzungsbedingungen] und der [privacy:Datenschutzerklärung] zu und bestätigst, dass du mindestens 18 Jahre alt bist."
  }
};
export const draftWords = (lang: string): Words => WORDS[draftLang(lang)];

/** The terms line under the button that gives the answer (HTML). */
export function agreeLine(lang: string): string {
  return escapeHtml(draftWords(lang).agree).replace(/\[(terms|privacy):([^\]]+)\]/g, (_, page, text) => `<a href="/${page}" target="_blank" rel="noopener">${text}</a>`);
}

/** The preview: the page itself in a frame that runs nothing. */
function readyHTML(previewUrl: string, step: Step, lang: string): string {
  const w = draftWords(lang);
  const url = escapeHtml(previewUrl);
  const link = (text: string) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${escapeHtml(text)}</a>`;
  if (step === "ai") return `<p class="sd-look">${link(w.look)}</p>`;
  return `<iframe class="sd-page" src="${url}" sandbox="" referrerpolicy="no-referrer" title="${escapeHtml(w.title)}"></iframe><p class="sd-line">${escapeHtml(step === "done" ? w.done : w.connect)} ${link(w.open)}</p>`;
}

const CSS = `.sd{margin:0 0 28px}.sd-page{display:block;width:100%;height:clamp(320px,50vh,600px);border:1px solid rgb(128 128 128/.35);border-radius:14px;background:#fff}.sd-line,.sd-look{margin:12px 0 0}.sd-wait{display:grid;place-items:center;height:clamp(320px,50vh,600px);border:1px dashed rgb(128 128 128/.5);border-radius:14px;margin:0;animation:sd 1.6s ease-in-out infinite alternate}@keyframes sd{to{opacity:.5}}@media (prefers-reduced-motion:reduce){.sd-wait{animation:none}}`;

/** Asks until it is there (about 45 seconds), then shows it or goes away. */
const script = (step: Step) =>
  `(function(){var b=document.getElementById("sd"),n=0;function t(){fetch("${START_DRAFT_PATH}?step=${step}").then(function(r){return r.ok?r.json():{}}).then(function(d){if(d.state==="making"&&n++<30)return setTimeout(t,1500);if(d.state==="ready"){b.innerHTML=d.html;b.hidden=false}else b.remove()}).catch(function(){b.remove()})}setTimeout(t,1500)})()`;

async function panel(env: Env, userId: string, o: { lang: string; nonce: string; step: Step }): Promise<{ html: string; frameSrc?: string[] } | null> {
  const draft = await draftOf(env.DB, userId);
  if (!draft) return null;
  const style = `<style nonce="${o.nonce}">${CSS}</style>`;
  const frameSrc = ["https://*.openpolsia.app", "https://*.firmkit.cloud"];
  if (draft.state === "making" || draft.state === "building") {
    // The step before shows nothing until it is there
    const wait = o.step === "ai" ? "" : `<p class="sd-wait" role="status">${escapeHtml(draftWords(o.lang).making)}</p>`;
    return { html: `${style}<div class="sd" id="sd"${wait ? "" : " hidden"}>${wait}</div><script nonce="${o.nonce}">${script(o.step)}</script>`, frameSrc };
  }
  const ready = await readyDraft(env, userId);
  if (!ready) return null;
  await draftSeen(env.DB, userId).catch(() => {});
  return { html: `${style}<div class="sd">${readyHTML(ready.previewUrl, o.step, o.lang)}</div>`, frameSrc };
}

/** GET /api/start/draft?step=: the signed-in user's own draft. */
export async function handleStartDraft(env: Env, url: URL, userId: string | null): Promise<Response> {
  const json = (v: unknown, status = 200) => Response.json(v, { status, headers: { "Cache-Control": "no-store" } });
  if (!userId) return json({ error: "Unauthorized" }, 401);
  const asked = url.searchParams.get("step") || "";
  const step = (STEPS.includes(asked) ? asked : "connect") as Step;
  const draft = await draftOf(env.DB, userId);
  if (draft?.state === "making" || draft?.state === "building") return json({ state: "making" });
  const ready = draft ? await readyDraft(env, userId) : null;
  if (!ready) return json({ state: "none" });
  await draftSeen(env.DB, userId).catch(() => {});
  const flow = await env.DB.prepare(`SELECT lang FROM start_flow WHERE user_id = ?`).bind(userId).first<{ lang: string }>().catch(() => null);
  return json({ state: "ready", html: readyHTML(ready.previewUrl, step, flow?.lang ?? "en") });
}

/** Where someone is, for their first message and first week: with a draft
 *  nobody changed yet, or without a company. null: they're past it. */
export async function firstWeekOf(env: Pick<Env, "DB">, userId: string, o: { lang: string; brand: Brand }): Promise<(FirstWeek & { week: DraftWeek[] | null }) | null> {
  const draft = await draftOf(env.DB, userId);
  const at = { lang: draftLang(o.lang), brand: o.brand };
  if (draft?.state === "ready" && draft.company_id && (await idleDraft(env.DB, draft.company_id))) return { ...at, method: draft.method, draft: true, week: storedWeek(draft.week) };
  if (!(await hasNoCompany(env.DB, userId))) return null;
  return { ...at, method: (await pendingOnboarding(env.DB, userId))?.method ?? draft?.method, draft: false, week: null };
}

/** The start flow's hooks (start-hooks.ts). */
export const startDraftHooks = {
  start: (env: Env, ctx: Pick<ExecutionContext, "waitUntil">, user: { id: string; email: string; name: string }, answer: Parameters<typeof startDraft>[3], o: { lang: string; brand: Brand }) => startDraft(env, ctx, user, answer, o),
  panel: (env: Env, userId: string, o: { lang: string; brand: Brand; nonce: string; step: Step }) => panel(env, userId, o),
  /** The first message, and the first week: until something was built (after
   *  that the flow's own, without a plan) */
  async firstMessage(env: Env, userId: string, o: { lang: string; brand: Brand }): Promise<string | null> {
    const at = await firstWeekOf(env, userId, o);
    return at && firstMessage(at);
  },
  async plan(env: Env, userId: string, o: { lang: string; brand: Brand }): Promise<{ title: string; steps: { title: string; message: string }[] } | null> {
    const at = await firstWeekOf(env, userId, o);
    if (!at) return null;
    // The first step is the message above it on the page
    const week = firstWeek(at);
    return { ...week, steps: week.steps.slice(1) };
  },
  agree: (o: { lang: string; brand: Brand }) => agreeLine(o.lang)
};
