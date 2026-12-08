# firmkit-move

Moves an old Cloudflare Worker's Durable Object data and its own secrets to [Firmkit](https://firmkit.cc). Add it for the move, then remove it.

## Steps

1. Make the token in your shell, without showing it. Fill in the company's id (`importAppData`'s steps give this command with the id filled in) and the old worker's host in lower case, the one `exportUrl` will name:

   ```sh
   umask 077; printf 'fkm1.%s.<company id>.%s.%s' "$(( $(date +%s) + 172800 ))" '<old worker host>' "$(openssl rand -hex 32)" > ~/.firmkit-move-token
   npx wrangler secret put FIRMKIT_EXPORT_TOKEN < ~/.firmkit-move-token
   ```

   Then put the same value into Firmkit: `uploadSecretLink {"name": "FIRMKIT_EXPORT_TOKEN"}`, then `curl -sS -X PUT --data-binary @"$HOME/.firmkit-move-token" '<the link>'`. The token works for 2 days (at most 7) and is sent only to that host.

2. Install the kit and wire it in:

   ```sh
   npm i firmkit-move
   ```

   ```js
   import { withFirmkitMove, firmkitObject } from "firmkit-move";
   export default withFirmkitMove(app); // app: the worker's default export as before
   ```

   In each Durable Object class whose data moves, put this first in its `fetch` (add a `fetch` if the class has none; older classes use `this.state`):

   ```js
   async fetch(request) {
     const moved = await firmkitObject(this.ctx, this.env, request); if (moved) return moved;
     // ...
   }
   ```

   An object reached by id (`idFromString`, `newUniqueId`) is imported under its id, unless the runtime knows its name (`ctx.id.name`) or you pass a way to find it: `firmkitObject(this.ctx, this.env, request, async () => await this.ctx.storage.get("slug"))`.

   Is the default export a class (`WorkerEntrypoint`)? Then put `const moved = await firmkitRoute(request, env); if (moved) return moved;` first in its `fetch` instead.

3. `npx wrangler deploy`. Then `importAppData {"from": "durable-object", ...}`. Don't open or test the new app on Firmkit before its first import: what its constructor stores then makes the import need `"replace": true`.

4. The last changes: deploy with `--var FIRMKIT_FREEZE:1` (POST, PUT, PATCH and DELETE get 503; `all`: every request). Skip crons while it is set (`if (env.FIRMKIT_FREEZE) return;`). Run `importAppData` again with `"onlyChanged": true`, then point the domain at Firmkit.

5. After the switch: `npm rm firmkit-move`, undo the wiring, `npx wrangler secret delete FIRMKIT_EXPORT_TOKEN`, and delete `~/.firmkit-move-token`.

## Secrets

`POST /__firmkit/secrets {"secrets": [{"env": "NAME", "url": "<a link from uploadSecretLink names>"}]}` with `Authorization: Bearer <token>`. Each value goes from the worker straight to its link. Only one-time links on `https://firmkit.cc` and `https://openpolsia.com` are accepted. Redirects are not followed, and the answer never contains a value.

## Safety

- A missing, wrong or expired token gets a 404, as if the routes weren't there. The token is compared in constant time.
- Each secret value carries the token's company id, and a link of another company refuses it.
- Each answer and each value carries `x-firmkit-move-version`. Firmkit refuses a major version it doesn't know.
- No runtime dependencies, and no imports.

MIT
