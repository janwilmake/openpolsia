// Every text of the landing page and the start flow (/start) in English:
// one file per language, all with exactly these keys (scripts/start-test.ts).
// Plain text, no HTML: {brand}, {ai} and {site} are filled in, and *words*
// are emphasised. Button and menu names inside Claude, ChatGPT and the
// other apps are written as the visitor sees them there.

export const en = {
  landing: {
    title: "{brand}: AI that runs your company while you sleep",
    description: "Website, email, payments and customers, from the AI you already use.",
    h1: "AI that runs your company *while you sleep*",
    sub: "Website, email, payments and customers, from the AI you already use.",
    cta: "Get started",
    signIn: "Sign in",
    only: "The only tool you need.",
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
    back: "Back"
  },
  ai: {
    title: "Which AI do you use?",
    other: "Other",
    claude: "Every plan, also Free",
    chatgpt: "Business, Enterprise or Edu plan",
    claudeCode: "In your terminal",
    cursor: "The app on your computer",
    computer: "On a computer"
  },
  connect: {
    title: "Add {brand} to {ai}",
    claudeButton: "Add to Claude",
    claudeSteps: "Then click *Continue*, *Add* and *Connect*, and allow it.",
    claudePhone: "Use your phone's browser, not the Claude app. It's in the app afterwards.",
    claudeNote: "Free plan: room for one custom connector. Team and Enterprise: an Owner adds it.",
    chatgptNeeds: "This needs ChatGPT Business, Enterprise or Edu, and an admin who allows it.",
    chatgptInstead: "Another plan? Claude's free plan works.",
    chatgptButton: "Open ChatGPT plugins",
    chatgptStep1: "Click *+*, then *Add custom MCP server*.",
    chatgptStep2: "Name: *{brand}*. Authentication: *OAuth*. Server URL:",
    chatgptStep3: "*I understand and want to continue*, *Create as a plugin*, install it and sign in.",
    terminal: "Paste this in your terminal. A browser opens: sign in and allow it.",
    terminalNote: "No login command? Type /mcp in Claude Code.",
    cursorButton: "Add to Cursor",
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
    signsOut: "You're signed in as {email}: this signs you out."
  },
  // What the dashboard's "Set up routines" hands to the founder's AI: theirs to edit
  routines: {
    one: "Set up my {brand} routines to build my business.",
    many: "Set up my {brand} routines to build my business, for all my businesses."
  },
  mail: {
    subject: "Sign in to {brand}",
    hi: "Hi,",
    as: "Sign in as {email}:",
    use: "{email} signs in with {provider} here, not with an emailed link. Choose {provider} on the sign-in page:",
    works: "The link works {minutes} minutes, once.",
    ignore: "Didn't ask for it? Ignore this email."
  }
};

export type Strings = typeof en;
