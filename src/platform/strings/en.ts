// Every text of the landing page and the start flow (/start) in English:
// one file per language, all with exactly these keys (scripts/start-test.ts).
// Plain text, no HTML: {brand}, {ai} and {site} are filled in, {grokBot} and
// {claude} (the landing page's sub) become chips with the logo, and *words*
// are emphasised. Button and menu names inside Claude, ChatGPT and the
// other apps are written as the visitor sees them there.

import { ALL_SHARED_WITH, SHARED_ENDS } from "../../capabilities/social/personal";

export const en = {
  landing: {
    title: "{brand}: AI that runs your company while you sleep",
    description: "Website, email, payments and customers, from the AI you already use.",
    h1: "AI that runs your company *while you sleep*",
    sub: "Works with your {grokBot} or {claude}. Ready in minutes.",
    // The field's label (socials first: most founders have socials, not a real website; Jan 23 Dec); an email address typed in it: refused, no way on with it (pages/join.ts)
    url: "Your Instagram, LinkedIn or TikTok (or website)",
    isEmail: "We need a website or social, no email",
    phName: "yourname",
    cta: "GO",
    // start: the phone's sticky button (pages/join.ts stickyStart), back to the field; startNote: under the field, no time asked here
    start: "Start",
    startNote: "Sign in, and your AI shows where it can help your business most.",
    badUrl: "A social media profile like instagram.com/yourname or linkedin.com/in/yourname, or your website.",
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
    tab1: "Take orders",
    tab2: "Stay in touch",
    tab3: "Sell more",
    tab4: "Get seen",
    d1Ask: "Put my bakery online",
    d1Code: "Your site, done",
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
    dcOrders: "Orders this week",
    dcUp: "↑ 18%",
    close: "Close",
    d3Ask: "Post this on our socials, Friday 9:00",
    d3Photo: "A photo of fresh bread",
    demoShow: "Example {n} of 4",
    demoUsing: "Using {brand}",
    demoPosts: "Scheduled Friday 9:00",
    demoReplies: "Answers every comment for you",
    demoReply: "Reply to Claude",
    signIn: "Sign in",
    language: "Language",
    english: "These pages are in English:"
  },
  start: {
    back: "Back"
  },
  // After joining a company by an invite, once (/start/socials); connect and connected also name the icons on /account
  socials: {
    title: "Add your socials to {company}",
    shared: `${ALL_SHARED_WITH} ${SHARED_ENDS}`,
    skip: "Skip",
    go: "Continue",
    connect: "Connect {network}",
    connected: "{network}: {who}, connected",
    soon: "coming soon"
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
    // Under every way in (sign-in.ts): signing in accepts the terms (the DPA is part of them); agreeHTML adds the privacy policy's link; the links' words are build's
    agree: "By signing in you accept our {terms} and confirm you're 18+.",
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
  // A company's first sign-up, told to its owner (signup-mail.ts). next: what its link hands to the founder's AI; ended: the page of the stop link in older emails
  signupMail: {
    next: "Use {brand} to look at the new sign-ups of my company {company} and write to them.",
    ended: "These emails have ended",
    endedLine: "We now email you only about a company's first sign-up, so nothing more comes about {company}. Your daily ideas tell you about new sign-ups, and your AI sees them all."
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
    agree: "By continuing you accept our {terms}.",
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
- Jan builds your website. You get an email when it's ready, within {days} working days. It only goes live when you say so.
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
  // Jan's welcome to the waiting list (waitlist.ts janWelcome), in the account's language (plan_mail_code.lang): his words. [words] are the link to the next {address}. {link}: what they typed at sign-up, whatever it is, so never "your site"
  welcome: {
    subject: "hey from jan",
    hey: "Hey {name},",
    heyNoName: "Hey,",
    signedUp: "Jan here, the guy behind {brand}. Saw you signed up, cool!",
    signedUpLink: "Jan here, the guy behind {brand}. Saw you signed up and left {link}, thanks!",
    curious: "Curious what you're working on.",
    askLink: "Got a website or socials? [Drop them here]: {number}",
    call: "Easiest is a quick call: [grab a time here] {call}, or [leave your number here] {number} and I'll ring you.",
    interview: "Rather start right away? [Let your own AI build your business with you]: {interview}",
    bye: "Cheers,"
  },
  // The first run (first-run.ts, pages/first-run-pages.ts): the interview by the founder's own AI after sign-in, and the page that keeps its plan. {max}: a number; {ai}: Claude or Grok Bot; their first message itself is in first-run.ts (interviewMessage); chatgptNot, chatgptOwn: ChatGPT tapped on the interview page
  interview: {
    title: "Let your AI build your business with {brand}",
    sub: "It looks at your business or idea, asks a few questions and makes a 7-day plan. Your AI does the work; you say yes.",
    claudeHint: "Web, desktop or phone app",
    grokBotHint: "Only if you have the Grok Bot app",
    chatgptNot: "{brand} isn't in ChatGPT yet. We'll email you when it is. Claude works now, also on its free plan.",
    chatgptOwn: "ChatGPT Business, Enterprise or Edu? Add it yourself",
    mailSavedSubject: "Your plan is saved",
    mailSaved: "Got it, your plan is saved. Connect {brand} to your AI and it builds day 1 with you: {link}",
    mailNotSavedSubject: "Your plan wasn't saved",
    mailNotSaved: "I couldn't save the plan from your email (empty or too long). Send it again as plain text, or connect your AI and save it there: {link}",
    mailKeptSubject: "Your plan wasn't replaced",
    mailKept: "You already have a saved plan, and this one came from another address than the one you signed up with, so I kept the one you had. Send it from that address, or connect your AI and save it there: {link}",
    mailSignInSubject: "Sign in first",
    mailSignIn: "Sign in at {link} first, then send your plan again from the address you signed up with.",
    addTitle: "Add {brand} to {ai}",
    addChoose: "Add {brand} to your AI",
    addOther: "Another AI",
    addClaude1: "Sign in to Claude in your browser: claude.ai",
    addClaude2: "Tap {button} below. Claude's form opens, filled in: tap Add.",
    addClaude3: "Tap Connect if it asks, then Allow, so Claude may connect with {brand}.",
    addGrokBot1: "In the same chat, Grok Bot offers to add {brand}. If not, send it the message below.",
    addGrokBot2: "Tap Authorize on the card it shows, within about 10 minutes.",
    addGrokBot3: "Sign in to {brand} if it asks, then tap Allow.",
    addGrokBotAsk: "Add this MCP server: {link}",
    addBack: "Go back to the same chat with {ai} and say: I installed it",
    addButton: "Add to Claude",
    send: "It opens with the first message filled in. Press send.",
    other: "Another AI? Copy this message",
    person: "Rather talk to a person?",
    call: "Book a call",
    number: "Leave your number",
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
  },
  // Two emails about connecting (connect-welcome.ts, connect-reminder.ts), in the account's language (plan_mail_code.lang). {ai}: Claude, Grok Bot or yourAi; {said}: iInstalled, as in interview.addBack
  connectMail: {
    welcomeSubject: "You're connected: here's your first message",
    welcomeAdded: "You added {brand} to {ai}. Your plan is waiting.",
    welcomeReady: "Your first message is ready: open {ai} and tap send.",
    welcomeStart: "Start in {ai}",
    welcomeSays: "It says:",
    welcomePaste: "Paste this into a new chat to start:",
    welcomeEnd: "Your AI reads your plan and starts on it with you. Stuck? Just reply to this email.",
    planMessage: "I installed {brand}. Read my plan and start on it.",
    reminderPlanSubject: "Your plan is ready",
    reminderPlan: "Your plan is saved.",
    reminderSubject: "Start on your plan",
    reminderInChat: "Your plan is in your chat with {ai}.",
    reminderStartedSubject: "Your plan is one step away",
    reminderStarted: "Finish your interview with {ai}, then connect {brand} and start on your plan.",
    reminderBeginSubject: "Let your AI make your plan",
    reminderBegin: "Your AI asks you a few questions about your business or idea and makes a plan with you. Tap the button, choose Claude or Grok Bot and press send.",
    reminderBeginButton: "Start the interview",
    reminderBeginThen: "Already have your plan in a chat? Ask there for the link to connect {brand}.",
    reminderStep: "Connect {brand} and start on it with {ai}.",
    reminderButton: "Connect {brand}",
    reminderThen: "Then say \"{said}\" in the same chat.",
    iInstalled: "I installed it",
    yourAi: "your AI",
    stop: "Stop these reminders"
  }
};

export type Strings = typeof en;
