// Every text of the landing page and the start flow (/start) in English:
// one file per language, all with exactly these keys (scripts/start-test.ts).
// Plain text, no HTML: {brand}, {ai} and {site} are filled in, {grokBot} and
// {claude} (the landing page's sub) become chips with the logo, and *words*
// are emphasised. Button and menu names inside Claude, ChatGPT and the
// other apps are written as the visitor sees them there.

export const en = {
  landing: {
    title: "{brand}: AI that runs your company while you sleep",
    description: "Website, email, payments and customers, from the AI you already use.",
    h1: "AI that runs your company *while you sleep*",
    sub: "Works with your {grokBot} or {claude}. Ready in minutes.",
    url: "Your website or best social media URL",
    cta: "GO",
    badUrl: "Your website or a social media profile, like example.com or instagram.com/yourname.",
    thanksTitle: "You're on the waiting list.",
    thanks: "We'll onboard people gradually and email you when it's your turn.",
    home: "Back to the home page",
    demoAsk: "Put my bakery online, take pre-orders for Saturday and post it everywhere Friday at 9.",
    demoUsing: "Using {brand}",
    demoSite: "Website live: {site}",
    demoPay: "Pre-orders on, paid through Stripe",
    demoPosts: "Scheduled Friday 9:00",
    demoReplies: "Keyword HI on: every comment gets a DM",
    demoReply: "Reply to Claude",
    signIn: "Sign in",
    language: "Language",
    english: "These pages are in English:"
  },
  start: {
    choose: "What do you want to do?",
    chooseNew: "Start a new company",
    chooseGrow: "Grow my company",
    idea: "What's your idea?",
    ideaHint: "One line is enough",
    build: "Build my idea",
    or: "or",
    surprise: "Surprise me",
    grow: "Which company?",
    growHint: "Its name or website, and what it does",
    next: "Continue",
    empty: "Write one line first.",
    long: "At most 500 characters.",
    many: "That's many new companies for one day. Go on tomorrow, or from your dashboard.",
    back: "Back",
    skip: "Skip"
  },
  ai: {
    title: "Which AI do you use?",
    other: "Other",
    claude: "Every plan, also Free",
    gemini: "Personal account, in English",
    grok: "On the web or in the app",
    text: "By iMessage or WhatsApp",
    us: "US only",
    notOnPhone: "Not available on mobile",
    onComputer: "On a computer? Open *{url}* there."
  },
  connect: {
    title: "Add {brand} to {ai}",
    add: "Add to {ai}",
    claudeSteps: "Then: *Continue*, *Confirm and add* and *Connect*, and allow it.",
    claudeAgain: "Nothing filled in? Tap the button again.",
    claudeLink: "Opens the Claude app? Paste this link in your browser:",
    inApp: "You're inside another app. Open this page in {browser}:",
    claudePhone: "It's in the Claude app afterwards.",
    claudeNote: "Free plan: room for one custom connector. Team and Enterprise: an Owner adds it.",
    chatgptNeeds: "For ChatGPT Business, Enterprise or Edu, with an admin's OK. OpenAI isn't clear about Plus and Pro.",
    chatgptInstead: "Another plan? Claude's free plan works.",
    chatgptButton: "Open ChatGPT plugins",
    chatgptStep1: "Click *+*, then *Add custom MCP server*.",
    chatgptStep2: "Name: *{brand}*. Authentication: *OAuth*. Server URL:",
    chatgptStep3: "*I understand and want to continue*, *Create as a plugin*, then *Connect* and sign in.",
    copyFirst: "Copy this address:",
    first: "New to {ai}? Start here:",
    grokWeb: "*New Connector*, then *Custom*.",
    grokApp: "In the Grok app: *Settings*, *Connectors*, and at the bottom *Custom Connector*. In the browser: *New Connector*, *Custom*.",
    grokAdd: "Name: *{brand}*. Paste the address, *Add Connector*, then sign in and allow it.",
    grokElse: "Not there? Add it on a computer. It's in the app afterwards.",
    geminiNeeds: "US only for now: a personal Google account, 18 or older, in English, with History on.",
    geminiAdd: "*+ Custom* (on a phone: *+*). Paste the address, then *Next*.",
    geminiSave: "Tick the box, *Connect*, *Agree and continue*, and sign in. Then *Connect* once more.",
    pokeSteps: "Then: *Create Integration*, sign in and allow it.",
    pallySay: "Send this to Pally:",
    pallySteps: "Say yes to its warning, then tap the sign-in link.",
    terminal: "Paste this in your terminal. A browser opens: sign in and allow it.",
    terminalNote: "No login command? Type /mcp in Claude Code.",
    cursorSteps: "Confirm it in Cursor, then sign in and allow it.",
    cursorFile: "Button doesn't work? Put this in ~/.cursor/mcp.json",
    allSteps: "All steps",
    english: "These steps are in English:",
    address: "Address",
    computer: "{ai} connects on a computer. Open this there and sign in:",
    useClaudeNow: "Use Claude",
    useClaude: "Use Claude on this phone",
    copy: "Copy",
    copied: "Copied",
    waiting: "Waiting for the connection",
    stopped: "Not connected yet.",
    check: "Check again",
    connected: "Connected",
    another: "Use another AI"
  },
  done: {
    title: "{ai} is connected",
    allow: "First, so Claude doesn't ask at every step",
    allowSteps: "Open {brand} there. Under *Tool permissions*, set each group to *Always allow*.",
    allowOpen: "Open Claude's connectors",
    allowPhone: "Use your phone's browser, not the Claude app.",
    allowSafe: "Live payments and refunds still wait for your click. Email goes out at once. Before it posts, Claude is told to ask you.",
    paste: "Now send this to {ai}:",
    firstNew: "Use {brand} to start my company.",
    firstGrow: "Use {brand} to grow my company.",
    ready: "Your new company is ready",
    newIdea: "Use {brand} to build my company {company} and put its website live.",
    newSurprise: "Use {brand} to surprise me: pick a business that fits me and build it in my company {company}.",
    growThis: "Use {brand} to grow my company {company}.",
    open: "Open {ai}",
    claudeNote: "Not working? In the chat: *+*, *Connectors*, turn on {brand}.",
    chatgptNote: "First type @ in the chat and pick {brand}.",
    joined: "You're in {company}",
    joinUse: "Use {brand} for the company {company}.",
    joinLook: "Show me what it is, what's live and where I can start.",
    joinBy: "{by} wrote this message. Read it before you send it.",
    dashboard: "Dashboard"
  },
  signIn: {
    title: "Sign in",
    google: "Sign in with Google",
    microsoft: "Sign in with Microsoft",
    or: "or",
    email: "Sign in with email instead",
    emailLabel: "Email",
    send: "Email me a link",
    trust: "No password. We never see one.",
    terms: "Terms",
    privacy: "Privacy",
    back: "Back",
    signedInAs: "You're signed in as {email}.",
    sameBrowser: "Open it in this browser to go on where you are.",
    badEmail: "That isn't an email address.",
    microsoftFailed: "Microsoft didn't confirm an email address for that account. Use Google or an email link.",
    cant: "Can't sign in",
    cantUse: "{provider} sign-in isn't available right now.",
    triesTitle: "Too many tries",
    tries: "Wait a minute, then try again.",
    emailsTitle: "Too many emails",
    emails: "Use the newest email, or try again tomorrow.",
    pausedTitle: "Can't email now",
    paused: "Sign-in emails are paused until tomorrow. Use Google or Microsoft.",
    sentTitle: "Check your email",
    sent: "We emailed {email} how to sign in. A link works {minutes} minutes, once.",
    expiredTitle: "Link expired",
    expired: "This sign-in link was used or is too old. Links work {minutes} minutes, once.",
    useTitle: "Use {provider}",
    use: "{email} signs in with {provider} here.",
    confirmTitle: "Sign in?",
    confirm: "As {email}.",
    signsOut: "You're signed in as {email}: this signs you out.",
    // In an app's browser (X, Instagram ...), where Google refuses to sign in: start-flow.ts carryToBrowser. {browser}: Safari, Chrome or yourBrowser; {app}: the app's name or thisApp
    inAppTitle: "Open this in {browser}",
    inAppWhy: "Google sign-in doesn't work inside {app}.",
    inAppIdea: "Your idea comes along.",
    inAppIos: "Tap *•••* at the top, then *Open in Safari* or *Open in browser*.",
    inAppAndroid: "Or tap *⋮* at the top, then *Open in browser*.",
    inAppOpen: "Open in Chrome",
    inAppCopy: "Or copy the link:",
    inAppSent: "Open it from your email: you go on in your browser, where you were.",
    thisApp: "this app",
    yourBrowser: "your browser"
  },
  // The daily ideas (ideas/): the email the founder's own AI writes, its link's page, the stop link
  ideas: {
    // turnOnMessage: what the button hands to the founder's AI, theirs to edit
    turnOnMessage: "Turn on my daily ideas from {brand}.",
    // changeMessage: the dashboard's "change or stop", the same way
    changeMessage: "I want to change or stop my daily ideas from {brand}.",
    turnOn: "Turn on daily ideas",
    everyDay: "Get this every day",
    active: "Last active {when}",
    visitors: "visitors {n}",
    signups: "forms sent {n}",
    revenue: "revenue {n}",
    was: " (was {before})",
    week: "7 days: ",
    message: "Let's do this idea from {brand}: {title} ({code})",
    remove: "Delete {company}",
    ask: "Reply with a link about you, or what you'd rather work on.",
    footer: "Written by your own AI from what happened in your companies. Reply with what you'd rather work on, or {stop}.",
    stop: "stop these emails",
    paste: "Copy this into {ai}",
    yourAi: "your AI",
    copy: "Copy",
    copyOpen: "Copy and open {ai}",
    copied: "Copied",
    off: "Daily ideas are off",
    backOn: "Turn them back on: {url}",
    stopAsk: "Stop your daily ideas?",
    stopNow: "Stop the emails",
    stopped: "Stopped",
    stoppedLine: "You won't get these emails again. Want them back? Ask your AI for your daily ideas."
  },
  mail: {
    subject: "Sign in to {brand}",
    hi: "Hi,",
    as: "Sign in as {email}:",
    use: "{email} signs in with {provider} here, not with an emailed link. Choose {provider} on the sign-in page:",
    works: "The link works {minutes} minutes, once.",
    ignore: "Didn't ask for it? Ignore this email."
  },
  // "Jan builds it for me" (start-build.ts); "Remove Jan" is a button on the
  // dashboard, which is in English
  build: {
    yes: "Jan builds it for me",
    note: "Ready within {days} working days. Jan, who makes {brand}, joins your company as a member and can see and change what is in it. Remove Jan any time.",
    no: "I'll build it with my own AI",
    full: "Jan's places for today are taken.",
    own: "Your own AI can build it now.",
    agree: "By continuing you agree to the {terms} and the {privacy}.",
    terms: "Terms",
    privacy: "Privacy policy",
    joined: "*Jan is building your first version.* You get an email when it's ready, within {days} working days. You can connect your AI now.",
    onlyNew: "Jan builds only a new account's first company.",
    missed: "Jan didn't join, and no company was made. Connect your AI now: it builds your first version with you.",
    first: "Use {brand} to look at my company. Jan is building its website, so don't build one. Help me work out who it is for, what I sell and at what price.",
    hi: "Hi,",
    hiName: "Hi {name},",
    receivedSubject: "Jan is building your first version",
    received: `You asked us to build the first version of "{company}". What happens now:

- Jan, who makes {brand}, is in your company as a member and can see and change what is in it.
- Jan builds your website with Claude. You get an email when it's ready, within {days} working days. It only goes live when you say so.
- You can connect your own AI already: {site}/start

Something it must have? Reply to this email: Jan reads it.

Changed your mind? Click "Remove Jan": {site}/dashboard`,
    readySubject: "Your first version is ready",
    ready: `The first version of "{company}" is ready. See it here (sign in first):
{preview}

To change it or put it live:
- Connect your own AI and ask it: {site}/start
- Or reply to this email with what you want, and Jan does it.

Jan is still a member of your company, to help. To end that, click "Remove Jan": {site}/dashboard`
  }
};

export type Strings = typeof en;
