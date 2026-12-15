// The logo as PNG, for stores and home screens (the favicon is an SVG,
// brand.ts): the "open box" mark, dark on white, from public/logo.svg.
// Rendered with: npx @resvg/resvg-js-cli --no-system-font --fit-width 512
// public/logo.svg public/logo-512.png (and 1024). /apple-touch-icon.png
// is the 512 one (iOS asks for it without a link too).
import logo512 from "../../public/logo-512.png";
import logo1024 from "../../public/logo-1024.png";
// The photo in the byline of Jan's posts (blog.ts, author_photo)
import janWilmake from "../../public/jan-wilmake.png";
// The photo in the home page's demo (public/mcp.html, scene 3): a sourdough
// loaf by Ben Stein on Unsplash (unsplash.com/photos/NPYmhef4kX4, Unsplash
// License), cropped square, 320 px, WebP
import bread from "../../public/landing/bread.webp";
// The demo bakery's site and newsletter (the modal; fetched only when it
// opens), all from Unsplash (Unsplash License): the counter by Farhad
// Ibrahimzade (I0Vb0DejVZ0), croissants by Conor Brown (sqkXyyj4WdE),
// cinnamon rolls by Anisa Cakesandbakes (c07YNJmNfaE), buns by Kamilla
// Isalieva (3IZq0613Llw), bread in baskets by Ines Iachelini (va95n2gZ43E)
import siteHero from "../../public/landing/site-hero.webp";
import croissant from "../../public/landing/croissant.webp";
import cinnamon from "../../public/landing/cinnamon.webp";
import buns from "../../public/landing/buns.webp";
import mailHero from "../../public/landing/mail-hero.webp";

const LOGOS: Record<string, ArrayBuffer> = {
  "/landing/bread.webp": bread,
  "/landing/site-hero.webp": siteHero,
  "/landing/croissant.webp": croissant,
  "/landing/cinnamon.webp": cinnamon,
  "/landing/buns.webp": buns,
  "/landing/mail-hero.webp": mailHero,
  "/logo-512.png": logo512,
  "/logo-1024.png": logo1024,
  "/apple-touch-icon.png": logo512,
  "/jan-wilmake.png": janWilmake
};

/** The image at this path, or null. */
export function logoResponse(pathname: string): Response | null {
  if (!Object.prototype.hasOwnProperty.call(LOGOS, pathname)) return null;
  return new Response(LOGOS[pathname], { headers: { "Content-Type": pathname.endsWith(".webp") ? "image/webp" : "image/png", "Cache-Control": "public, max-age=86400" } });
}
