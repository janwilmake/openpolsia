# D1 read replicas (v2)

v1 (runtime r21): one primary per D1 binding. `env.DB` is a SQLite Durable Object of class `__D1` named after the binding. `withSession()` works, and every read goes to the primary. A bookmark is the primary's write counter, so it only grows, and `served_by_primary` is always true.

v2 adds copies close to readers, the way D1's read replication does. The aim is the same promise D1 makes: inside one session, a read never sees data older than the session's last write or last bookmark.

## The design

**A change log on the primary.** The primary stores each write as a numbered entry in a log table (`_openpolsia_log`: `seq INTEGER PRIMARY KEY, at, tbl, op, rowid, row`):

- Each user table gets three triggers (`AFTER INSERT`, `AFTER UPDATE` and `AFTER DELETE`). Each trigger writes the changed row as JSON and the rowid. The triggers are made with each `CREATE TABLE` and `ALTER TABLE`, which the store already sees as `changed_db` with a schema change.
- `WITHOUT ROWID` tables log their primary key in place of the rowid.
- A schema change is logged once as an entry of its own (`op = 'ddl'`, the statement). It is not logged as rows.
- `seq` is the bookmark. A batch is one transaction, so all its rows share one commit, and the bookmark after it is the last `seq` in it. This replaces v1's write counter in `_cf_KV`. It keeps v1's format (`hex8-hex8-00000000-<id>`, monotonic), so bookmarks held by apps stay valid. The highest seq is at least the old counter.

The log is cut once every replica has acknowledged an entry (`ack` per replica), and in any case after 7 days. A replica that is behind that point copies the whole database again (below).

**Replica DOs.** A replica is an object `__D1R/<binding>@<region>`, made with a `locationHint` (`wnam`, `enam`, `weur`, `eeur`, `apac`, `oc`). Each replica:

- holds a full copy, plus its own `applied` seq;
- pulls the log from the primary (`logSince(seq, maxBytes)`) on an alarm every second while it has readers, and at once when a read needs a newer seq;
- applies each page in one `transactionSync`, then sets `applied`;
- starts from a full copy: the same export and import pages as `importAppData` and `app-move.ts` (schema, rows, `sqlite_sequence`), then the log from the seq the export started at.

**Routing.** The client (`D1DatabaseSession.__send`) picks the target:

- **Writes, and every statement of a batch that writes,** go to the primary. Whether a statement writes is decided the same way `sql.exec`'s `rowsWritten` would show it: by the first keyword. `SELECT`, `WITH ... SELECT` without DML, and the PRAGMAs D1 allows as reads go to a replica; anything else goes to the primary. A read sent to the primary is only slower, so this test leans towards the primary.
- **Reads** go to the replica nearest the request (from the region `request.cf` names, via the AppHost) if its `applied` is at least the session's bookmark. Otherwise:
  - the replica pulls the log up to the bookmark, if that takes less than 50 ms;
  - else the read goes to the primary.
- `first-primary`: the session's first query goes to the primary, then the session continues as above. `first-unconstrained` (the default): the first read may go to any replica.
- `meta.served_by_primary`, `served_by_region` and `served_by` say where it ran. That matches D1.

**Without sessions.** Plain `env.DB.prepare(...)` without `withSession` keeps going to the primary, as D1 does.

**Turning it on.** `"d1Replicas": ["weur", "enam"]` in openpolsia.json, per binding. Without that setting there are no replicas. A replica is made on the first read routed to it.

## Cost per copy

Each replica is a SQLite DO of its own:

- **Storage:** one more copy of the database per region, counted against the company's usage like the primary (per MB-day). A 14 MB database with 2 replicas is 42 MB.
- **Writes:** every row written on the primary is written again on each replica, plus one log row and its index on the primary. So rows written is about `(2 + replicas) ×` v1's. At 2 replicas, a write costs about 4×.
- **Requests:** one log pull per replica per second while it has readers, plus the reads themselves. These are counted the same way as the app's own DO requests.
- **Charging:** replicas are charged as the app's usage at cost + 10%, like everything else. Usage is visible per replica in `appUsage`, as `__D1R/<binding>@<region>`.
- **The limit:** 10 GB applies per database, and each copy counts towards the company's storage total. At most 6 regions per binding.

The trade-off for the founder: replicas pay off for reads from far away (around 100 to 250 ms saved for each read made across an ocean). They cost a lot for apps that mostly write. The tool description should say so.

## What can go wrong, and the chaos tests

Test harness: Miniflare (as `scripts/d1-workerd-test.ts`), one primary plus 2 replicas in one process. Faults are injected by wrapping `env.__OBJECTS.call`. Every test checks the invariant: **inside a session, a read never returns a state older than the session's bookmark, and the rows on every replica equal the primary's at the same seq** (the digest from `do-import.ts` per table, compared at equal `applied`).

1. **Replica behind.** Stop a replica's pulls, then write and read in one session. The read goes to the primary, or the replica catches up first. It never returns the old row.
2. **Pull lost halfway.** A pull's answer is dropped after the replica got it but before `applied` was saved. The replica pulls the same entries again, and applying them twice gives the same rows (each entry carries the full row and is an upsert or delete by key).
3. **Primary restarts** during a batch. The batch is all or nothing on the primary, and the log has no gap: `seq` comes from the same transaction.
4. **Replica restarts** mid-apply. One transaction per page, so either the page is all there or `applied` is still the old value.
5. **Schema change between pulls.** `ALTER TABLE ... ADD COLUMN`, then rows with the new column. The replica applies the `ddl` entry before those rows. A `DROP TABLE` removes the table's triggers and its pending log rows on the replica.
6. **Log cut too early.** A replica offline for longer than the log is kept gets "too far behind" and copies the whole database again. Reads go to the primary meanwhile.
7. **Two regions, one session.** A session moves from `weur` to `enam` (the bookmark is sent along). The second replica must reach the bookmark before it answers.
8. **Clock and order.** Writes in parallel from 50 requests. The replicas apply them in `seq` order, and the final digests are equal.
9. **Size.** A 1 GB database with 2 replicas: time to the first copy, and pull lag under a steady 100 writes a second.
10. **Move and import.** `app-move.ts` and `importAppData from "d1"` replace the primary. The replicas notice the new incarnation (a changed database id in the bookmark) and copy the database again. A bookmark from before the move opens a session on the new primary.

## Open questions

- Triggers on the primary are visible in `sqlite_master` (as `_cf_` objects are on D1). They should be named `_openpolsia_*`, which the store already refuses to let apps touch. They also need to stay out of `dump`-like reads and out of the kit's export.
- Whether a replica answers its reads through RPC from the AppHost, or through the region's AppHost. A read that needs a far primary is no faster than in v1.
- What `rows_read` means for a read that a replica served after a catch-up pull (D1 counts only the query).
