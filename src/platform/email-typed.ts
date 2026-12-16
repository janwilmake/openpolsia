// An email address, typed where a website or social URL goes (the waiting
// list's form: pages/join.ts and waitlist.ts, the same rule on the page and
// on the server). Not a link with an @ in it (tiktok.com/@name), nor "@name".
// (No imports: the pages are built without the server.)
export const EMAIL_TYPED = /^(?:mailto:)?[^\s@/:?#]+@[^\s@/:?#]+\.[^\s@/:?#.]{2,}$/i;
