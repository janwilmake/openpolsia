// The one email to who joined a company through its Claude organisation
// (auto-connect.ts): we have their address from that organisation, not from
// them, so we tell them ourselves (GDPR art. 14 and 21(4)): who we are, where
// the address came from, what for, how to object. Once per person and company,
// also when they come back or by a second organisation. The 15-minute cron:
// tried again until it is sent, at most TRY_DAYS after they last came in;
// after a send whose answer got lost, the same key keeps it to one.
// Who joined before migration 0223 has told_at 'before' and gets it only
// after scripts/auto-connect-tell-earlier.sql, which makes it 'due': however
// long ago they last came in. Out of the team again by then: the mail says
// that instead. scripts/owner-yes-check.sql counts who is told and who isn't. In the person's language, else
// the owner's. Not one of our reminders: turning those off doesn't stop it.
import { sendPlatformEmail } from "../capabilities/email/mail";
import { plainLine } from "../platform/admin-card";
import { brandOf, type Brand } from "../platform/brand";
import { reserveDailyLimit } from "../platform/caps";
import { WELCOME_REPLY_TO } from "../platform/connect-welcome";
import type { Look } from "../platform/email-layout";
import { notEvalUser } from "../platform/evals";
import { unlinked } from "../platform/ideas/email";
import { DEFAULT_LANG, fill, isLang, langTag, type Lang } from "../platform/strings";
import type { Env } from "../platform/types";

const PER_RUN = 50;
const PER_DAY = 500;
const TRY_DAYS = 30;

/** left...: for who is out of the team again by the time we write. {company}, {brand}; privacy and terms are the words of their links */
type Words = { subject: string; hi: string; joined: string; source: string; leftSubject: string; left: string; leftSource: string; object: string; leave: string; complain: string; privacy: string; terms: string };
const WORDS: Record<Lang, Words> = {
  en: {
    subject: "You joined {company} on {brand}",
    hi: "Hi,",
    joined: "{company} lets its colleagues use {brand} through Claude. You used it, so you are now a member of {company}'s team, with an account here if you had none.",
    source: "We are Wilmake B.V. in Amsterdam. We got your email address from {company}'s Claude organisation. We keep it, and when you connected, to let you in. We do this because {company} asked us to: that is our legitimate interest, and theirs.",
    leftSubject: "Your email address and {company} on {brand}",
    left: "{company} lets its colleagues use {brand} through Claude. You used it and were a member of {company}'s team. You aren't any more. If you had no account here, we made one, and it is still there.",
    leftSource: "We are Wilmake B.V. in Amsterdam. We got your email address from {company}'s Claude organisation. We still keep it, and when you connected: for your account, and so that joining through Claude doesn't bring you back by itself. That is our legitimate interest, and theirs.",
    object: "You can object to this: reply to this email.",
    leave: "Or leave the team: ask Claude to take you out of {company}'s team on {brand}.",
    complain: "You can also complain to a data protection authority, such as the Autoriteit Persoonsgegevens in the Netherlands.",
    privacy: "What we keep, how long, who receives it and your other rights",
    terms: "Our terms, which we ask you to accept when you first sign in on our site"
  },
  nl: {
    subject: "Je zit nu bij {company} op {brand}",
    hi: "Hoi,",
    joined: "{company} laat collega's {brand} gebruiken via Claude. Jij hebt dat gedaan, dus je zit nu in het team van {company}, met een account hier als je dat nog niet had.",
    source: "Wij zijn Wilmake B.V. in Amsterdam. We kregen je e-mailadres van de Claude-organisatie van {company}. We bewaren het, en wanneer je verbinding maakte, om je binnen te laten. Dat doen we omdat {company} ons dat vroeg: dat is ons gerechtvaardigd belang, en dat van hen.",
    leftSubject: "Je e-mailadres en {company} op {brand}",
    left: "{company} laat collega's {brand} gebruiken via Claude. Jij hebt dat gedaan en zat in het team van {company}. Nu niet meer. Had je hier nog geen account, dan hebben we er een gemaakt, en dat is er nog.",
    leftSource: "Wij zijn Wilmake B.V. in Amsterdam. We kregen je e-mailadres van de Claude-organisatie van {company}. We bewaren het nog, en wanneer je verbinding maakte: voor je account, en zodat je niet vanzelf terugkomt via Claude. Dat is ons gerechtvaardigd belang, en dat van hen.",
    object: "Je kunt hiertegen bezwaar maken: beantwoord deze e-mail.",
    leave: "Of verlaat het team: vraag Claude om je uit het team van {company} op {brand} te halen.",
    complain: "Je kunt ook een klacht indienen bij een privacytoezichthouder, zoals de Autoriteit Persoonsgegevens.",
    privacy: "Wat we bewaren, hoe lang, wie het krijgt en je andere rechten (in het Engels)",
    terms: "Onze voorwaarden (in het Engels), die we je vragen te accepteren als je voor het eerst inlogt op onze site"
  },
  "pt-br": {
    subject: "Você entrou na equipe de {company} no {brand}",
    hi: "Olá,",
    joined: "{company} permite que colegas usem o {brand} pelo Claude. Você usou, então agora faz parte da equipe de {company}, com uma conta aqui se ainda não tinha uma.",
    source: "Somos a Wilmake B.V., em Amsterdã. Recebemos seu e-mail da organização de {company} no Claude. Guardamos o endereço, e quando você se conectou, para deixar você entrar. Fazemos isso porque {company} nos pediu: é nosso interesse legítimo, e o deles.",
    leftSubject: "Seu e-mail e {company} no {brand}",
    left: "{company} permite que colegas usem o {brand} pelo Claude. Você usou e fez parte da equipe de {company}. Agora não faz mais. Se você não tinha uma conta aqui, criamos uma, e ela ainda existe.",
    leftSource: "Somos a Wilmake B.V., em Amsterdã. Recebemos seu e-mail da organização de {company} no Claude. Ainda guardamos o endereço, e quando você se conectou: para a sua conta, e para que o acesso pelo Claude não traga você de volta sozinho. É nosso interesse legítimo, e o deles.",
    object: "Você pode se opor a isso: responda a este e-mail.",
    leave: "Ou saia da equipe: peça ao Claude para tirar você da equipe de {company} no {brand}.",
    complain: "Você também pode reclamar a uma autoridade de proteção de dados, como a Autoriteit Persoonsgegevens, na Holanda.",
    privacy: "O que guardamos, por quanto tempo, quem recebe e seus outros direitos (em inglês)",
    terms: "Nossos termos (em inglês), que pedimos que você aceite ao entrar no nosso site pela primeira vez"
  },
  es: {
    subject: "Ya formas parte de {company} en {brand}",
    hi: "Hola:",
    joined: "{company} permite que sus colegas usen {brand} desde Claude. Lo usaste, así que ahora formas parte del equipo de {company}, con una cuenta aquí si no tenías una.",
    source: "Somos Wilmake B.V., en Ámsterdam. Recibimos tu correo de la organización de {company} en Claude. Lo guardamos, y cuándo te conectaste, para dejarte entrar. Lo hacemos porque {company} nos lo pidió: es nuestro interés legítimo, y el suyo.",
    leftSubject: "Tu correo y {company} en {brand}",
    left: "{company} permite que sus colegas usen {brand} desde Claude. Lo usaste y formaste parte del equipo de {company}. Ya no formas parte. Si no tenías una cuenta aquí, creamos una, y sigue existiendo.",
    leftSource: "Somos Wilmake B.V., en Ámsterdam. Recibimos tu correo de la organización de {company} en Claude. Todavía lo guardamos, y cuándo te conectaste: para tu cuenta, y para que el acceso desde Claude no te haga volver por sí solo. Es nuestro interés legítimo, y el suyo.",
    object: "Puedes oponerte a esto: responde a este correo.",
    leave: "O deja el equipo: pídele a Claude que te saque del equipo de {company} en {brand}.",
    complain: "También puedes reclamar ante una autoridad de protección de datos, como la Autoriteit Persoonsgegevens, en los Países Bajos.",
    privacy: "Qué guardamos, cuánto tiempo, quién lo recibe y tus otros derechos (en inglés)",
    terms: "Nuestros términos (en inglés), que te pedimos aceptar cuando entres por primera vez en nuestro sitio"
  },
  fr: {
    subject: "Tu fais partie de {company} sur {brand}",
    hi: "Bonjour,",
    joined: "{company} permet à ses collègues d'utiliser {brand} depuis Claude. Tu l'as fait, donc tu fais maintenant partie de l'équipe de {company}, avec un compte ici si tu n'en avais pas.",
    source: "Nous sommes Wilmake B.V., à Amsterdam. Nous avons reçu ton adresse e-mail de l'organisation Claude de {company}. Nous la gardons, avec les dates de tes connexions, pour te laisser entrer. Nous le faisons parce que {company} nous l'a demandé : c'est notre intérêt légitime, et le leur.",
    leftSubject: "Ton adresse e-mail et {company} sur {brand}",
    left: "{company} permet à ses collègues d'utiliser {brand} depuis Claude. Tu l'as fait et tu as fait partie de l'équipe de {company}. Ce n'est plus le cas. Si tu n'avais pas de compte ici, nous en avons créé un, et il existe toujours.",
    leftSource: "Nous sommes Wilmake B.V., à Amsterdam. Nous avons reçu ton adresse e-mail de l'organisation Claude de {company}. Nous la gardons encore, avec les dates de tes connexions : pour ton compte, et pour que l'accès par Claude ne te fasse pas revenir tout seul. C'est notre intérêt légitime, et le leur.",
    object: "Tu peux t'y opposer : réponds à cet e-mail.",
    leave: "Ou quitte l'équipe : demande à Claude de te retirer de l'équipe de {company} sur {brand}.",
    complain: "Tu peux aussi porter plainte auprès d'une autorité de protection des données, comme l'Autoriteit Persoonsgegevens aux Pays-Bas.",
    privacy: "Ce que nous gardons, combien de temps, qui le reçoit et tes autres droits (en anglais)",
    terms: "Nos conditions (en anglais), que nous te demandons d'accepter à ta première connexion sur notre site"
  },
  de: {
    subject: "Du gehörst jetzt zu {company} auf {brand}",
    hi: "Hallo,",
    joined: "{company} lässt Kollegen {brand} über Claude nutzen. Du hast das getan, also gehörst du jetzt zum Team von {company}, mit einem Konto hier, falls du noch keins hattest.",
    source: "Wir sind Wilmake B.V. in Amsterdam. Deine E-Mail-Adresse haben wir von der Claude-Organisation von {company}. Wir speichern sie, und wann du dich verbunden hast, um dich hereinzulassen. Das tun wir, weil {company} uns darum gebeten hat: Das ist unser berechtigtes Interesse, und ihres.",
    leftSubject: "Deine E-Mail-Adresse und {company} auf {brand}",
    left: "{company} lässt Kollegen {brand} über Claude nutzen. Du hast das getan und warst im Team von {company}. Jetzt nicht mehr. Falls du hier noch kein Konto hattest, haben wir eins angelegt, und es besteht noch.",
    leftSource: "Wir sind Wilmake B.V. in Amsterdam. Deine E-Mail-Adresse haben wir von der Claude-Organisation von {company}. Wir speichern sie noch, und wann du dich verbunden hast: für dein Konto, und damit dich der Zugang über Claude nicht von selbst zurückbringt. Das ist unser berechtigtes Interesse, und ihres.",
    object: "Du kannst dem widersprechen: Antworte auf diese E-Mail.",
    leave: "Oder verlass das Team: Bitte Claude, dich aus dem Team von {company} auf {brand} zu nehmen.",
    complain: "Du kannst dich auch bei einer Datenschutzbehörde beschweren, zum Beispiel bei der Autoriteit Persoonsgegevens in den Niederlanden.",
    privacy: "Was wir speichern, wie lange, wer es bekommt und deine weiteren Rechte (auf Englisch)",
    terms: "Unsere Bedingungen (auf Englisch), um deren Zustimmung wir dich bitten, wenn du dich zum ersten Mal auf unserer Seite anmeldest"
  }
};

/** left: they left or were removed again; we still have their address, so they are told all the same */
export function joinedEmail(companyName: string, brand: Brand, lang: Lang, left = false): { subject: string; text: string; look: Look } {
  const w = WORDS[lang];
  // (a name can't bring a link or a line of its own: no mail app makes one of "evil.example" either)
  const say = (s: string) => fill(s, { company: unlinked(plainLine(companyName, 60)) || "Your company", brand: brand.name });
  const site = `https://${brand.siteDomain}`;
  return {
    subject: say(left ? w.leftSubject : w.subject),
    text: [w.hi, left ? w.left : w.joined, left ? w.leftSource : w.source, left ? w.object : `${w.object} ${w.leave}`, `${w.privacy}: ${site}/privacy#auto-connect`, w.complain, `${w.terms}: ${site}/terms`, `Jan\n${brand.name}`].map(say).join("\n\n") + "\n",
    look: { lang: langTag(lang), links: [{ url: `${site}/privacy#auto-connect`, words: w.privacy }, { url: `${site}/terms`, words: w.terms }] }
  };
}

export async function tellJoined(env: Pick<Env, "DB" | "RESEND_API_KEY">, now = Date.now()): Promise<number> {
  if (!env.RESEND_API_KEY) return 0;
  const { results } = await env.DB.prepare(
    `SELECT p.user_id, p.company_id, u.email, c.name, COALESCE(c.brand, u.brand) AS brand,
            (c.user_id = p.user_id OR EXISTS (SELECT 1 FROM company_member m WHERE m.company_id = p.company_id AND m.user_id = p.user_id)) AS member,
            COALESCE(pc.lang, sf.lang) AS lang, COALESCE(opc.lang, osf.lang) AS owner_lang
       FROM claude_org_person p JOIN "user" u ON u.id = p.user_id JOIN "company" c ON c.id = p.company_id
       LEFT JOIN plan_mail_code pc ON pc.user_id = p.user_id LEFT JOIN start_flow sf ON sf.user_id = p.user_id
       LEFT JOIN plan_mail_code opc ON opc.user_id = c.user_id LEFT JOIN start_flow osf ON osf.user_id = c.user_id
      WHERE p.joined = 1 AND (p.told_at = 'due' OR (p.told_at IS NULL AND p.last_at >= ?1)) AND ${notEvalUser("p.user_id")}
        AND NOT EXISTS (SELECT 1 FROM claude_org_person t WHERE t.user_id = p.user_id AND t.company_id = p.company_id AND t.told_at <> 'due')
      GROUP BY p.user_id, p.company_id ORDER BY MAX(p.told_at = 'due') DESC, MAX(p.last_at) DESC LIMIT ${PER_RUN}`
  )
    .bind(new Date(now - TRY_DAYS * 86400_000).toISOString())
    .all<{ user_id: string; company_id: string; email: string; name: string; brand: string | null; member: number; lang: string | null; owner_lang: string | null }>();
  let sent = 0;
  for (const r of results ?? []) {
    if (!(await reserveDailyLimit(env.DB, "auto_connect_told_email", PER_DAY))) break;
    const lang = [r.lang, r.owner_lang].find(isLang) ?? DEFAULT_LANG;
    const brand = brandOf(r.brand);
    const ok = await sendPlatformEmail(env.RESEND_API_KEY, { to: r.email, ...joinedEmail(r.name, brand, lang, !r.member), brand, replyTo: WELCOME_REPLY_TO, textIsData: true }, `auto-connect-told:${r.company_id}:${r.user_id}${r.member ? "" : ":left"}`);
    if (!ok) {
      console.error("auto-connect: who joined not told yet", r.company_id, r.user_id);
      continue;
    }
    await env.DB.prepare(`UPDATE claude_org_person SET told_at = ? WHERE user_id = ? AND company_id = ? AND joined = 1 AND (told_at IS NULL OR told_at = 'due')`).bind(new Date(now).toISOString(), r.user_id, r.company_id).run();
    sent++;
  }
  return sent;
}
