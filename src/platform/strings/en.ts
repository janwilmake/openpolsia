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
    // The field's label (LinkedIn first); an email address typed in it: refused, no way on with it (pages/join.ts)
    url: "Your website or social URL (e.g. LinkedIn)",
    isEmail: "We need a website or social, no email",
    phName: "yourname",
    noBiz: "No business yet? Your AI helps you pick one.",
    cta: "GO",
    // The home page's main button (pages/join.ts startButton): the sign-in window, then the interview (first-run.ts); startNote under it: no time asked here
    start: "Start",
    startNote: "Sign in, and your AI shows where it can help your business most.",
    badUrl: "Your website or a social media profile, like linkedin.com/in/yourname or example.com.",
    thanksTitle: "You're on the waiting list.",
    thanks: "We'll onboard people gradually and email you when it's your turn.",
    thanksIdea: "Got an idea? Once you're in, just tell your AI and it builds it.",
    // The thank-you page's call block (waitlist.ts): Jan speaking; {phone} is what they left
    callAsk: "Want to chat? Leave your number and I'll call you.",
    callPh: "+44 7700 900123",
    callButton: "Call me",
    callRecord: "I'm OK with the call being recorded, so Jan can follow up properly.",
    callNeedOk: "Tick the box to leave your number.",
    callOnly: "Only used to call you.",
    callPick: "Or pick a time",
    callGot: "Got it, I'll call you on {phone}.",
    badPhone: "That doesn't look like a phone number. Try it with the country code, like +44 7700 900123.",
    callFailed: "Your number wasn't saved, sorry. Try again in a bit, or pick a time.",
    // Their links, on the waiting list's page and the dashboard (waitlist.ts)
    linksAsk: "What else do you have? Websites, shops, socials.",
    linksFirst: "What do you have? Websites, shops, socials.",
    linksAdd: "Add",
    linksRemove: "Remove {link}",
    linksMany: "At most {max}.",
    linksFailed: "That wasn't saved, sorry. Try again in a bit.",
    home: "Back to the home page",
    // The demo's four scenes, as headers over their bars (pick one; short: four fit across a 360 px phone, two lines at most)
    tab1: "Websites & payments",
    tab2: "Send newsletters",
    tab3: "Optimise conversion",
    tab4: "Manage socials",
    d1Ask: "Put my bakery online",
    d1Code: "Writes the code",
    d1Live: "Live on {site}",
    d1Ask2: "Add payments for orders",
    d1Form: "Order form added",
    d1Pay: "Payments on",
    d2Call: "Call · 2:14",
    d2Story: "Turned your story into a newsletter",
    d2Subject: "Our story: how Rose Bakery began",
    d2Draft: "Draft",
    d2To: "To: 5,233 subscribers",
    d2Send: "Send",
    d2Schedule: "Schedule",
    d2Sent: "Emailed to 5,233 people",
    d2Scheduled: "Scheduled for Fri 9:00",
    // Scene 3: the same bakery, its order page made better (an example's numbers, like the subscribers)
    dcAsk: "Why aren't people ordering?",
    dcLeave: "Most visitors leave at the menu",
    dcSticky: "Order button now sticks at the top",
    dcTest: "Testing both versions",
    dcOrders: "Orders this week",
    dcUp: "↑ 18%",
    close: "Close",
    d3Ask: "Post this on our socials, Friday 9:00",
    d3Photo: "A photo of fresh bread",
    demoShow: "Example {n} of 4",
    demoUsing: "Using {brand}",
    demoPosts: "Scheduled Friday 9:00",
    demoReplies: "Keyword HI on: every comment gets a DM",
    demoReply: "Reply to Claude",
    signIn: "Sign in",
    language: "Language",
    english: "These pages are in English:"
  },
  start: {
    back: "Back"
  },
  ai: {
    title: "Which AI do you use?",
    other: "Other",
    claude: "Every plan, also Free",
    gemini: "Personal account, in English",
    grokBot: "In its app, on your phone or computer",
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
    another: "Use another AI",
    stuck: "Stuck?",
    atWork: "At work? Send your admin this text."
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
    google: "Continue with Google",
    microsoft: "Sign in with Microsoft",
    or: "or",
    // Under it: an emailed link and Microsoft (pages/sign-in-choices.ts)
    other: "Other",
    emailLabel: "Email",
    send: "Email me a link",
    trust: "No password. We never see one.",
    // Under every way in (sign-in.ts): signing in accepts them; the links' words are build's (agreeHTML)
    agree: "By signing in you agree to the {terms}, the {privacy} and the {dpa}, and confirm you are 18 or older.",
    // Next to it (sign-in-choices.ts mailLine): the emails after sign-up; the box is the no (mail-steps.ts). {brand} follows the brand
    mailLine: "We email you your next step, sometimes with a short story about {brand}. At most one a week.",
    mailNo: "No thanks",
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
  // An email to a company, sent on to its owner (email/owner-mail.ts).
  // follow, followAll: what its link hands to the founder's AI
  // A company's sign-ups, told to its owner (signup-mail.ts). next: what its link hands to the founder's AI
  signupMail: {
    next: "Use {brand} to look at the new sign-ups of my company {company} and write to them.",
    stopAsk: "Stop the emails about {company}'s sign-ups?",
    stopNow: "Stop these emails",
    stopped: "Stopped",
    stoppedLine: "The sign-ups are still saved, and your AI still sees them. Want these emails back? Turn them on on the company's page, or ask your AI."
  },
  ownerMail: {
    follow: "Use {brand} to follow up on email {code}, sent to my company {company}.",
    followAll: "Use {brand} to go through the emails waiting for an answer at my company {company}.",
    stopAsk: "Stop forwarding {company}'s email to you?",
    stopNow: "Stop forwarding",
    stopped: "Stopped",
    stoppedLine: "The emails still arrive in the company's inbox. Want them back? Turn it on on the company's page, or ask your AI."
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
    agree: "By continuing you agree to the {terms}, the {privacy} and the {dpa}.",
    terms: "Terms",
    privacy: "Privacy policy",
    dpa: "DPA",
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
    see: "See it",
    ready: `The first version of "{company}" is ready. See it here (sign in first):
{preview}

To change it or put it live:
- Connect your own AI and ask it: {site}/start
- Or reply to this email with what you want, and Jan does it.

Jan is still a member of your company, to help. To end that, click "Remove Jan": {site}/dashboard`
  },
  // The first run (first-run.ts, pages/first-run-pages.ts): the interview by the founder's own AI after sign-in, and the page that keeps its plan. {url}: our start.md; {max}: a number
  interview: {
    title: "Let your AI interview you",
    sub: "5 minutes. It looks at your business or idea, asks a few questions and makes a 7-day plan. Your AI does the work; you say yes.",
    claudeHint: "Web, desktop or phone app",
    grokBotHint: "Grok Bot's app",
    message: "Read {url} and follow it: interview me about my business and make my 7-day plan. If you can't open links, tell me and I'll paste it.",
    connectLink: "At the end, to save the plan and build day 1, give me this link to connect {brand}: {link}",
    connectSelf: "At the end, to save the plan and build day 1, add the {brand} MCP server for me: {link}",
    emailPlan: "If I'd rather not connect now, help me email the plan to {address}.",
    mailSavedSubject: "Your plan is saved",
    mailSaved: "Got it, your plan is saved. Connect {brand} to your AI and it builds day 1 with you: {link}",
    mailNotSavedSubject: "Your plan wasn't saved",
    mailNotSaved: "I couldn't save the plan from your email (empty or too long). Paste it here instead: {link}",
    mailKeptSubject: "Your plan wasn't replaced",
    mailKept: "You already have a saved plan, and this one came from another address than the one you signed up with, so I kept the one you had. Send it from that address, or paste it here: {link}",
    mailSignInSubject: "Sign in first",
    mailSignIn: "Sign in at {link} first, then send your plan again from the address you signed up with.",
    addTitle: "Add {brand} to Claude",
    addStep1: "Tap the button. Claude's Add connector form opens, filled in: tap Add.",
    addStep2: "Tap Connect and sign in to {brand}.",
    addStep3: "Back in your chat, turn {brand} on (the + or tools menu) and say: save the plan.",
    addButton: "Add to Claude",
    send: "It opens with the first message filled in. Press send.",
    other: "Another AI? Copy this message",
    whole: "Can't it open links? Copy the whole interview",
    person: "Rather talk to a person?",
    call: "Book a call",
    number: "Leave your number",
    pasteAsk: "Your AI made the plan but you didn't connect it?",
    pasteLink: "Save the plan here",
    planTitle: "Save your plan",
    planSub: "Paste the summary and the 7-day plan your AI wrote. Only you and Jan see it, and your AI reads it once you connect it.",
    summaryLabel: "Your business in one paragraph",
    planLabel: "Your 7-day plan",
    save: "Save",
    saved: "Saved. Jan sees it and may reach out. Next: connect your AI, so it saves the plan in your company and builds day 1 with you.",
    connect: "Connect your AI",
    tooLong: "Too long: at most {max} characters.",
    empty: "Paste both: the summary and the plan.",
    failed: "That wasn't saved, sorry. Try again in a bit.",
    back: "Back"
  }
};

export type Strings = typeof en;
