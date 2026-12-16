// The browser inside an app (X, Instagram ...), by what it says of itself
// (current user agents; Threads is Instagram's code, so it goes first):
// start-flow.ts deviceOf (the counts, and the way out of them, carryToBrowser)
// and the home page's sign-in window, which stays shut there (pages/join.ts).
// Google refuses its sign-in in these (disallowed_useragent), by the same
// signs, Android's "; wv)" and an iPhone's browser without "Safari/".
// (No imports: the pages are built without the server.)
export const IN_APPS = [
  ["threads", /\bBarcelona\b/],
  ["instagram", /\bInstagram\b/],
  ["facebook", /\bFBA[NV]\/|\bFB_IAB\b|\bFBIOS\b|\[FB/],
  ["x", /Twitter for i(?:Phone|Pad)|TwitterAndroid|\bTwitter\/\d/],
  ["linkedin", /\bLinkedInApp\b/],
  ["tiktok", /musical_ly|BytedanceWebview|\bTikTok\b|\btrill_/],
  ["snapchat", /\bSnapchat\b/],
  // Any other app: Android's WebView says "; wv)", an iPhone's says no Safari
  ["app", /; wv\)|\bMicroMessenger\b|\bLine\/|\bPinterest\b|^(?=.*\b(?:iPhone|iPad|iPod)\b)(?!.*\bSafari\/).*\bMobile\//]
] as const;

/** All of them in one expression, for a script on a page */
export const IN_APP_SOURCE = IN_APPS.map(([, re]) => re.source).join("|");
