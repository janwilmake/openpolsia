// What the visitor sees of their draft website in the start flow
// (start-draft.ts makes it): the preview, large, with one line under it. It
// comes in when it is ready, or goes away without a word. The flow's pages
// call these as hooks (start-hooks.ts); its own call is GET /api/start/draft.
import { type Brand } from "./brand";
import { draftSeen, readyDraft, startDraft } from "./start-draft";
import { draftOf, idleDraft } from "./start-draft-state";
import { draftLang, type DraftLang } from "./start-draft-page";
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
  /** The first message to their AI. {brand} */
  message: string;
  /** Under the button that gives the answer. [terms] and [privacy] are links */
  agree: string;
}

const WORDS: Record<DraftLang, Words> = {
  en: {
    making: "Making a first draft of your website…",
    connect: "A first draft, written by AI. Connect your AI to change it and put it live.",
    done: "A first draft, written by AI. Ask your AI to change it and put it live.",
    look: "Your draft website is ready: have a look",
    open: "Open",
    title: "Your draft website",
    message: "Go on with my company on {brand}: make the draft website better, show it to me, then put it live.",
    agree: "By continuing, you agree to the [terms:Terms] and the [privacy:Privacy policy], and confirm you are 18 or older."
  },
  nl: {
    making: "We maken een eerste opzet van je website…",
    connect: "Een eerste opzet, geschreven door AI. Koppel je AI om hem aan te passen en live te zetten.",
    done: "Een eerste opzet, geschreven door AI. Vraag je AI om hem aan te passen en live te zetten.",
    look: "De eerste opzet van je website is klaar: kijk maar",
    open: "Openen",
    title: "De eerste opzet van je website",
    message: "Ga verder met mijn bedrijf op {brand}: maak de eerste opzet van de website beter, laat hem zien en zet hem daarna live.",
    agree: "Als je doorgaat, ga je akkoord met de [terms:voorwaarden] en het [privacy:privacybeleid] en bevestig je dat je 18 jaar of ouder bent."
  },
  "pt-br": {
    making: "Criando um primeiro rascunho do seu site…",
    connect: "Um primeiro rascunho, escrito por IA. Conecte sua IA para mudar o site e colocar no ar.",
    done: "Um primeiro rascunho, escrito por IA. Peça à sua IA para mudar o site e colocar no ar.",
    look: "O rascunho do seu site está pronto: dê uma olhada",
    open: "Abrir",
    title: "O rascunho do seu site",
    message: "Continue com a minha empresa no {brand}: melhore o rascunho do site, me mostre e depois coloque no ar.",
    agree: "Ao continuar, você concorda com os [terms:Termos] e a [privacy:Política de privacidade] e confirma que tem 18 anos ou mais."
  },
  es: {
    making: "Creando un primer borrador de tu web…",
    connect: "Un primer borrador, escrito por IA. Conecta tu IA para cambiarlo y publicarlo.",
    done: "Un primer borrador, escrito por IA. Pide a tu IA que lo cambie y lo publique.",
    look: "El borrador de tu web está listo: échale un vistazo",
    open: "Abrir",
    title: "El borrador de tu web",
    message: "Sigue con mi empresa en {brand}: mejora el borrador de la web, enséñamelo y después publícalo.",
    agree: "Al continuar, aceptas los [terms:Términos] y la [privacy:Política de privacidad] y confirmas que tienes 18 años o más."
  },
  fr: {
    making: "Nous préparons une première version de votre site…",
    connect: "Une première version, écrite par une IA. Connectez votre IA pour la modifier et la mettre en ligne.",
    done: "Une première version, écrite par une IA. Demandez à votre IA de la modifier et de la mettre en ligne.",
    look: "La première version de votre site est prête : jetez un œil",
    open: "Ouvrir",
    title: "La première version de votre site",
    message: "Continue avec mon entreprise sur {brand} : améliore la première version du site, montre-la-moi, puis mets-la en ligne.",
    agree: "En continuant, vous acceptez les [terms:Conditions] et la [privacy:Politique de confidentialité] et confirmez avoir 18 ans ou plus."
  },
  de: {
    making: "Wir machen einen ersten Entwurf deiner Website…",
    connect: "Ein erster Entwurf, von einer KI geschrieben. Verbinde deine KI, um ihn zu ändern und live zu stellen.",
    done: "Ein erster Entwurf, von einer KI geschrieben. Bitte deine KI, ihn zu ändern und live zu stellen.",
    look: "Der Entwurf deiner Website ist fertig: schau ihn dir an",
    open: "Öffnen",
    title: "Der Entwurf deiner Website",
    message: "Mach mit meiner Firma auf {brand} weiter: verbessere den Entwurf der Website, zeig ihn mir und stell ihn danach live.",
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

/** The start flow's hooks (start-hooks.ts). */
export const startDraftHooks = {
  start: (env: Env, ctx: Pick<ExecutionContext, "waitUntil">, user: { id: string; email: string; name: string }, answer: Parameters<typeof startDraft>[3], o: { lang: string; brand: Brand }) => startDraft(env, ctx, user, answer, o),
  panel: (env: Env, userId: string, o: { lang: string; brand: Brand; nonce: string; step: Step }) => panel(env, userId, o),
  /** While nobody changed the draft yet; after that the flow's own message */
  async firstMessage(env: Env, userId: string, o: { lang: string; brand: Brand }): Promise<string | null> {
    const draft = await draftOf(env.DB, userId);
    if (draft?.state !== "ready" || !draft.company_id || !(await idleDraft(env.DB, draft.company_id))) return null;
    return draftWords(o.lang).message.replace("{brand}", o.brand.name);
  },
  agree: (o: { lang: string; brand: Brand }) => agreeLine(o.lang)
};
