# Large uploads from an app's visitors

A request to the app takes up to about 100 MB. For videos, photo sets or recordings, the visitor's browser sends the file straight to storage with a signed link, never through the app:

1. The app asks `await env.FILES.uploadUrl(path, { size, contentType })` and gets `{ url, method: "PUT", headers, path, size, expiresAt }`.
2. The browser PUTs the file to `url` with exactly those `headers` (the type and the size are signed). Any S3 presigned uploader works.
3. The app calls `await env.FILES.confirm(path)`: the file is saved in the app's own files (get, head, list as any other) and counted. Forgotten: saved within a few hours anyway.

- Up to 5 GB a file with a card; without one 100 MB, and 100 MB of files in all. A link works an hour.
- A PUT with another type or size is refused; confirm says why a file wasn't saved.
- The file replaces what the path held. Give each upload its own path. A new link for the same path replaces the old one.
- Confirm is final: a PUT to the link after it changes nothing. Read or check the file after confirm, not before.
- Anyone who can open the page can fill your storage: put the upload behind sign-in ("auth": true, customer-login.md) unless it is meant to be public.
- An app version deployed before these calls existed (runtime r43) says "env.FILES.uploadUrl is not a function": deployApp again.

## The recipe

The app's code:

```js
if (url.pathname === "/upload-url" && request.method === "POST") {
  const { name, size, type } = await request.json();
  const path = "uploads/" + crypto.randomUUID() + "-" + String(name).replace(/[^\w.-]+/g, "_").slice(0, 80);
  try {
    return Response.json(await env.FILES.uploadUrl(path, { size, contentType: type || undefined }));
  } catch (e) {
    return Response.json({ error: e.message }, { status: 400 });
  }
}
if (url.pathname === "/uploaded" && request.method === "POST") {
  const { path } = await request.json();
  if (!String(path).startsWith("uploads/")) return new Response("Bad path", { status: 400 });
  try {
    return Response.json(await env.FILES.confirm(path));
  } catch (e) {
    return Response.json({ error: e.message }, { status: 400 });
  }
}
```

The page (XMLHttpRequest, not fetch, for the progress bar):

```html
<input type="file" id="file"> <progress id="bar" max="1" value="0" hidden></progress> <span id="said"></span>
<script>
const post = (p, body) => fetch(p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());
file.onchange = async () => {
  const f = file.files[0];
  if (!f) return;
  const u = await post("/upload-url", { name: f.name, size: f.size, type: f.type });
  if (u.error) return (said.textContent = u.error);
  bar.hidden = false;
  const sent = await new Promise((done) => {
    const x = new XMLHttpRequest();
    x.open("PUT", u.url);
    for (const [k, v] of Object.entries(u.headers)) x.setRequestHeader(k, v);
    x.upload.onprogress = (e) => e.lengthComputable && (bar.value = e.loaded / e.total);
    x.onload = () => done(x.status >= 200 && x.status < 300);
    x.onerror = () => done(false);
    x.send(f);
  });
  if (!sent) return (said.textContent = "The upload failed: try again.");
  const saved = await post("/uploaded", { path: u.path });
  said.textContent = saved.error || "Saved.";
};
</script>
```

## Coming from Cloudflare

An app that signed R2 PUTs itself (aws4fetch, the S3 SDK, its own R2 keys) uses env.FILES.uploadUrl instead: no keys, no CORS rule of its own. Objects of an R2 binding (bucket `my-media` as `env.MEDIA`) live at `r2/my-media/<key>` in env.FILES, so `env.FILES.uploadUrl("r2/my-media/" + key, { size, contentType })` and then `env.FILES.confirm("r2/my-media/" + key)`; `env.MEDIA.get(key)` reads it.
