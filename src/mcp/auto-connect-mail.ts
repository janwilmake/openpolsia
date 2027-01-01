// The one email to who joined a company through its Claude organisation
// (auto-connect.ts): we have their address from that organisation, not from
// them, so we tell them ourselves (GDPR art. 14 and 21(4)): who we are, where
// the address came from, what for, how to object; the rest is at
// /privacy#auto-connect. For who is in the team it is a welcome first: what
// they can ask Claude, nothing to install (they came in by Claude already).
// Deleting the account is theirs to do at /account: it needs a sign-in with
// the same address, and keeps them out after (claude-org.ts forgetPerson).
// Once per person and company, also when they come back or by a second
// organisation. The 15-minute cron: tried again until it is sent, at most TRY_DAYS after they last came in;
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

/** The welcome; object: a line of its own (GDPR art. 21(4)); left...: for who is out of the team again by the time we
 *  write. {company}, {brand}, {email}, {account}. more, account, rights,
 *  leftPrivacy and leftTerms are the words of their links. What it says they
 *  can do, a member can by this connection (auto-connect.ts
 *  AUTO_COMPANY_TOOLS); putting a tool live is an admin's */
type Words = Record<"hi" | "subject" | "welcome" | "brain" | "more" | "source" | "remove" | "account" | "object" | "rights" | "ask" | "sign", string> & { asks: string[] } & Record<"leftSubject" | "left" | "leftSource" | "leftObject" | "leftComplain" | "leftPrivacy" | "leftTerms", string>;
const WORDS: Record<Lang, Words> = {
  en: {
    hi: "Hi,",
    subject: "{brand} is in your Claude at {company}",
    welcome: "Welcome to {brand}! {company} added it to Claude for the team, and you came in with {email}. You don't have to install anything.",
    brain: "It gives your team one shared company brain. You use it by just asking Claude, for example:",
    asks: ["Write down how we do this task, so everyone's AI follows it", "What did we decide about this, and where is the file?", "Build a small tool for our team, with our own sign-in"],
    more: "More ideas",
    source: "{company} asked us to let its team in. So we got your email address from its Claude organisation, and made you an account if you had none.",
    remove: "You can delete your account yourself at any time, in your {account}",
    account: "account settings",
    object: "You can object to this use of your address: just reply.",
    rights: "What we keep and your rights",
    ask: "Any question? Just reply too.",
    sign: "Jan\nWilmake B.V. in Amsterdam, the company behind {brand}",
    leftSubject: "Your email address and {company} on {brand}",
    left: "{company} lets its colleagues use {brand} through Claude. You used it and were a member of {company}'s team. You aren't any more. If you had no account here, we made one, and it is still there.",
    leftSource: "We are Wilmake B.V. in Amsterdam. We got your email address from {company}'s Claude organisation. We still keep it, and when you connected: for your account, and so that joining through Claude doesn't bring you back by itself. That is our legitimate interest, and theirs.",
    leftObject: "You can object to this: reply to this email.",
    leftComplain: "You can also complain to a data protection authority, such as the Autoriteit Persoonsgegevens in the Netherlands.",
    leftPrivacy: "What we keep, how long, who receives it and your other rights",
    leftTerms: "Our terms, which we ask you to accept when you first sign in on our site"
  },
  nl: {
    hi: "Hoi,",
    subject: "{brand} zit in je Claude bij {company}",
    welcome: "Welkom bij {brand}! {company} heeft het voor het team aan Claude toegevoegd, en jij kwam binnen met {email}. Je hoeft niets te installeren.",
    brain: "Het geeft je team één gedeeld bedrijfsbrein. Je gebruikt het door het gewoon aan Claude te vragen, bijvoorbeeld:",
    asks: ["Schrijf op hoe we deze taak doen, zodat ieders AI het zo doet", "Wat hebben we hierover besloten, en waar staat het bestand?", "Bouw een kleine tool voor ons team, met onze eigen login"],
    more: "Meer ideeën (in het Engels)",
    source: "{company} vroeg ons om het team binnen te laten. Daarom kregen we je e-mailadres van hun Claude-organisatie, en maakten we een account voor je als je dat nog niet had.",
    remove: "Je kunt je account altijd zelf verwijderen, in je {account}",
    account: "accountinstellingen",
    object: "Je kunt bezwaar maken tegen dit gebruik van je adres: beantwoord gewoon deze e-mail.",
    rights: "Wat we bewaren en je rechten (in het Engels)",
    ask: "Een vraag? Antwoord ook gewoon.",
    sign: "Jan\nWilmake B.V. in Amsterdam, het bedrijf achter {brand}",
    leftSubject: "Je e-mailadres en {company} op {brand}",
    left: "{company} laat collega's {brand} gebruiken via Claude. Jij hebt dat gedaan en zat in het team van {company}. Nu niet meer. Had je hier nog geen account, dan hebben we er een gemaakt, en dat is er nog.",
    leftSource: "Wij zijn Wilmake B.V. in Amsterdam. We kregen je e-mailadres van de Claude-organisatie van {company}. We bewaren het nog, en wanneer je verbinding maakte: voor je account, en zodat je niet vanzelf terugkomt via Claude. Dat is ons gerechtvaardigd belang, en dat van hen.",
    leftObject: "Je kunt hiertegen bezwaar maken: beantwoord deze e-mail.",
    leftComplain: "Je kunt ook een klacht indienen bij een privacytoezichthouder, zoals de Autoriteit Persoonsgegevens.",
    leftPrivacy: "Wat we bewaren, hoe lang, wie het krijgt en je andere rechten (in het Engels)",
    leftTerms: "Onze voorwaarden (in het Engels), die we je vragen te accepteren als je voor het eerst inlogt op onze site"
  },
  "pt-br": {
    hi: "Olá,",
    subject: "O {brand} está no seu Claude em {company}",
    welcome: "Boas-vindas ao {brand}! {company} adicionou o {brand} ao Claude para a equipe, e você entrou com {email}. Não precisa instalar nada.",
    brain: "Ele dá à sua equipe um cérebro da empresa, compartilhado. Para usar, é só pedir ao Claude, por exemplo:",
    asks: ["Anote como fazemos esta tarefa, para que a IA de todos siga", "O que decidimos sobre isso, e onde está o arquivo?", "Crie uma pequena ferramenta para a nossa equipe, com o nosso próprio login"],
    more: "Mais ideias (em inglês)",
    source: "{company} nos pediu para deixar a equipe entrar. Por isso recebemos seu e-mail da organização deles no Claude, e criamos uma conta para você se ainda não tinha uma.",
    remove: "Você pode excluir sua conta a qualquer momento, nas {account}",
    account: "configurações da sua conta",
    object: "Você pode se opor a este uso do seu endereço: é só responder a este e-mail.",
    rights: "O que guardamos e seus direitos (em inglês)",
    ask: "Alguma dúvida? Também é só responder.",
    sign: "Jan\nWilmake B.V., em Amsterdã, a empresa por trás do {brand}",
    leftSubject: "Seu e-mail e {company} no {brand}",
    left: "{company} permite que colegas usem o {brand} pelo Claude. Você usou e fez parte da equipe de {company}. Agora não faz mais. Se você não tinha uma conta aqui, criamos uma, e ela ainda existe.",
    leftSource: "Somos a Wilmake B.V., em Amsterdã. Recebemos seu e-mail da organização de {company} no Claude. Ainda guardamos o endereço, e quando você se conectou: para a sua conta, e para que o acesso pelo Claude não traga você de volta sozinho. É nosso interesse legítimo, e o deles.",
    leftObject: "Você pode se opor a isso: responda a este e-mail.",
    leftComplain: "Você também pode reclamar a uma autoridade de proteção de dados, como a Autoriteit Persoonsgegevens, na Holanda.",
    leftPrivacy: "O que guardamos, por quanto tempo, quem recebe e seus outros direitos (em inglês)",
    leftTerms: "Nossos termos (em inglês), que pedimos que você aceite ao entrar no nosso site pela primeira vez"
  },
  es: {
    hi: "Hola:",
    subject: "{brand} está en tu Claude en {company}",
    welcome: "¡Te damos la bienvenida a {brand}! {company} lo añadió a Claude para el equipo, y entraste con {email}. No tienes que instalar nada.",
    brain: "Le da a tu equipo un cerebro de empresa compartido. Para usarlo, solo pídeselo a Claude, por ejemplo:",
    asks: ["Anota cómo hacemos esta tarea, para que la IA de todos la siga", "¿Qué decidimos sobre esto, y dónde está el archivo?", "Crea una pequeña herramienta para nuestro equipo, con nuestro propio inicio de sesión"],
    more: "Más ideas (en inglés)",
    source: "{company} nos pidió que dejáramos entrar a su equipo. Por eso recibimos tu correo de su organización en Claude, y te creamos una cuenta si no tenías una.",
    remove: "Puedes eliminar tu cuenta cuando quieras, en los {account}",
    account: "ajustes de tu cuenta",
    object: "Puedes oponerte a este uso de tu dirección: solo responde a este correo.",
    rights: "Qué guardamos y tus derechos (en inglés)",
    ask: "¿Alguna pregunta? También puedes responder.",
    sign: "Jan\nWilmake B.V., en Ámsterdam, la empresa detrás de {brand}",
    leftSubject: "Tu correo y {company} en {brand}",
    left: "{company} permite que sus colegas usen {brand} desde Claude. Lo usaste y formaste parte del equipo de {company}. Ya no formas parte. Si no tenías una cuenta aquí, creamos una, y sigue existiendo.",
    leftSource: "Somos Wilmake B.V., en Ámsterdam. Recibimos tu correo de la organización de {company} en Claude. Todavía lo guardamos, y cuándo te conectaste: para tu cuenta, y para que el acceso desde Claude no te haga volver por sí solo. Es nuestro interés legítimo, y el suyo.",
    leftObject: "Puedes oponerte a esto: responde a este correo.",
    leftComplain: "También puedes reclamar ante una autoridad de protección de datos, como la Autoriteit Persoonsgegevens, en los Países Bajos.",
    leftPrivacy: "Qué guardamos, cuánto tiempo, quién lo recibe y tus otros derechos (en inglés)",
    leftTerms: "Nuestros términos (en inglés), que te pedimos aceptar cuando entres por primera vez en nuestro sitio"
  },
  fr: {
    hi: "Bonjour,",
    subject: "{brand} est dans ton Claude chez {company}",
    welcome: "Bienvenue sur {brand} ! {company} l'a ajouté à Claude pour l'équipe, et tu y accèdes avec {email}. Tu n'as rien à installer.",
    brain: "Il donne à ton équipe un cerveau d'entreprise partagé. Pour l'utiliser, demande simplement à Claude, par exemple :",
    asks: ["Note comment nous faisons cette tâche, pour que l'IA de chacun la suive", "Qu'avons-nous décidé à ce sujet, et où est le fichier ?", "Crée un petit outil pour notre équipe, avec notre propre connexion"],
    more: "Plus d'idées (en anglais)",
    source: "{company} nous a demandé de laisser entrer son équipe. Nous avons donc reçu ton adresse e-mail de son organisation Claude, et créé un compte pour toi si tu n'en avais pas.",
    remove: "Tu peux supprimer ton compte toi-même à tout moment, dans les {account}",
    account: "paramètres de ton compte",
    object: "Tu peux t'opposer à cette utilisation de ton adresse : réponds simplement à cet e-mail.",
    rights: "Ce que nous gardons et tes droits (en anglais)",
    ask: "Une question ? Réponds aussi, tout simplement.",
    sign: "Jan\nWilmake B.V., à Amsterdam, l'entreprise derrière {brand}",
    leftSubject: "Ton adresse e-mail et {company} sur {brand}",
    left: "{company} permet à ses collègues d'utiliser {brand} depuis Claude. Tu l'as fait et tu as fait partie de l'équipe de {company}. Ce n'est plus le cas. Si tu n'avais pas de compte ici, nous en avons créé un, et il existe toujours.",
    leftSource: "Nous sommes Wilmake B.V., à Amsterdam. Nous avons reçu ton adresse e-mail de l'organisation Claude de {company}. Nous la gardons encore, avec les dates de tes connexions : pour ton compte, et pour que l'accès par Claude ne te fasse pas revenir tout seul. C'est notre intérêt légitime, et le leur.",
    leftObject: "Tu peux t'y opposer : réponds à cet e-mail.",
    leftComplain: "Tu peux aussi porter plainte auprès d'une autorité de protection des données, comme l'Autoriteit Persoonsgegevens aux Pays-Bas.",
    leftPrivacy: "Ce que nous gardons, combien de temps, qui le reçoit et tes autres droits (en anglais)",
    leftTerms: "Nos conditions (en anglais), que nous te demandons d'accepter à ta première connexion sur notre site"
  },
  de: {
    hi: "Hallo,",
    subject: "{brand} ist in deinem Claude bei {company}",
    welcome: "Willkommen bei {brand}! {company} hat es für das Team zu Claude hinzugefügt, und du bist mit {email} dabei. Du musst nichts installieren.",
    brain: "Es gibt deinem Team ein gemeinsames Firmengehirn. Du nutzt es, indem du einfach Claude fragst, zum Beispiel:",
    asks: ["Schreib auf, wie wir diese Aufgabe machen, damit die KI von allen sich daran hält", "Was haben wir dazu entschieden, und wo ist die Datei?", "Bau ein kleines Tool für unser Team, mit unserer eigenen Anmeldung"],
    more: "Mehr Ideen (auf Englisch)",
    source: "{company} hat uns gebeten, das Team hereinzulassen. Deshalb haben wir deine E-Mail-Adresse von der Claude-Organisation der Firma bekommen und dir ein Konto angelegt, falls du noch keins hattest.",
    remove: "Du kannst dein Konto jederzeit selbst löschen, in deinen {account}",
    account: "Kontoeinstellungen",
    object: "Du kannst dieser Nutzung deiner Adresse widersprechen: Antworte einfach auf diese E-Mail.",
    rights: "Was wir speichern und deine Rechte (auf Englisch)",
    ask: "Eine Frage? Antworte auch einfach.",
    sign: "Jan\nWilmake B.V. in Amsterdam, die Firma hinter {brand}",
    leftSubject: "Deine E-Mail-Adresse und {company} auf {brand}",
    left: "{company} lässt Kollegen {brand} über Claude nutzen. Du hast das getan und warst im Team von {company}. Jetzt nicht mehr. Falls du hier noch kein Konto hattest, haben wir eins angelegt, und es besteht noch.",
    leftSource: "Wir sind Wilmake B.V. in Amsterdam. Deine E-Mail-Adresse haben wir von der Claude-Organisation von {company}. Wir speichern sie noch, und wann du dich verbunden hast: für dein Konto, und damit dich der Zugang über Claude nicht von selbst zurückbringt. Das ist unser berechtigtes Interesse, und ihres.",
    leftObject: "Du kannst dem widersprechen: Antworte auf diese E-Mail.",
    leftComplain: "Du kannst dich auch bei einer Datenschutzbehörde beschweren, zum Beispiel bei der Autoriteit Persoonsgegevens in den Niederlanden.",
    leftPrivacy: "Was wir speichern, wie lange, wer es bekommt und deine weiteren Rechte (auf Englisch)",
    leftTerms: "Unsere Bedingungen (auf Englisch), um deren Zustimmung wir dich bitten, wenn du dich zum ersten Mal auf unserer Seite anmeldest"
  }
};

/** email: the address they came in with. left: they left or were removed
 *  again; we still have their address, so they are told all the same */
export function joinedEmail(companyName: string, email: string, brand: Brand, lang: Lang, left = false): { subject: string; text: string; look: Look } {
  const w = WORDS[lang];
  // (a name can't bring a link or a line of its own: no mail app makes one of "evil.example" either)
  const vars = { company: unlinked(plainLine(companyName, 60)) || "Your company", brand: brand.name, email: plainLine(email, 254), account: w.account };
  const say = (s: string) => fill(s, vars);
  const site = `https://${brand.siteDomain}`;
  const privacy = `${site}/privacy#auto-connect`;
  const mail = (subject: string, parts: string[], links: Look["links"]) => ({ subject: say(subject), text: parts.map(say).join("\n\n") + "\n", look: { lang: langTag(lang), links } });
  if (left)
    return mail(w.leftSubject, [w.hi, w.left, w.leftSource, w.leftObject, `${w.leftPrivacy}: ${privacy}`, w.leftComplain, `${w.leftTerms}: ${site}/terms`, `Jan\n${brand.name}`], [
      { url: privacy, words: w.leftPrivacy },
      { url: `${site}/terms`, words: w.leftTerms }
    ]);
  return mail(w.subject, [w.hi, w.welcome, w.brain, w.asks.map((a) => `- "${a}"`).join("\n"), `${w.more}: ${site}/for/teams`, w.source, `${w.remove}: ${site}/account`, w.object, `${w.rights}: ${privacy}`, w.ask, w.sign], [
    { url: `${site}/for/teams`, words: w.more },
    { url: `${site}/account`, words: w.account },
    { url: privacy, words: w.rights }
  ]);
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
    const ok = await sendPlatformEmail(env.RESEND_API_KEY, { to: r.email, ...joinedEmail(r.name, r.email, brand, lang, !r.member), brand, replyTo: WELCOME_REPLY_TO, textIsData: true }, `auto-connect-told:${r.company_id}:${r.user_id}${r.member ? "" : ":left"}`);
    if (!ok) {
      console.error("auto-connect: who joined not told yet", r.company_id, r.user_id);
      continue;
    }
    await env.DB.prepare(`UPDATE claude_org_person SET told_at = ? WHERE user_id = ? AND company_id = ? AND joined = 1 AND (told_at IS NULL OR told_at = 'due')`).bind(new Date(now).toISOString(), r.user_id, r.company_id).run();
    sent++;
  }
  return sent;
}
