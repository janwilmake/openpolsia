// OpenPolsia "open box" mark: a friendly face in a rounded box whose
// top-right corner is left open (open source).

const MARK_PATHS =
  '<path d="M62 10 H22 Q10 10 10 22 V78 Q10 90 22 90 H78 Q90 90 90 78 V38"/>' +
  '<path d="M76 10 H90 V24"/>' +
  '<circle cx="37" cy="45" r="7" fill="currentColor" stroke="none"/>' +
  '<circle cx="63" cy="45" r="7" fill="currentColor" stroke="none"/>' +
  '<path d="M36 64 Q50 74 64 64"/>';

// Favicon: dark ink on light tabs, light ink on dark tabs.
export const FAVICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">' +
  "<style>g{color:#111}@media (prefers-color-scheme: dark){g{color:#e0e0e0}}</style>" +
  '<g fill="none" stroke="currentColor" stroke-width="9" stroke-linecap="round" stroke-linejoin="round">' +
  MARK_PATHS +
  "</g></svg>";

export function faviconResponse(): Response {
  return new Response(FAVICON_SVG, {
    headers: {
      "Content-Type": "image/svg+xml",
      "Cache-Control": "public, max-age=86400"
    }
  });
}
