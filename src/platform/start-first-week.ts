// What a new founder sends their own AI: the first message, and the first
// week after it. The building happens in their AI; this only says what to ask.
// The same texts on /start/done and in the emails (start-emails.ts).
//
// The first message is ours, per method and per language, and never holds the
// visitor's words: it can go into a link that opens their AI. What they typed
// reaches their AI through whoami (start-draft-state.ts draftStep, onboarding.ts).
//
// The steps after it come with the draft (start-draft.ts): the model picks two
// or three things Firmkit can do (DO) and writes a title and a message for this
// business, checked like the draft's other texts. Without them: the plain ones.
import type { Brand } from "./brand";
import type { DraftLang } from "./start-draft-page";

/** What a step may be, for the model. Only what a founder can do in the first
 *  week, for free unless it says so. */
export const DO = {
  offer: "a first offer that people can pay for or pre-order, with a Stripe payment link on the website",
  page: "one more page on the website: questions and answers, how it works, about the founder",
  people: "find the first possible customers and write each a short personal message, which the founder sends",
  post: "write a post and publish it on the founder's own LinkedIn, Instagram, X or Facebook after they approve it",
  news: "write a short email to everyone who left their address on the website",
  brand: "a logo, colors and a picture for link previews",
  booking: "a page where customers book a time"
} as const;
export type WeekDo = keyof typeof DO;
export interface DraftWeek {
  do: WeekDo;
  title: string;
  message: string;
}
export const WEEK_MAX = { title: 60, message: 200 } as const;

/** The model's steps, checked; null (the plain ones) when any is wrong: not
 *  worth a second call. */
export function readWeek(v: unknown, plain: (v: unknown, max: number) => string | { error: string }): DraftWeek[] | null {
  if (!Array.isArray(v) || v.length < 2 || v.length > 3) return null;
  const out: DraftWeek[] = [];
  for (const s of v as Record<string, unknown>[]) {
    if (!s || typeof s !== "object" || typeof s.do !== "string" || !Object.prototype.hasOwnProperty.call(DO, s.do) || out.some((x) => x.do === s.do)) return null;
    const title = plain(s.title, WEEK_MAX.title);
    const message = plain(s.message, WEEK_MAX.message);
    if (typeof title !== "string" || typeof message !== "string") return null;
    out.push({ do: s.do as WeekDo, title, message });
  }
  return out;
}

type Method = "idea" | "existing" | "surprise";
interface Words {
  /** The first message. draft: there is a draft website; none: there isn't */
  draft: Record<Method, string>;
  none: Record<Method, string>;
  week: string;
  site: string;
  /** Before a step's message: which connector it is for */
  on: string;
  /** Behind a step that needs a saved card */
  card: string;
  plain: Record<"people" | "offer" | "post", [title: string, message: string]>;
}

const WORDS: Record<DraftLang, Words> = {
  en: {
    draft: {
      idea: "Use {brand} to build my business. My draft website is there: turn it into a complete website with its own design, show it to me, and ask me if it can go live.",
      existing: "Use {brand} to build a new website for my business. A draft is there: turn it into a complete website with its own design, using only facts from me or my current website. Show it to me, tell me what is missing, and ask me if it can go live.",
      surprise: "Use {brand}. It picked a business idea for me and made a draft website: tell me the idea in one line, turn the draft into a complete website with its own design, show it to me, and ask me if it can go live."
    },
    none: {
      idea: "Use {brand} to start my company. Build a complete website for my idea, with its own design, and show it to me.",
      existing: "Use {brand} to build a new website for my business: complete, with its own design, using only facts from me or my current website. Show it to me and tell me what is missing.",
      surprise: "Use {brand} to start a company for me. Surprise me with a small business I can run myself, build a complete website for it, with its own design, and show it to me."
    },
    week: "Your first week",
    site: "Your website, finished and live",
    on: "On {brand}: ",
    card: "needs a saved card",
    plain: {
      people: ["Your first customers", "Help me find the first people who need this, and write each of them a short personal message that I can send myself."],
      offer: ["Something to buy", "Help me choose a first offer and a price, and put a payment link on my website."],
      post: ["Tell people about it", "Write a post about my business for my own social account and show it to me before it goes out."]
    }
  },
  nl: {
    draft: {
      idea: "Gebruik {brand} om mijn bedrijf te bouwen. Daar staat een eerste opzet van mijn website: maak er een complete website van met een eigen ontwerp, laat hem zien en vraag me of hij live mag.",
      existing: "Gebruik {brand} om een nieuwe website voor mijn bedrijf te bouwen. Daar staat een eerste opzet: maak er een complete website van met een eigen ontwerp, met alleen feiten van mij of mijn huidige website. Laat hem zien, zeg wat er nog mist en vraag me of hij live mag.",
      surprise: "Gebruik {brand}. Daar is een bedrijfsidee voor me gekozen en een eerste opzet van de website gemaakt: vertel me het idee in één zin, maak er een complete website van met een eigen ontwerp, laat hem zien en vraag me of hij live mag."
    },
    none: {
      idea: "Gebruik {brand} om mijn bedrijf te starten. Bouw een complete website voor mijn idee, met een eigen ontwerp, en laat hem zien.",
      existing: "Gebruik {brand} om een nieuwe website voor mijn bedrijf te bouwen: compleet, met een eigen ontwerp en alleen feiten van mij of mijn huidige website. Laat hem zien en zeg wat er nog mist.",
      surprise: "Gebruik {brand} om een bedrijf voor me te starten. Verras me met een klein bedrijf dat ik zelf kan runnen, bouw er een complete website voor met een eigen ontwerp en laat hem zien."
    },
    week: "Je eerste week",
    site: "Je website, af en live",
    on: "Op {brand}: ",
    card: "hiervoor is een opgeslagen kaart nodig",
    plain: {
      people: ["Je eerste klanten", "Help me de eerste mensen te vinden die dit nodig hebben, en schrijf elk van hen een kort persoonlijk bericht dat ik zelf kan sturen."],
      offer: ["Iets om te kopen", "Help me een eerste aanbod en een prijs te kiezen, en zet een betaallink op mijn website."],
      post: ["Vertel erover", "Schrijf een bericht over mijn bedrijf voor mijn eigen social account en laat het me zien voor je het plaatst."]
    }
  },
  "pt-br": {
    draft: {
      idea: "Use o {brand} para criar o meu negócio. O rascunho do meu site está lá: transforme em um site completo, com design próprio, me mostre e pergunte se pode ir ao ar.",
      existing: "Use o {brand} para criar um novo site para a minha empresa. Há um rascunho lá: transforme em um site completo, com design próprio, usando só fatos que vêm de mim ou do meu site atual. Me mostre, diga o que falta e pergunte se pode ir ao ar.",
      surprise: "Use o {brand}. Ele escolheu uma ideia de negócio para mim e fez um rascunho do site: me conte a ideia em uma frase, transforme o rascunho em um site completo, com design próprio, me mostre e pergunte se pode ir ao ar."
    },
    none: {
      idea: "Use o {brand} para abrir a minha empresa. Crie um site completo para a minha ideia, com design próprio, e me mostre.",
      existing: "Use o {brand} para criar um novo site para a minha empresa: completo, com design próprio, usando só fatos que vêm de mim ou do meu site atual. Me mostre e diga o que falta.",
      surprise: "Use o {brand} para abrir uma empresa para mim. Me surpreenda com um pequeno negócio que eu possa tocar, crie um site completo para ele, com design próprio, e me mostre."
    },
    week: "Sua primeira semana",
    site: "Seu site, pronto e no ar",
    on: "No {brand}: ",
    card: "precisa de um cartão salvo",
    plain: {
      people: ["Seus primeiros clientes", "Me ajude a encontrar as primeiras pessoas que precisam disso e escreva para cada uma uma mensagem curta e pessoal que eu mesmo possa enviar."],
      offer: ["Algo para comprar", "Me ajude a escolher uma primeira oferta e um preço, e coloque um link de pagamento no meu site."],
      post: ["Conte para as pessoas", "Escreva um post sobre o meu negócio para a minha própria rede social e me mostre antes de publicar."]
    }
  },
  es: {
    draft: {
      idea: "Usa {brand} para crear mi negocio. Allí está el borrador de mi web: conviértelo en una web completa con diseño propio, enséñamela y pregúntame si puede publicarse.",
      existing: "Usa {brand} para crear una web nueva para mi negocio. Allí hay un borrador: conviértelo en una web completa con diseño propio, usando solo datos míos o de mi web actual. Enséñamela, dime qué falta y pregúntame si puede publicarse.",
      surprise: "Usa {brand}. Ha elegido una idea de negocio para mí y ha hecho un borrador de la web: cuéntame la idea en una frase, convierte el borrador en una web completa con diseño propio, enséñamela y pregúntame si puede publicarse."
    },
    none: {
      idea: "Usa {brand} para crear mi empresa. Haz una web completa para mi idea, con diseño propio, y enséñamela.",
      existing: "Usa {brand} para crear una web nueva para mi negocio: completa, con diseño propio y usando solo datos míos o de mi web actual. Enséñamela y dime qué falta.",
      surprise: "Usa {brand} para crear una empresa para mí. Sorpréndeme con un negocio pequeño que pueda llevar yo, haz una web completa para él, con diseño propio, y enséñamela."
    },
    week: "Tu primera semana",
    site: "Tu web, terminada y publicada",
    on: "En {brand}: ",
    card: "necesita una tarjeta guardada",
    plain: {
      people: ["Tus primeros clientes", "Ayúdame a encontrar a las primeras personas que necesitan esto y escribe a cada una un mensaje corto y personal que pueda enviar yo."],
      offer: ["Algo que comprar", "Ayúdame a elegir una primera oferta y un precio, y pon un enlace de pago en mi web."],
      post: ["Cuéntaselo a la gente", "Escribe una publicación sobre mi negocio para mi propia red social y enséñamela antes de publicarla."]
    }
  },
  fr: {
    draft: {
      idea: "Utilise {brand} pour créer mon entreprise. La première version de mon site y est : fais-en un site complet avec son propre design, montre-le-moi et demande-moi s'il peut être mis en ligne.",
      existing: "Utilise {brand} pour créer un nouveau site pour mon entreprise. Une première version y est : fais-en un site complet avec son propre design, en utilisant seulement des faits qui viennent de moi ou de mon site actuel. Montre-le-moi, dis-moi ce qui manque et demande-moi s'il peut être mis en ligne.",
      surprise: "Utilise {brand}. Une idée d'entreprise y a été choisie pour moi, avec une première version du site : dis-moi l'idée en une phrase, fais de cette version un site complet avec son propre design, montre-le-moi et demande-moi s'il peut être mis en ligne."
    },
    none: {
      idea: "Utilise {brand} pour lancer mon entreprise. Crée un site complet pour mon idée, avec son propre design, et montre-le-moi.",
      existing: "Utilise {brand} pour créer un nouveau site pour mon entreprise : complet, avec son propre design, en utilisant seulement des faits qui viennent de moi ou de mon site actuel. Montre-le-moi et dis-moi ce qui manque.",
      surprise: "Utilise {brand} pour lancer une entreprise pour moi. Surprends-moi avec une petite activité que je peux gérer moi-même, crée un site complet pour elle, avec son propre design, et montre-le-moi."
    },
    week: "Votre première semaine",
    site: "Votre site, terminé et en ligne",
    on: "Sur {brand} : ",
    card: "demande une carte enregistrée",
    plain: {
      people: ["Vos premiers clients", "Aide-moi à trouver les premières personnes qui en ont besoin et écris à chacune un court message personnel que je peux envoyer moi-même."],
      offer: ["Quelque chose à acheter", "Aide-moi à choisir une première offre et un prix, et mets un lien de paiement sur mon site."],
      post: ["Faites-le savoir", "Écris une publication sur mon entreprise pour mon propre compte et montre-la-moi avant de la publier."]
    }
  },
  de: {
    draft: {
      idea: "Nutze {brand}, um mein Unternehmen aufzubauen. Dort liegt der Entwurf meiner Website: Mach daraus eine vollständige Website mit eigenem Design, zeig sie mir und frag mich, ob sie live gehen darf.",
      existing: "Nutze {brand}, um eine neue Website für mein Unternehmen zu bauen. Dort liegt ein Entwurf: Mach daraus eine vollständige Website mit eigenem Design, nur mit Fakten von mir oder meiner jetzigen Website. Zeig sie mir, sag mir, was fehlt, und frag mich, ob sie live gehen darf.",
      surprise: "Nutze {brand}. Dort wurde eine Geschäftsidee für mich ausgesucht und ein Entwurf der Website gemacht: Erzähl mir die Idee in einem Satz, mach aus dem Entwurf eine vollständige Website mit eigenem Design, zeig sie mir und frag mich, ob sie live gehen darf."
    },
    none: {
      idea: "Nutze {brand}, um mein Unternehmen zu starten. Bau eine vollständige Website für meine Idee, mit eigenem Design, und zeig sie mir.",
      existing: "Nutze {brand}, um eine neue Website für mein Unternehmen zu bauen: vollständig, mit eigenem Design und nur mit Fakten von mir oder meiner jetzigen Website. Zeig sie mir und sag mir, was fehlt.",
      surprise: "Nutze {brand}, um ein Unternehmen für mich zu starten. Überrasch mich mit einem kleinen Geschäft, das ich selbst führen kann, bau eine vollständige Website dafür, mit eigenem Design, und zeig sie mir."
    },
    week: "Deine erste Woche",
    site: "Deine Website, fertig und live",
    on: "Auf {brand}: ",
    card: "braucht eine hinterlegte Karte",
    plain: {
      people: ["Deine ersten Kunden", "Hilf mir, die ersten Menschen zu finden, die das brauchen, und schreib jedem eine kurze persönliche Nachricht, die ich selbst senden kann."],
      offer: ["Etwas zum Kaufen", "Hilf mir, ein erstes Angebot und einen Preis zu wählen, und setz einen Zahlungslink auf meine Website."],
      post: ["Erzähl davon", "Schreib einen Beitrag über mein Unternehmen für mein eigenes Konto und zeig ihn mir, bevor er veröffentlicht wird."]
    }
  }
};

const methodOf = (m: string | null | undefined): Method => (m === "existing" || m === "surprise" ? m : "idea");
const fill = (s: string, brand: Brand) => s.replace("{brand}", brand.name);

export interface FirstWeek {
  method: string | null | undefined;
  /** A draft website is ready and nobody changed it yet */
  draft: boolean;
  lang: DraftLang;
  brand: Brand;
}
/** The one first message, on the page and in the emails. */
export const firstMessage = (o: FirstWeek): string => fill(WORDS[o.lang][o.draft ? "draft" : "none"][methodOf(o.method)], o.brand);

/** The first week: the website first, then the steps that came with the draft,
 *  or the plain ones. Plain texts. */
export function firstWeek(o: FirstWeek & { week?: DraftWeek[] | null }): { title: string; steps: { title: string; message: string }[] } {
  const w = WORDS[o.lang];
  const rest = o.week ?? (["people", "offer", "post"] as const).map((k) => ({ do: k, title: w.plain[k][0], message: w.plain[k][1] }));
  return {
    title: w.week,
    steps: [{ title: w.site, message: firstMessage(o) }, ...rest.map((s) => ({ title: s.do === "booking" ? `${s.title} (${w.card})` : s.title, message: fill(w.on, o.brand) + s.message }))]
  };
}

/** start_draft.week, as stored by us. */
export function storedWeek(raw: string | null | undefined): DraftWeek[] | null {
  try {
    const v = JSON.parse(raw ?? "null");
    return readWeek(v, (x) => (typeof x === "string" ? x : { error: "not text" }));
  } catch {
    return null;
  }
}
