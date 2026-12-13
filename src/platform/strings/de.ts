// German (en.ts says what each text is for).
import type { Strings } from "./en";

export const de: Strings = {
  landing: {
    title: "{brand}: KI, die deine Firma führt, während du schläfst",
    description: "Website, E-Mail, Zahlungen und Kunden, aus der KI, die du schon nutzt.",
    h1: "KI, die deine Firma führt, *während du schläfst*",
    sub: "Website, E-Mail, Zahlungen und Kunden, aus der KI, die du schon nutzt.",
    cta: "Loslegen",
    story: "Wie wir es gebaut haben",
    signIn: "Anmelden",
    only: "Das einzige Tool, das du brauchst.",
    language: "Sprache",
    english: "Diese Seiten sind auf Englisch:"
  },
  start: {
    choose: "Was möchtest du tun?",
    chooseNew: "Eine neue Firma starten",
    chooseGrow: "Meine Firma voranbringen",
    idea: "Was ist deine Idee?",
    ideaHint: "Eine Zeile reicht",
    build: "Meine Idee umsetzen",
    or: "oder",
    surprise: "Überrasch mich",
    grow: "Welche Firma?",
    growHint: "Name oder Website, und was sie macht",
    next: "Weiter",
    empty: "Schreib zuerst eine Zeile.",
    long: "Höchstens 500 Zeichen.",
    many: "Das sind viele neue Firmen an einem Tag. Mach morgen weiter oder in deinem Dashboard.",
    back: "Zurück"
  },
  ai: {
    title: "Welche KI nutzt du?",
    other: "Andere",
    claude: "Jeder Tarif, auch Free",
    chatgpt: "Tarif Business, Enterprise oder Edu",
    claudeCode: "In deinem Terminal",
    cursor: "Die App auf deinem Computer",
    computer: "Am Computer"
  },
  connect: {
    title: "{brand} zu {ai} hinzufügen",
    claudeButton: "Zu Claude hinzufügen",
    claudeSteps: "Klick dann auf *Continue*, *Add* und *Connect* und erlaube den Zugriff.",
    claudePhone: "Nimm den Browser deines Handys, nicht die Claude-App. Danach ist es auch in der App.",
    claudeNote: "Free-Tarif: Platz für einen eigenen Connector. Team und Enterprise: Ein Owner fügt ihn hinzu.",
    chatgptNeeds: "Dafür brauchst du ChatGPT Business, Enterprise oder Edu und einen Admin, der es erlaubt.",
    chatgptInstead: "Anderer Tarif? Mit dem kostenlosen Claude geht es.",
    chatgptButton: "ChatGPT-Plugins öffnen",
    chatgptStep1: "Klick auf *+*, dann auf *Add custom MCP server*.",
    chatgptStep2: "Name: *{brand}*. Authentication: *OAuth*. Server URL:",
    chatgptStep3: "*I understand and want to continue*, *Create as a plugin*, dann installieren und anmelden.",
    terminal: "Füg das in dein Terminal ein. Ein Browser öffnet sich: Melde dich an und erlaube den Zugriff.",
    terminalNote: "Kein login-Befehl? Tipp /mcp in Claude Code.",
    cursorButton: "Zu Cursor hinzufügen",
    cursorSteps: "Bestätige es in Cursor, melde dich dann an und erlaube den Zugriff.",
    cursorFile: "Der Button geht nicht? Trag das in ~/.cursor/mcp.json ein",
    allSteps: "Alle Schritte",
    english: "Diese Schritte sind auf Englisch:",
    address: "Adresse",
    computer: "{ai} verbindest du am Computer. Öffne das dort und melde dich an:",
    useClaudeNow: "Claude nutzen",
    useClaude: "Claude auf diesem Handy nutzen",
    copy: "Kopieren",
    copied: "Kopiert",
    waiting: "Warten auf die Verbindung",
    stopped: "Noch nicht verbunden.",
    check: "Noch mal prüfen",
    connected: "Verbunden",
    another: "Eine andere KI nutzen"
  },
  done: {
    title: "{ai} ist verbunden",
    allow: "Zuerst das, dann fragt Claude nicht bei jedem Schritt",
    allowSteps: "Öffne dort {brand}. Stell unter *Tool permissions* jede Gruppe auf *Always allow*.",
    allowOpen: "Connectors in Claude öffnen",
    allowSafe: "Echte Zahlungen und Erstattungen warten weiter auf deinen Klick. E-Mails gehen sofort raus. Vor einem Post soll Claude dich fragen.",
    paste: "Schick das jetzt an {ai}:",
    firstNew: "Nutze {brand}, um meine Firma zu starten.",
    firstGrow: "Nutze {brand}, um meine Firma voranzubringen.",
    ready: "Deine neue Firma ist bereit",
    newIdea: "Nutze {brand}, um meine Firma {company} aufzubauen, und stell ihre Website live.",
    newSurprise: "Nutze {brand}, um mich zu überraschen: Wähle ein Geschäft, das zu mir passt, und baue es in meiner Firma {company} auf.",
    growThis: "Nutze {brand}, um meine Firma {company} voranzubringen.",
    open: "{ai} öffnen",
    claudeNote: "Geht nicht? Im Chat: *+*, *Connectors*, {brand} einschalten.",
    chatgptNote: "Tipp zuerst @ in den Chat und wähl {brand}.",
    joined: "Du bist bei {company} dabei",
    joinUse: "Nutze {brand} für die Firma {company}.",
    joinLook: "Zeig mir, was sie macht, was live ist und womit ich anfangen kann.",
    joinBy: "{by} hat diese Nachricht geschrieben. Lies sie, bevor du sie sendest.",
    dashboard: "Dashboard"
  },
  signIn: {
    title: "Anmelden",
    google: "Über Google anmelden",
    microsoft: "Mit Microsoft anmelden",
    or: "oder",
    email: "Lieber per E-Mail anmelden",
    emailLabel: "E-Mail",
    send: "Link senden",
    trust: "Kein Passwort. Wir sehen nie eins.",
    terms: "AGB",
    privacy: "Datenschutz",
    back: "Zurück",
    signedInAs: "Du bist als {email} angemeldet.",
    sameBrowser: "Öffne den Link in diesem Browser, dann geht es hier weiter.",
    badEmail: "Das ist keine E-Mail-Adresse.",
    microsoftFailed: "Microsoft hat für dieses Konto keine E-Mail-Adresse bestätigt. Nimm Google oder einen Link per E-Mail.",
    cant: "Anmelden geht nicht",
    cantUse: "Die Anmeldung mit {provider} geht gerade nicht.",
    triesTitle: "Zu viele Versuche",
    tries: "Warte eine Minute und versuch es noch mal.",
    emailsTitle: "Zu viele E-Mails",
    emails: "Nimm die neueste E-Mail oder versuch es morgen noch mal.",
    pausedTitle: "Wir können gerade nicht mailen",
    paused: "Bis morgen gibt es keine Anmelde-E-Mails. Nimm Google oder Microsoft.",
    sentTitle: "Schau in deine E-Mails",
    sent: "Wir haben {email} gemailt, wie du dich anmeldest. Ein Link gilt {minutes} Minuten, einmal.",
    expiredTitle: "Link abgelaufen",
    expired: "Dieser Link wurde schon benutzt oder ist zu alt. Ein Link gilt {minutes} Minuten, einmal.",
    useTitle: "Nimm {provider}",
    use: "{email} meldet sich hier mit {provider} an.",
    confirmTitle: "Anmelden?",
    confirm: "Als {email}.",
    signsOut: "Du bist als {email} angemeldet: Dieses Konto wird abgemeldet."
  },
  routines: {
    one: "Richte meine {brand}-Routinen ein, um mein Unternehmen aufzubauen.",
    many: "Richte meine {brand}-Routinen ein, um mein Unternehmen aufzubauen, für alle meine Unternehmen."
  },
  ideas: {
    active: "Zuletzt aktiv: {when}",
    visitors: "Besucher {n} (zuvor {before})",
    signups: "Anmeldungen {n} (zuvor {before})",
    revenue: "Umsatz {n} (zuvor {before})",
    week: "7 Tage: ",
    message: "Lass uns diese Idee von {brand} umsetzen: {title} ({code})",
    remove: "{company} löschen",
    ask: "Antworte mit einem Link über dich oder damit, woran du lieber arbeiten willst.",
    footer: "Geschrieben von deiner eigenen KI, aus dem, was in deinen Firmen passiert ist. Antworte, woran du lieber arbeiten willst, oder {stop}.",
    stop: "beende diese E-Mails",
    paste: "Kopiere das in {ai}",
    yourAi: "deine KI",
    copy: "Kopieren",
    copyOpen: "Kopieren und {ai} öffnen",
    copied: "Kopiert",
    off: "Deine täglichen Ideen sind aus",
    backOn: "Wieder einschalten: {url}",
    stopAsk: "Deine täglichen Ideen beenden?",
    stopNow: "E-Mails beenden",
    stopped: "Beendet",
    stoppedLine: "Du bekommst diese E-Mails nicht mehr. Doch wieder? Frag deine KI nach deinen täglichen Ideen."
  },
  mail: {
    subject: "Anmelden bei {brand}",
    hi: "Hallo,",
    as: "Als {email} anmelden:",
    use: "{email} meldet sich hier mit {provider} an, nicht mit einem Link per E-Mail. Wähl {provider} auf der Anmeldeseite:",
    works: "Der Link gilt {minutes} Minuten, einmal.",
    ignore: "Nicht von dir? Ignorier diese E-Mail."
  },
  build: {
    yes: "Jan baut es für mich",
    note: "Fertig in höchstens {days} Werktagen. Jan macht {brand}, kommt als Mitglied in deine Firma und kann sehen und ändern, was darin ist. Du kannst Jan jederzeit entfernen.",
    no: "Ich baue es mit meiner eigenen KI",
    full: "Jans Plätze für heute sind vergeben.",
    own: "Deine eigene KI kann es jetzt bauen.",
    agree: "Wenn du weitermachst, stimmst du den {terms} und der {privacy} zu.",
    terms: "AGB",
    privacy: "Datenschutzerklärung",
    joined: "*Jan baut deine erste Version.* Du bekommst eine E-Mail, wenn sie fertig ist, in höchstens {days} Werktagen. Du kannst deine KI jetzt schon verbinden.",
    onlyNew: "Jan baut nur die erste Firma eines neuen Kontos.",
    missed: "Jan ist nicht dabei, und es wurde keine Firma angelegt. Verbinde jetzt deine KI: Sie baut deine erste Version mit dir.",
    first: "Nutze {brand}, um dir meine Firma anzusehen. Jan baut die Website, also bau keine. Hilf mir herauszufinden, für wen sie ist, was ich verkaufe und zu welchem Preis.",
    hi: "Hallo,",
    hiName: "Hallo {name},",
    receivedSubject: "Jan baut deine erste Version",
    received: `Du hast uns gebeten, die erste Version von "{company}" zu bauen. So geht es weiter:

- Jan macht {brand}, ist als Mitglied in deiner Firma und kann sehen und ändern, was darin ist.
- Jan baut deine Website mit Claude. Du bekommst eine E-Mail, wenn sie fertig ist, in höchstens {days} Werktagen. Sie geht erst live, wenn du es sagst.
- Du kannst deine eigene KI jetzt schon verbinden: {site}/start

Darf etwas nicht fehlen? Antworte auf diese E-Mail: Jan liest sie.

Anders überlegt? Klick auf "Remove Jan": {site}/dashboard`,
    readySubject: "Deine erste Version ist fertig",
    ready: `Die erste Version von "{company}" ist fertig. Sieh sie dir hier an (melde dich zuerst an):
{preview}

Ändern oder live schalten:
- Verbinde deine eigene KI und bitte sie darum: {site}/start
- Oder antworte auf diese E-Mail mit dem, was du möchtest, und Jan macht es.

Jan ist noch Mitglied deiner Firma, um zu helfen. Wenn du das nicht mehr möchtest, klick auf "Remove Jan": {site}/dashboard`
  }
};
