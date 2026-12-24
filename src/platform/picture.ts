// A person's picture from Google (the ID token's "picture" claim): only
// Google's own picture hosts, https. Used for the platform's sign-in
// (auth.ts, user.image), apps' Google sign-in (app-auth.ts) and where the
// pages show it (account-nav.ts). No imports: the pages bundle it.

/** The picture's address when it is on Google's picture hosts, else null. */
export function pictureOf(v: unknown): string | null {
  if (typeof v !== "string" || v.length > 1000) return null;
  try {
    const u = new URL(v);
    return u.protocol === "https:" && (u.hostname === "googleusercontent.com" || u.hostname.endsWith(".googleusercontent.com")) ? u.toString() : null;
  } catch {
    return null;
  }
}

/** CSP img-src of every page with the menu (account-nav.ts avatar): our own
 *  images and Google's picture hosts (pictureOf above). */
export const PICTURE_IMG_SRC = "img-src 'self' https://googleusercontent.com https://*.googleusercontent.com";
