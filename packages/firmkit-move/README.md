# firmkit-move

Moves an old Cloudflare Worker's data and its own secrets to [Firmkit](https://firmkit.ai): its Durable Objects, (1.2) its R2 buckets and KV namespaces and (1.3) its D1 databases, the last three through the worker's own bindings, so no Cloudflare API token is needed and no API rate limit applies. Add it for the move, then remove it.

## Steps

The order that works: on Firmkit, `deployApp` the worker's code first (with its wrangler config and `openpolsia.json`; a preview deploy goes ahead while the secrets it names are still missing, with a warning). Then `importAppData {"from": "durable-object", "binding": "<binding>"}` without `exportUrl` gives these steps with the company's id filled in. Then the kit, the secrets, the import.

1. Make the token in your shell, without showing it. Fill in the company's id and the old worker's host in lower case, the one `exportUrl` will name (its own domain, or `<name>.<account>.workers.dev`):

   ```sh
   umask 077; printf 'fkm1.%s.<company id>.%s.%s' "$(( $(date +%s) + 172800 ))" '<old worker host>' "$(openssl rand -hex 32)" > ~/.firmkit-move-token
   npx wrangler secret put FIRMKIT_EXPORT_TOKEN < ~/.firmkit-move-token
   ```

   Then put the same value into Firmkit: `uploadSecretLink {"name": "FIRMKIT_EXPORT_TOKEN"}`, then `curl -sS -X PUT --data-binary @"$HOME/.firmkit-move-token" '<the link>'`. The token works for 2 days (at most 7) and is sent only to that host.

   **A second worker in the same company** needs a token of its own, because a token is bound to one host. Give it its own file (`~/.firmkit-move-token-2`) and its own secret name on Firmkit, for example `FIRMKIT_EXPORT_TOKEN_2`. Pass `"tokenSecret": "FIRMKIT_EXPORT_TOKEN_2"` to every `importAppData` call for that worker. On the old worker itself the secret is always `FIRMKIT_EXPORT_TOKEN`.

2. Install the kit and wire it in:

   ```sh
   npm i firmkit-move
   ```

   Without npm (a version that isn't published yet): the kit is one file without imports. Copy it into the worker and import it from there:

   ```sh
   curl -fsSL https://raw.githubusercontent.com/janwilmake/openpolsia/main/packages/firmkit-move/index.js -o src/firmkit-move.js
   # or from a local checkout: cp <openpolsia>/packages/firmkit-move/index.js src/firmkit-move.js
   ```

   Then import from `"./firmkit-move.js"` instead of `"firmkit-move"`.

   ```js
   import { withFirmkitMove, firmkitObject } from "firmkit-move";
   export default withFirmkitMove(app); // app: the worker's default export as before
   ```

   R2 buckets and KV namespaces need nothing more: the kit reads them through the worker's bindings, by binding name.

   In each Durable Object class whose data moves, put this first in its `fetch` (add a `fetch` if the class has none; older classes use `this.state`):

   ```js
   async fetch(request) {
     const moved = await firmkitObject(this.ctx, this.env, request); if (moved) return moved;
     // ...
   }
   ```

   Cloudflare doesn't tell an object its name, so an object imported by id lands under its id, where `idFromName` doesn't find it. Two ways to keep the name:
   - Pass the names the old code uses to `importAppData` with the ids (or a bulk job that lists them): `"names": ["lobby", "user:ann"]` (1.5). The kit says which id each name makes there (`idFromName(name).toString()`), and those ids are imported under their names.
   - Or give the class a way to find its own name: `firmkitObject(this.ctx, this.env, request, async () => await this.ctx.storage.get("slug"))`.

   An object reached only by id (`newUniqueId`) stays under its id, which `idFromString(id)` reaches on Firmkit too.

   Is the default export a class (`WorkerEntrypoint`)? Then put `const moved = await firmkitRoute(request, env); if (moved) return moved;` first in its `fetch` instead.

3. `npx wrangler deploy`, then hand over the worker's secrets (see Secrets below).

4. List the objects before the first import: `importAppData {"from": "durable-object", "list": true, "accountId": "...", "script": "<the old worker's name>"}`. It needs a Cloudflare API token with **Account > Workers Scripts > Read**, set with `uploadSecretLink {"name": "CLOUDFLARE_IMPORT_TOKEN"}`. A token with only KV or R2 read access gets "Authentication error". The names in the code (`idFromName("main")`) can miss objects that were made another way, and `objects: [...]` alone copies only those.

5. Import into the preview with `objects` (the names) or `ids` (from the list). Many objects (hundreds or thousands): add `"bulk": true` and Firmkit runs the import by itself to the end, also after the chat. Without `objects`, it lists the objects on Cloudflare (`accountId`, `script`, the token of step 4: a worker can't list its own Durable Objects). `importAppData {"app": "...", "status": true}` shows where it is. The final delta (step 6) can be a bulk job too.

   R2 buckets and KV namespaces: `importAppData {"from": "move-kit", "binding": "<binding>", "exportUrl": "<the old worker>"}` starts a job that copies them through the worker's own binding. Objects the worker doesn't give right away are retried, never skipped. Objects that keep failing are listed, and `"retryFailed": true` copies them again. Don't open or test the new app on Firmkit before its first import: what its constructor stores then makes the import need `"replace": true`. An import into production needs the app live: `promoteApp`, then the same import with `"env": "production"`.

6. The last changes:
   - `setupDomain` the domain to the app. In move mode the domain keeps reaching the old worker until its record changes, so it can stay the `exportUrl` until then.
   - Deploy the old worker with `--var FIRMKIT_FREEZE:1` (POST, PUT, PATCH and DELETE get 503; `all`: every request). Skip crons while it is set (`if (env.FIRMKIT_FREEZE) return;`).
   - Run `importAppData` again with `"onlyChanged": true`, then switch the domain's record to Firmkit.

   **An app that writes on GET** (a page view that counts, a GET that creates a user): `FIRMKIT_FREEZE=1` doesn't stop those writes. Check the code for writes in GET handlers. If there are any, also deploy with `--var FIRMKIT_FREEZE_PATHS:/api/me,/visit/` (path prefixes, separated by commas): while `FIRMKIT_FREEZE` is set, those paths get 503 for every method. Then don't trust the freeze, compare digests: run the `onlyChanged` import once more right before the switch. Every object should come back unchanged. An object that is copied again means a write got through: find its path, freeze it too, and copy again.

7. After the switch: `npm rm firmkit-move`, undo the wiring, `echo y | npx wrangler secret delete FIRMKIT_EXPORT_TOKEN` (it has no `--force`), and delete `~/.firmkit-move-token`. On Firmkit, `manageSecret delete` the token (and the Cloudflare token).

   **Deploying the old worker again** (to remove the kit, or to restore it): its wrangler config still lists the domain under `routes` or `custom_domains`, so a plain `npx wrangler deploy` takes the domain back from Firmkit. Deploy it with a config without `routes` and `custom_domains`, and with `workers_dev` set as needed (`true` to keep reaching it on workers.dev, else `false`).

## R2 and KV (1.2)

`POST /__firmkit/r2 {"binding": "MEDIA", "op": "list", "limit": 200, "cursor": "..."}` gives a page of keys, sizes and etags. `{"op": "get", "key": "..."}` streams one object's body, with its metadata in `x-firmkit-r2-object`; a deleted one gets 410. `POST /__firmkit/kv {"binding": "CACHE", "op": "list"}` gives a page of keys with expiration and metadata, and `{"op": "get", "keys": [...]}` gives up to 100 values in base64, a few MB per answer, with the rest named in `rest`. Same token as the export. A binding of another kind or name gets 400, naming the bindings the worker has.

## D1 (1.3)

A D1 database (`[[d1_databases]]` in the wrangler config) becomes `env.<binding>` on Firmkit with D1's API, one database per binding. Its data moves with the same token and the same `withFirmkitMove` wiring as above (kit 1.3 or later; no `firmkitObject` needed):

1. `deployApp` the worker with its wrangler config as it is. Don't open the new app before the import: its first query makes the database, and then the import needs `"replace": true`.
2. `importAppData {"from": "d1", "binding": "DB", "exportUrl": "https://<old worker host>"}`. The kit reads the old binding in a `first-primary` session: the schema (tables, indexes, views, triggers, `sqlite_sequence`), then the rows in pages. Firmkit checks the counts and a digest. `_cf_` and `sqlite_` tables stay behind.
3. At the switch, as for Durable Objects: freeze the old worker, then run the import again with `"onlyChanged": true`. A database whose digest didn't change isn't copied again.

`POST /__firmkit/d1 {"binding": "DB", "op": "export" | "digest", "cursor", "maxBytes"}` with `Authorization: Bearer <token>` is the route Firmkit calls; a binding that isn't D1 gets a 400 naming the worker's D1 bindings.

## Many R2 objects in one answer (1.4)

`POST /__firmkit/r2 {"binding": "MEDIA", "op": "getMany", "keys": [...]}` sends up to 500 objects in one streamed answer, in the order asked, about 8 MB at most (`maxBytes`). Each object is one line of JSON (`key`, `size`, `etag`, `contentType`, `customMetadata`) followed by exactly `size` bytes of its body. A deleted object gets `{"key", "gone": true}`, one larger than 4 MB gets `{"key", "big": true, "size"}` (fetch it with `get`), and one that failed gets `{"key", "error"}`. The last line is `{"end": true, "rest": [...]}`, which lists the keys that didn't fit. An answer without that line was cut off. Firmkit uses this for buckets of many small objects: one request per few hundred objects instead of one per object. With 1.2 or 1.3 Firmkit fetches each object by itself.

## Full-text tables, large KV values, names (1.5)

- **Full-text tables** (`CREATE VIRTUAL TABLE ... USING fts5`): exported by their rows (rowid and columns), after the other tables; their shadow tables (`_data`, `_idx`, ...) stay behind. Firmkit makes the table with the same statement and inserts the rows, which builds the index again. An external content table (`content='notes'`) works the same way. A contentless one (`content=''`) stores no text and is refused by name, as is any other virtual table (rtree). The same goes for D1.
- **Large KV values**: `{"op": "get", "keys", "maxValue", "maxBytes"}` reads each value as a stream. A value larger than `maxValue` isn't sent; it comes back as `{"key", "big": true}`. `{"op": "value", "key"}` streams that one value, with its metadata in `x-firmkit-kv-value`. A deleted value gets 410. Firmkit writes it in parts of 1 MB, so a 20 MB value is never held whole on either side. A value over 25 MiB (KV's limit, here as on Cloudflare) is listed as failed, with the reason.
- **Names**: `POST /__firmkit/export {"binding", "op": "ids", "names": [...]}` gives `[[name, id], ...]`, at most 5,000 names per call. No object is reached.

## Large whole numbers, large rows (1.6)

- **Whole numbers of 2^53 (9007199254740992) and more** arrive exactly as they are: ids like Discord's or X's (snowflakes) in an `INTEGER` column, random 64-bit ids, rowids. SQLite holds 64 bits, JavaScript's numbers are exact up to 2^53. **Before 1.6 they were rounded to a number near it, without an error.** Now they travel as text (`{"$i": "9007199254740993"}`), and Firmkit compares what came with what it stored. If the app on Firmkit runs an older runtime that can't take them, the import fails and says so: deploy the app there again, then import.
- **Rows are read by their size**: as many as fit in about 32 MB, not always 500 (an object or a worker has 128 MB). The same for an object's keys in a database over 16 MB.
- Columns of your own called `rowid`, `_rowid_` or `oid` no longer hide a table's real rowids.

If the app on Firmkit writes to an object or database while it is being imported, the import keeps what the app wrote and says that it couldn't compare the large numbers.

### Did you import with a kit before 1.6?

Only whole numbers of 2^53 and more, stored as numbers, can be wrong. Text, smaller numbers, an object's own keys, KV and R2 are fine. Count on Firmkit, for each column that isn't text (also the key):

```sql
SELECT COUNT(*) FROM messages WHERE typeof(author_id) IN ('integer', 'real') AND author_id NOT BETWEEN -9007199254740991 AND 9007199254740991
```

0 everywhere: nothing to do. Hits in a `REAL`, `DOUBLE` or `FLOAT` column are fine too: those were never whole numbers. In any other column a hit is a number that may be wrong. (In a column without a type, or a `BLOB` one, the rounded number is stored as a real one, so count both kinds.)

**Has the app on Firmkit written to that data since the import** (it is live, or you tested with it)? Then go to "By hand" below. The import would stop there, and `"replace": true` would throw away what the app wrote.

**Otherwise, import it again:**

1. Deploy the app on Firmkit again (for production also `promoteApp`). If you skip this, the import refuses and says so; nothing is lost.
2. **First change the old worker's wrangler config, before anything is deployed.** Otherwise the next deploy takes your domain back from Firmkit, and its crons run again next to the new app's:
   - remove `routes`, `route` and any `custom_domain`;
   - set `workers_dev = true`;
   - set `crons = []` under `[triggers]` (don't just leave the line out: the old ones can stay).

   Does the config have `[env.<name>]` sections? Each can have its own `routes`, `workers_dev` and `[env.<name>.triggers]`, and those win over the ones at the top. Make the same changes in the section you deploy, and pass `--env <name>` to every wrangler command here. The worker of a section is called `<worker>-<name>`, unless the section has a `name` of its own, and so is its `workers.dev` host.
3. On the old worker: `npm i firmkit-move@latest` (or a new copy of the file). Then steps 1 and 2 at the top, with the `workers.dev` host in the token; **don't deploy yet**. The token is needed again also when the kit is still wired in: the old one expired after 2 days, or names your domain.
4. `npx wrangler deploy --var FIRMKIT_FREEZE:1`. The `workers.dev` address that it prints is the `exportUrl` now. If its host isn't the one in the token, do step 1 at the top again with this host.
5. Hand over the worker's secrets (see Secrets below), only if the app on Firmkit still misses one.
6. `importAppData` as before, with `"onlyChanged": true`. The objects and databases with such numbers are copied again, and those that didn't change are left alone. Count again: the hits are still there (the numbers are that large), but now exact.

**By hand**, when the app has written to the data: read the right values from the old database (`npx wrangler d1 execute`, or a query in the object's class), as text and with the key:

```sql
SELECT CAST(id AS TEXT) AS id, CAST(CAST(CAST(id AS REAL) AS INTEGER) AS TEXT) AS id_here, CAST(author_id AS TEXT) AS author_id FROM messages WHERE typeof(author_id) = 'integer' AND author_id NOT BETWEEN -9007199254740991 AND 9007199254740991
```

and correct them on Firmkit, row by row:

```sql
UPDATE messages SET author_id = CAST('1234567890123456789' AS INTEGER) WHERE id = CAST('42' AS INTEGER) AND author_id = CAST(CAST('1234567890123456789' AS INTEGER) AS REAL)
```

The last condition is the right value, rounded the way the old import did it. It works for a column of any type. No row changed? Then the number there isn't the rounded one: the app wrote a newer value, or it is already right. Leave it.

**Is the key itself such a number?** Then it was rounded too, and the right key finds nothing on Firmkit. Find the row by `id_here` (what the key became) and set the right key as well, also in the tables that refer to it. Take a restore point or a copy first, and correct a few rows before you do them all.

## Secrets

`POST /__firmkit/secrets {"secrets": [{"env": "NAME", "url": "<a link from uploadSecretLink names>"}]}` with `Authorization: Bearer <token>`. Each value goes from the worker straight to its link. Only one-time links on `https://firmkit.ai`, `https://firmkit.cc` and `https://openpolsia.com` are accepted (`firmkit.ai` from 1.4.1). Redirects are not followed, and the answer never contains a value.

## Safety

- A missing, wrong or expired token gets a 404, as if the routes weren't there. The token is compared in constant time.
- Each secret value carries the token's company id, and a link of another company refuses it.
- Each answer and each value carries `x-firmkit-move-version`. Firmkit refuses a major version it doesn't know.
- No runtime dependencies, and no imports.

MIT
