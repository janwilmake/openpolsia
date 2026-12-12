// The logo as PNG, for stores and home screens (the favicon is an SVG,
// brand.ts): the "open box" mark, dark on white, from public/logo.svg.
// Rendered with: npx @resvg/resvg-js-cli --no-system-font --fit-width 512
// public/logo.svg public/logo-512.png (and 1024). /apple-touch-icon.png
// is the 512 one (iOS asks for it without a link too).
import logo512 from "../../public/logo-512.png";
import logo1024 from "../../public/logo-1024.png";
// The photo in the byline of Jan's posts (blog.ts, author_photo)
import janWilmake from "../../public/jan-wilmake.png";

const LOGOS: Record<string, ArrayBuffer> = {
  "/logo-512.png": logo512,
  "/logo-1024.png": logo1024,
  "/apple-touch-icon.png": logo512,
  "/jan-wilmake.png": janWilmake
};

/** The PNG at this path, or null. */
export function logoResponse(pathname: string): Response | null {
  if (!Object.prototype.hasOwnProperty.call(LOGOS, pathname)) return null;
  return new Response(LOGOS[pathname], { headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" } });
}
