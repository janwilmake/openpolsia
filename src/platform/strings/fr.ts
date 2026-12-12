// French (en.ts says what each text is for).
import type { Strings } from "./en";

export const fr: Strings = {
  landing: {
    title: "{brand} : l'IA qui gère votre entreprise pendant que vous dormez",
    description: "Site web, e-mail, paiements et clients, depuis l'IA que vous utilisez déjà.",
    h1: "L'IA qui gère votre entreprise *pendant que vous dormez*",
    sub: "Site web, e-mail, paiements et clients, depuis l'IA que vous utilisez déjà.",
    cta: "Commencer",
    story: "Comment nous l'avons construit",
    signIn: "Se connecter",
    only: "Le seul outil qu'il vous faut.",
    language: "Langue",
    english: "Ces pages sont en anglais :"
  },
  start: {
    choose: "Que voulez-vous faire ?",
    chooseNew: "Créer une entreprise",
    chooseGrow: "Développer mon entreprise",
    idea: "Quelle est votre idée ?",
    ideaHint: "Une ligne suffit",
    build: "Créer mon idée",
    or: "ou",
    surprise: "Surprenez-moi",
    grow: "Quelle entreprise ?",
    growHint: "Son nom ou son site, et ce qu'elle fait",
    next: "Continuer",
    empty: "Écrivez d'abord une ligne.",
    long: "500 caractères au maximum.",
    many: "Cela fait beaucoup de nouvelles entreprises en un jour. Continuez demain, ou depuis votre tableau de bord.",
    back: "Retour"
  },
  ai: {
    title: "Quelle IA utilisez-vous ?",
    other: "Autre",
    claude: "Toutes les offres, même Free",
    chatgpt: "Offre Business, Enterprise ou Edu",
    claudeCode: "Dans votre terminal",
    cursor: "L'application sur votre ordinateur",
    computer: "Sur un ordinateur"
  },
  connect: {
    title: "Ajoutez {brand} à {ai}",
    claudeButton: "Ajouter à Claude",
    claudeSteps: "Cliquez ensuite sur *Continue*, *Add* et *Connect*, puis autorisez l'accès.",
    claudePhone: "Utilisez le navigateur du téléphone, pas l'application Claude. Il apparaît ensuite dans l'application.",
    claudeNote: "Offre Free : un seul connecteur personnalisé. Team et Enterprise : un Owner l'ajoute.",
    chatgptNeeds: "Il faut ChatGPT Business, Enterprise ou Edu, et un administrateur qui l'autorise.",
    chatgptInstead: "Une autre offre ? L'offre gratuite de Claude fonctionne.",
    chatgptButton: "Ouvrir les plugins ChatGPT",
    chatgptStep1: "Cliquez sur *+*, puis sur *Add custom MCP server*.",
    chatgptStep2: "Nom : *{brand}*. Authentication : *OAuth*. Server URL :",
    chatgptStep3: "*I understand and want to continue*, *Create as a plugin*, installez-le et connectez-vous.",
    terminal: "Collez ceci dans votre terminal. Un navigateur s'ouvre : connectez-vous et autorisez l'accès.",
    terminalNote: "Pas de commande login ? Tapez /mcp dans Claude Code.",
    cursorButton: "Ajouter à Cursor",
    cursorSteps: "Confirmez dans Cursor, puis connectez-vous et autorisez l'accès.",
    cursorFile: "Le bouton ne marche pas ? Mettez ceci dans ~/.cursor/mcp.json",
    allSteps: "Toutes les étapes",
    english: "Ces étapes sont en anglais :",
    address: "Adresse",
    computer: "{ai} se connecte sur un ordinateur. Ouvrez ceci là-bas et connectez-vous :",
    useClaudeNow: "Utiliser Claude",
    useClaude: "Utiliser Claude sur ce téléphone",
    copy: "Copier",
    copied: "Copié",
    waiting: "En attente de la connexion",
    stopped: "Pas encore connecté.",
    check: "Vérifier à nouveau",
    connected: "Connecté",
    another: "Utiliser une autre IA"
  },
  done: {
    title: "{ai} est connecté",
    allow: "D'abord ceci, pour que Claude ne demande pas à chaque étape",
    allowSteps: "Ouvrez-y {brand}. Sous *Tool permissions*, mettez chaque groupe sur *Always allow*.",
    allowOpen: "Ouvrir les connecteurs de Claude",
    allowSafe: "Les vrais paiements et remboursements attendent toujours votre clic. Les e-mails partent tout de suite. Avant de publier, Claude doit vous demander.",
    paste: "Envoyez maintenant ceci à {ai} :",
    firstNew: "Utilise {brand} pour créer mon entreprise.",
    firstGrow: "Utilise {brand} pour développer mon entreprise.",
    ready: "Votre nouvelle entreprise est prête",
    newIdea: "Utilise {brand} pour créer mon entreprise {company} et mets son site en ligne.",
    newSurprise: "Utilise {brand} pour me surprendre : choisis une activité qui me correspond et crée-la dans mon entreprise {company}.",
    growThis: "Utilise {brand} pour développer mon entreprise {company}.",
    open: "Ouvrir {ai}",
    claudeNote: "Ça ne marche pas ? Dans le chat : *+*, *Connectors*, activez {brand}.",
    chatgptNote: "Tapez d'abord @ dans le chat et choisissez {brand}.",
    joined: "Vous avez rejoint {company}",
    joinUse: "Utilise {brand} pour l'entreprise {company}.",
    joinLook: "Montre-moi ce qu'elle fait, ce qui est en ligne et par où je peux commencer.",
    joinBy: "{by} a écrit ce message. Lisez-le avant de l'envoyer.",
    dashboard: "Tableau de bord"
  },
  signIn: {
    title: "Se connecter",
    google: "Se connecter avec Google",
    microsoft: "Se connecter avec Microsoft",
    or: "ou",
    email: "Se connecter par e-mail",
    emailLabel: "E-mail",
    send: "Recevoir un lien",
    trust: "Pas de mot de passe. Nous n'en voyons jamais.",
    terms: "Conditions",
    privacy: "Confidentialité",
    back: "Retour",
    signedInAs: "Vous êtes connecté en tant que {email}.",
    sameBrowser: "Ouvrez le lien dans ce navigateur pour continuer où vous en êtes.",
    badEmail: "Ce n'est pas une adresse e-mail.",
    microsoftFailed: "Microsoft n'a pas confirmé d'adresse e-mail pour ce compte. Utilisez Google ou un lien par e-mail.",
    cant: "Connexion impossible",
    cantUse: "La connexion avec {provider} n'est pas disponible pour le moment.",
    triesTitle: "Trop de tentatives",
    tries: "Attendez une minute, puis réessayez.",
    emailsTitle: "Trop d'e-mails",
    emails: "Utilisez l'e-mail le plus récent, ou réessayez demain.",
    pausedTitle: "Envoi impossible pour le moment",
    paused: "Les e-mails de connexion sont en pause jusqu'à demain. Utilisez Google ou Microsoft.",
    sentTitle: "Regardez vos e-mails",
    sent: "Nous avons envoyé à {email} comment se connecter. Un lien fonctionne {minutes} minutes, une seule fois.",
    expiredTitle: "Lien expiré",
    expired: "Ce lien a déjà servi ou est trop ancien. Un lien fonctionne {minutes} minutes, une seule fois.",
    useTitle: "Utilisez {provider}",
    use: "{email} se connecte ici avec {provider}.",
    confirmTitle: "Se connecter ?",
    confirm: "En tant que {email}.",
    signsOut: "Vous êtes connecté en tant que {email} : ce compte sera déconnecté."
  },
  routines: {
    one: "Mets en place mes routines {brand} pour développer mon entreprise.",
    many: "Mets en place mes routines {brand} pour développer mon entreprise, pour toutes mes entreprises."
  },
  ideas: {
    active: "Dernière activité : {when}",
    visitors: "visiteurs {n} (avant : {before})",
    signups: "inscriptions {n} (avant : {before})",
    revenue: "revenus {n} (avant : {before})",
    week: "7 jours : ",
    message: "Faisons cette idée de {brand} : {title} ({code})",
    remove: "Supprimer {company}",
    ask: "Répondez avec un lien sur vous, ou avec ce que vous préférez faire.",
    footer: "Écrit par votre propre IA à partir de ce qui s'est passé dans vos entreprises. Répondez avec ce que vous préférez faire, ou {stop}.",
    stop: "arrêtez ces e-mails",
    paste: "Copiez ceci dans {ai}",
    yourAi: "votre IA",
    copy: "Copier",
    copyOpen: "Copier et ouvrir {ai}",
    copied: "Copié",
    off: "Vos idées du jour sont désactivées",
    backOn: "Pour les réactiver : {url}",
    stopAsk: "Arrêter vos idées du jour ?",
    stopNow: "Arrêter les e-mails",
    stopped: "Arrêté",
    stoppedLine: "Vous ne recevrez plus ces e-mails. Pour les reprendre, demandez vos idées du jour à votre IA."
  },
  mail: {
    subject: "Connexion à {brand}",
    hi: "Bonjour,",
    as: "Connectez-vous en tant que {email} :",
    use: "{email} se connecte ici avec {provider}, pas avec un lien par e-mail. Choisissez {provider} sur la page de connexion :",
    works: "Le lien fonctionne {minutes} minutes, une seule fois.",
    ignore: "Vous n'avez rien demandé ? Ignorez cet e-mail."
  },
  build: {
    yes: "Jan le crée pour moi",
    note: "Prêt sous {days} jours ouvrés. Jan, qui développe {brand}, rejoint votre entreprise comme membre et peut voir et modifier ce qu'elle contient. Vous pouvez retirer Jan à tout moment.",
    no: "Je le crée avec ma propre IA",
    full: "Les places de Jan pour aujourd'hui sont prises.",
    own: "Votre propre IA peut le créer maintenant.",
    agree: "En continuant, vous acceptez les {terms} et la {privacy}.",
    terms: "Conditions",
    privacy: "Politique de confidentialité",
    joined: "*Jan crée votre première version.* Vous recevrez un e-mail quand elle sera prête, sous {days} jours ouvrés. Vous pouvez déjà connecter votre IA.",
    onlyNew: "Jan crée seulement la première entreprise d'un nouveau compte.",
    missed: "Jan n'a pas rejoint votre entreprise, et aucune entreprise n'a été créée. Connectez votre IA maintenant : elle crée votre première version avec vous.",
    first: "Utilise {brand} pour regarder mon entreprise. Jan crée le site, donc n'en crée pas. Aide-moi à définir à qui elle s'adresse, ce que je vends et à quel prix.",
    hi: "Bonjour,",
    hiName: "Bonjour {name},",
    receivedSubject: "Jan crée votre première version",
    received: `Vous nous avez demandé de créer la première version de "{company}". Voici la suite :

- Jan, qui développe {brand}, est membre de votre entreprise et peut voir et modifier ce qu'elle contient.
- Jan crée votre site avec Claude. Vous recevrez un e-mail quand il sera prêt, sous {days} jours ouvrés. Il n'est mis en ligne que quand vous le dites.
- Vous pouvez déjà connecter votre propre IA : {site}/start

Quelque chose d'indispensable ? Répondez à cet e-mail : Jan le lit.

Vous avez changé d'avis ? Cliquez sur "Remove Jan" : {site}/dashboard`,
    readySubject: "Votre première version est prête",
    ready: `La première version de "{company}" est prête. La voici (connectez-vous d'abord) :
{preview}

Pour la modifier ou la mettre en ligne :
- Connectez votre propre IA et demandez-lui : {site}/start
- Ou répondez à cet e-mail avec ce que vous voulez, et Jan le fait.

Jan est toujours membre de votre entreprise, pour vous aider. Pour y mettre fin, cliquez sur "Remove Jan" : {site}/dashboard`
  }
};
