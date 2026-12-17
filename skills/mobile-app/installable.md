# The installable web app

The company's site (or another app customers use, such as "book") goes on the home screen: the brand's icon, its own window without the browser's bars, an offline page, and an install button where the phone offers one. Five files in the app's folder, the same for a static site and a worker app.

## Before you start

- The icons come from the brand app (the start-my-business skill, brand-kit.md): its /icon.png (512 x 512) and /icon-192.png. No brand app yet: make the brand kit first. Its /icon-192.png is new: an older brand app gets it after its next `deployApp` and `promoteApp`.
- The name: the company's name, and a short name of at most 12 characters for under the icon. The colors: the "Brand" document's paper (background) and primary (the window's bar).
- Each app is its own address: the app the customers use is the one that becomes installable. On its own domain, the installed app opens that domain.

## 1. Write the files

In apps/site/ (or apps/<app>/):

1. The icons: `writeFile` apps/site/icon-512.png with fromUrl `https://<brand app>/icon.png`, and apps/site/icon-192.png with fromUrl `https://<brand app>/icon-192.png` (the live brand app's address: `listApps`). Look at the images it returns.
2. manifest.webmanifest, offline.html and sw.js below; fill in the names, colors and the offline text in the site's language.
3. In every page's `<head>`, next to the brand kit's lines (replace its apple-touch-icon line):

```html
<link rel="manifest" href="/manifest.webmanifest">
<link rel="apple-touch-icon" href="/icon-512.png">
<meta name="apple-mobile-web-app-title" content="Acme">
```

4. The install button, at the end of the home page's `<body>`, in the page's words and style:

```html
<div id="install" hidden style="position:fixed;left:12px;right:12px;bottom:12px;z-index:10;padding:12px 16px;border-radius:12px;background:var(--paper,#fff);color:var(--ink,#111);box-shadow:0 4px 24px #0003">
  <div style="display:flex;gap:12px;align-items:center">
    <span id="install-text" style="flex:1">Get the app: tap Share, then Add to Home Screen.</span>
    <button id="install-yes" hidden>Install</button>
    <button id="install-no" aria-label="Close">&times;</button>
  </div>
</div>
<script>
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js");
  (function () {
    var box = document.getElementById("install"), yes = document.getElementById("install-yes"), asked = null;
    var installed = matchMedia("(display-mode: standalone)").matches || navigator.standalone;
    if (installed || localStorage.getItem("install-hint") === "no") return;
    document.getElementById("install-no").onclick = function () { box.hidden = true; localStorage.setItem("install-hint", "no"); };
    addEventListener("beforeinstallprompt", function (e) {
      e.preventDefault(); asked = e;
      document.getElementById("install-text").textContent = "Get the app on your home screen.";
      yes.hidden = false; box.hidden = false;
    });
    yes.onclick = function () { if (asked) asked.prompt(); box.hidden = true; };
    if (/iPhone|iPad|iPod/.test(navigator.userAgent)) box.hidden = false;
  })();
</script>
```

On Android, Chrome offers its own install, and the button starts it. On an iPhone there is no install button in any browser: the text says the two taps. Closed once, it stays away on that phone.

## 2. Test, show, go live

1. `deployApp`. `testApp` on the preview: "/manifest.webmanifest" (application/manifest+json), "/sw.js" (application/javascript), "/icon-192.png" and "/icon-512.png" (image/png), "/offline.html", and "/" (its HTML has the manifest line).
2. `screenshotPage` the home page on a phone: the button must not cover the sign-up form or the page's main button; move it if it does.
3. Show the founder the preview, with their yes `promoteApp`.
4. Our tools check the files, not the install itself: ask the founder to open the live address on their phone and add it (Android: Install; iPhone: Share, then Add to Home Screen), and to say if the icon or name looks wrong. Tell them this is the app to share: the same link as the site.

A site whose index.js serves its pages (the sign-up form's worker, with `{"assets": {"directory": "."}}` in openpolsia.json) serves these files before its code. Another worker app must answer these paths with its files (`serveFiles` from ./__openpolsia.js); `testApp` shows it. sw.js must have no line that starts with import or export: OpenPolsia would take it for the app's code and not serve it.

## apps/site/manifest.webmanifest

```json
{
  "name": "Acme Bakery",
  "short_name": "Acme",
  "description": "Sourdough bread, pre-ordered.",
  "id": "/",
  "start_url": "/?ref=app",
  "scope": "/",
  "display": "standalone",
  "background_color": "#fbfaf7",
  "theme_color": "#2f5d50",
  "icons": [
    { "src": "/icon-192.png", "sizes": "192x192", "type": "image/png" },
    { "src": "/icon-512.png", "sizes": "512x512", "type": "image/png" }
  ]
}
```

?ref=app counts visits from the installed app as their own source (the grow skill's ?ref=). description: only the founder's words.

## apps/site/offline.html

```html
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Offline</title>
<style>body{font-family:system-ui,sans-serif;max-width:28em;margin:20vh auto;padding:0 1em;text-align:center;background:#fbfaf7;color:#1b1b1f}</style>
</head>
<body>
<h1>You're offline</h1>
<p>Connect to the internet and try again.</p>
<p><button onclick="location.reload()">Try again</button></p>
</body>
</html>
```

## apps/site/sw.js

```js
// The installed app's service worker: pages come from the network as
// always; without a connection, the saved offline page. Nothing else is
// kept, so every change to the site shows at once and no customer's data
// is stored on the phone. No line starts with import or export: then
// OpenPolsia serves this file as it is.
const CACHE = "offline-v1";
const OFFLINE = "/offline.html";

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.add(OFFLINE)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key)))).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET" || event.request.mode !== "navigate") return;
  event.respondWith(fetch(event.request).catch(() => caches.match(OFFLINE).then((page) => page || Response.error())));
});
```

A changed offline.html: raise "offline-v1" to "offline-v2", so phones save the new one.
