# Screenshots and PDFs

## See what you built

`screenshotPage` shows a page as an image in the chat, as a visitor sees it: an app's preview (the default) or live address, or any public page, on a desktop or a phone. Use it after each `deployApp` of a page people look at, before `promoteApp`: the visual check of landing-page.md (desktop and phone, a short list, at most 3 rounds of fixes), then show the founder. fullPage true shows the whole page. Each one costs a little browser time; at most 200 a day per company, apps included.

## PDFs and images in an app

When the product needs a file: invoices, quotes, tickets, certificates, a report to download or attach to an email. Put "browser": true in apps/<app>/openpolsia.json of a worker app (index.js). The app gets env.BROWSER:

- env.BROWSER.pdf({ html } or { url }, format "a4" (default), "a5", "letter"..., landscape, margin { top: "2cm" }, printBackground) answers the PDF's bytes.
- env.BROWSER.screenshot({ html } or { url }, device "desktop" or "phone", width, height, fullPage, type "png", "jpeg" or "webp") answers the image's bytes.

```js
export default {
  async fetch(request, env) {
    const html = `<!doctype html><html><body style="font-family:sans-serif">
      <h1>Invoice 2026-001</h1><p>Acme, 12 Main St</p>
      <table><tr><td>Bike service</td><td>€49.00</td></tr></table></body></html>`;
    const pdf = await env.BROWSER.pdf({ html, format: "a4", margin: { top: "2cm", bottom: "2cm" } });
    await env.FILES.put("invoices/2026-001.pdf", pdf, { contentType: "application/pdf" });
    return new Response(pdf, { headers: { "Content-Type": "application/pdf", "Content-Disposition": 'inline; filename="invoice-2026-001.pdf"' } });
  }
};
```

Rules:

- Build the HTML from your own template and escape what customers typed. Put images and fonts inline (data: URLs) or on public https addresses.
- Only public http(s) pages are rendered: no IP addresses or private names. HTML up to 2 MB, the page loads within 20 seconds, the file up to 10 MB.
- Make each file once and keep it (env.FILES), rather than on every visit: each render costs browser time ($0.09 per browser hour, from the monthly budget) and counts toward the daily limit.
- An invoice with Stripe is usually simpler: Stripe's own invoices have a hosted page and a PDF (the launch skill). Use env.BROWSER for documents Stripe doesn't make.
- Check it: `deployApp`, `testApp` on the PDF path (a 200 with application/pdf), `appLogs` when it fails.
