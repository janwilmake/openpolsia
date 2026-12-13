// Dutch (en.ts says what each text is for).
import type { Strings } from "./en";

export const nl: Strings = {
  landing: {
    title: "{brand}: AI die je bedrijf runt terwijl je slaapt",
    description: "Website, e-mail, betalingen en klanten, vanuit de AI die je al gebruikt.",
    h1: "AI die je bedrijf runt *terwijl je slaapt*",
    sub: "Website, e-mail, betalingen en klanten, vanuit de AI die je al gebruikt.",
    cta: "Aan de slag",
    story: "Hoe we het bouwden",
    signIn: "Inloggen",
    only: "De enige tool die je nodig hebt.",
    language: "Taal",
    english: "Deze pagina's zijn in het Engels:"
  },
  start: {
    choose: "Wat wil je doen?",
    chooseNew: "Een nieuw bedrijf starten",
    chooseGrow: "Mijn bedrijf laten groeien",
    idea: "Wat is je idee?",
    ideaHint: "Eén regel is genoeg",
    build: "Bouw mijn idee",
    or: "of",
    surprise: "Verras me",
    grow: "Welk bedrijf?",
    growHint: "De naam of website, en wat het doet",
    next: "Verder",
    empty: "Schrijf eerst één regel.",
    long: "Maximaal 500 tekens.",
    many: "Dat zijn veel nieuwe bedrijven op één dag. Ga morgen verder, of via je dashboard.",
    back: "Terug"
  },
  ai: {
    title: "Welke AI gebruik je?",
    other: "Andere",
    claude: "Elk abonnement, ook Free",
    chatgpt: "Business-, Enterprise- of Edu-abonnement",
    claudeCode: "In je terminal",
    cursor: "De app op je computer",
    computer: "Op een computer"
  },
  connect: {
    title: "Voeg {brand} toe aan {ai}",
    claudeButton: "Toevoegen aan Claude",
    claudeSteps: "Klik daarna op *Continue*, *Add* en *Connect*, en geef toestemming.",
    claudePhone: "Gebruik de browser van je telefoon, niet de Claude-app. Daarna staat het ook in de app.",
    claudeNote: "Free-abonnement: plek voor één eigen connector. Team en Enterprise: een Owner voegt het toe.",
    chatgptNeeds: "Hiervoor heb je ChatGPT Business, Enterprise of Edu nodig, en een beheerder die het toestaat.",
    chatgptInstead: "Ander abonnement? Met het gratis Claude werkt het wel.",
    chatgptButton: "Open ChatGPT-plugins",
    chatgptStep1: "Klik op *+* en dan op *Add custom MCP server*.",
    chatgptStep2: "Naam: *{brand}*. Authentication: *OAuth*. Server URL:",
    chatgptStep3: "*I understand and want to continue*, *Create as a plugin*, installeer de plugin en log in.",
    terminal: "Plak dit in je terminal. Er opent een browser: log in en geef toestemming.",
    terminalNote: "Geen login-commando? Typ /mcp in Claude Code.",
    cursorButton: "Toevoegen aan Cursor",
    cursorSteps: "Bevestig in Cursor, log dan in en geef toestemming.",
    cursorFile: "Werkt de knop niet? Zet dit in ~/.cursor/mcp.json",
    allSteps: "Alle stappen",
    english: "Deze stappen zijn in het Engels:",
    address: "Adres",
    computer: "{ai} verbind je op een computer. Open dit daar en log in:",
    useClaudeNow: "Gebruik Claude",
    useClaude: "Gebruik Claude op deze telefoon",
    copy: "Kopieer",
    copied: "Gekopieerd",
    waiting: "Wachten op de verbinding",
    stopped: "Nog niet verbonden.",
    check: "Opnieuw kijken",
    connected: "Verbonden",
    another: "Gebruik een andere AI"
  },
  done: {
    title: "{ai} is verbonden",
    allow: "Eerst dit, dan vraagt Claude niet bij elke stap om toestemming",
    allowSteps: "Open daar {brand}. Zet onder *Tool permissions* elke groep op *Always allow*.",
    allowOpen: "Open de connectors van Claude",
    allowSafe: "Echte betalingen en terugbetalingen wachten nog op jouw klik. E-mail gaat meteen de deur uit. Voor een post moet Claude het je eerst vragen.",
    paste: "Stuur dit nu naar {ai}:",
    firstNew: "Gebruik {brand} om mijn bedrijf te starten.",
    firstGrow: "Gebruik {brand} om mijn bedrijf te laten groeien.",
    ready: "Je nieuwe bedrijf staat klaar",
    newIdea: "Gebruik {brand} om mijn bedrijf {company} te bouwen en zet de website live.",
    newSurprise: "Gebruik {brand} om me te verrassen: kies een bedrijf dat bij me past en bouw het in mijn bedrijf {company}.",
    growThis: "Gebruik {brand} om mijn bedrijf {company} te laten groeien.",
    open: "Open {ai}",
    claudeNote: "Werkt het niet? In de chat: *+*, *Connectors*, zet {brand} aan.",
    chatgptNote: "Typ eerst @ in de chat en kies {brand}.",
    joined: "Je zit in {company}",
    joinUse: "Gebruik {brand} voor het bedrijf {company}.",
    joinLook: "Laat me zien wat het is, wat er live staat en waar ik kan beginnen.",
    joinBy: "{by} schreef dit bericht. Lees het voordat je het verstuurt.",
    dashboard: "Dashboard"
  },
  signIn: {
    title: "Inloggen",
    google: "Inloggen met Google",
    microsoft: "Aanmelden met Microsoft",
    or: "of",
    email: "Liever inloggen met e-mail",
    emailLabel: "E-mail",
    send: "Mail me een link",
    trust: "Geen wachtwoord. Wij zien er nooit een.",
    terms: "Voorwaarden",
    privacy: "Privacy",
    back: "Terug",
    signedInAs: "Je bent ingelogd als {email}.",
    sameBrowser: "Open de link in deze browser om verder te gaan waar je was.",
    badEmail: "Dat is geen e-mailadres.",
    microsoftFailed: "Microsoft heeft voor dat account geen e-mailadres bevestigd. Gebruik Google of een link per e-mail.",
    cant: "Inloggen lukt niet",
    cantUse: "Inloggen met {provider} werkt nu even niet.",
    triesTitle: "Te veel pogingen",
    tries: "Wacht een minuut en probeer het opnieuw.",
    emailsTitle: "Te veel e-mails",
    emails: "Gebruik de nieuwste e-mail, of probeer het morgen opnieuw.",
    pausedTitle: "Mailen lukt nu niet",
    paused: "We versturen tot morgen geen inlogmails. Gebruik Google of Microsoft.",
    sentTitle: "Kijk in je e-mail",
    sent: "We hebben {email} gemaild hoe je inlogt. Een link werkt {minutes} minuten, één keer.",
    expiredTitle: "Link verlopen",
    expired: "Deze inloglink is al gebruikt of te oud. Een link werkt {minutes} minuten, één keer.",
    useTitle: "Gebruik {provider}",
    use: "{email} logt hier in met {provider}.",
    confirmTitle: "Inloggen?",
    confirm: "Als {email}.",
    signsOut: "Je bent ingelogd als {email}: dat account wordt uitgelogd."
  },
  routines: {
    one: "Stel mijn {brand}-routines in om mijn bedrijf op te bouwen.",
    many: "Stel mijn {brand}-routines in om mijn bedrijf op te bouwen, voor al mijn bedrijven."
  },
  ideas: {
    active: "Laatst actief: {when}",
    visitors: "bezoekers {n} (was {before})",
    signups: "aanmeldingen {n} (was {before})",
    revenue: "omzet {n} (was {before})",
    week: "7 dagen: ",
    message: "Laten we dit idee van {brand} doen: {title} ({code})",
    remove: "{company} verwijderen",
    ask: "Antwoord met een link over jezelf, of met waar je liever aan werkt.",
    footer: "Geschreven door je eigen AI, uit wat er in je bedrijven gebeurde. Antwoord met waar je liever aan werkt, of {stop}.",
    stop: "stop deze mails",
    paste: "Kopieer dit naar {ai}",
    yourAi: "je AI",
    copy: "Kopieer",
    copyOpen: "Kopieer en open {ai}",
    copied: "Gekopieerd",
    off: "Je dagelijkse ideeën staan uit",
    backOn: "Zet ze weer aan: {url}",
    stopAsk: "Je dagelijkse ideeën stoppen?",
    stopNow: "Stop de mails",
    stopped: "Gestopt",
    stoppedLine: "Je krijgt deze mails niet meer. Toch weer? Vraag je AI om je dagelijkse ideeën."
  },
  mail: {
    subject: "Inloggen bij {brand}",
    hi: "Hoi,",
    as: "Log in als {email}:",
    use: "{email} logt hier in met {provider}, niet met een link per e-mail. Kies {provider} op de inlogpagina:",
    works: "De link werkt {minutes} minuten, één keer.",
    ignore: "Niet zelf aangevraagd? Negeer deze e-mail."
  },
  build: {
    yes: "Jan bouwt het voor me",
    note: "Klaar binnen {days} werkdagen. Jan, de maker van {brand}, komt als lid in je bedrijf en kan zien en wijzigen wat erin staat. Je kunt Jan altijd verwijderen.",
    no: "Ik bouw het met mijn eigen AI",
    full: "Jans plekken voor vandaag zijn bezet.",
    own: "Je eigen AI kan het nu bouwen.",
    agree: "Door verder te gaan ga je akkoord met de {terms} en het {privacy}.",
    terms: "Voorwaarden",
    privacy: "Privacybeleid",
    joined: "*Jan bouwt je eerste versie.* Je krijgt een e-mail als die klaar is, binnen {days} werkdagen. Je kunt je AI nu al verbinden.",
    onlyNew: "Jan bouwt alleen het eerste bedrijf van een nieuw account.",
    missed: "Jan is er niet bij gekomen, en er is geen bedrijf gemaakt. Verbind nu je AI: die bouwt je eerste versie met je.",
    first: "Gebruik {brand} om naar mijn bedrijf te kijken. Jan bouwt de website, dus bouw er geen. Help me uitzoeken voor wie het is, wat ik verkoop en voor welke prijs.",
    hi: "Hoi,",
    hiName: "Hoi {name},",
    receivedSubject: "Jan bouwt je eerste versie",
    received: `Je vroeg ons om de eerste versie van "{company}" te bouwen. Wat er nu gebeurt:

- Jan, de maker van {brand}, is lid van je bedrijf en kan zien en wijzigen wat erin staat.
- Jan bouwt je website met Claude. Je krijgt een e-mail als die klaar is, binnen {days} werkdagen. De website gaat pas live als jij dat zegt.
- Je kunt je eigen AI nu al verbinden: {site}/start

Moet er iets per se in? Beantwoord deze e-mail: Jan leest het.

Toch liever niet? Klik op "Remove Jan": {site}/dashboard`,
    readySubject: "Je eerste versie is klaar",
    ready: `De eerste versie van "{company}" is klaar. Bekijk die hier (log eerst in):
{preview}

Iets wijzigen, of live zetten:
- Verbind je eigen AI en vraag het: {site}/start
- Of beantwoord deze e-mail met wat je wilt, dan doet Jan het.

Jan is nog lid van je bedrijf, om te helpen. Wil je dat niet meer, klik dan op "Remove Jan": {site}/dashboard`
  }
};
