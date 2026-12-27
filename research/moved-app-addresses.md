# The old address of an app that moved

**Status: not built. The security review rejected option 1 and doesn't accept
option 2 as first written.** Don't build from this note before option 2 is
worked out again with everything under "What the review found" and reviewed
again. Until then: give an app an own domain before it moves, and point
webhooks and MCP clients at that domain.

## The gap

`moveToCompany` moves an app to another company of the same owner. Its own
domains go along (`withDomains`). Its platform addresses don't:
`<app>--<slug>.firmkit.cloud`, the same on `openpolsia.app`, and
`<slug>.firmkit.cloud` for the main app have the old company's slug in them
(`company-host.ts` `resolveAppHost`, `resolveCompanyHost`). After the move they
answer 404, until the old company is deleted and its owner gives the slug to
the new one (`updateCompany` slug, `slug-hold.ts` `takeOverHold`). The delete
is a separate decision, so the gap can last days. What breaks in it: MCP
clients, webhooks at other services and links that use a platform address.
An app with an own domain is affected too:
only its page loads go on to the domain. A POST, a WebSocket and a call with
`Authorization` or `Origin` are answered on the platform address itself
(`app-address.ts` `sentToOwnDomain`), so those stop after the move.

## What must hold

1. Nobody gains an address of a company they don't own.
2. Nobody gets another company's cookies, bearer tokens, webhook bodies or mail.
3. It ends when the new company is deleted or changes owner, when the old one
   changes owner, and when the old one uses the name again.
4. POST bodies, `Authorization`, and MCP sign-in keep working.
5. Nothing extra on the path of a normal visit.

## Option 1: forward per app

A D1 row (old company, app → new company, app), written by the move's switch.
Read only when the old company has no such app, so a normal visit pays nothing.
The app is then served in place, as the new company's, without a redirect: a
301 loses POST bodies, and clients drop `Authorization` on another host.

Problems:

- **The name can be deployed again**, once the moved copy is out of the old
  company's trash (7 days), or restored from it. Anyone who may deploy in the old company
  (its team, a repo's deploy) can take the name back. The host then belongs to
  their code, and browsers and MCP clients that were kept on it by the forward
  send it the moved app's cookies and bearer tokens. The new company's team
  can be another one. "It ends when the name is used again" is the attack.
- **It outlives its end in browsers.** Host-only cookies set through the
  forward stay after it stops. If the old company is handed over, its next
  owner's app on that name receives them. A session cookie is signed for the
  app, not for the host, so it would work at the app's new address.
- To close both: no `Set-Cookie` and no sign-in through the forward, no cookies
  passed on, and the name blocked in the old company, also for its next owner.
  Then sign-in in a browser doesn't work there (4 only holds for bearer tokens),
  and bearer tokens still depend on the block never being lifted.
- Every place that turns a host into an app needs the same rule: the edge and
  its memory, the near-visitor lookup, the sign-in broker's return address,
  Open Access's token audience, canonical addresses.

## Option 2: hand over the slug while the old company still exists

Today only a *deleted* company's slug can go to another company of its owner.
Allow it from a living one that is empty: the owner calls `updateCompany`
with `slug: "<old>"` and `slugFrom: "<old company>"` on the new company. The
old company gets a free slug, the new one gets the old slug, in one D1 batch.
Every old address then is the new company's own. No forward, no new rule in
serving, no second host lookup.

Conditions, all inside the statement that writes, not only checked before it:

- The caller is the owner of both, on their own connection: not an app's, not
  a team admin's (the rule `updateCompany` has for a deleted company's slug).
- The old company is empty of what lives on its slug: no apps, live or
  preview, and no move running from it. Repos and documents may stay.
- The new company has no app that the old slug would newly expose by surprise:
  its answer lists the addresses that start to work.
- A dry run first, that says that `<slug>@` mail goes to the new company's team
  from then on, also password resets of accounts made with that address.
- The new company's previous slug is held for it for a year, as at any rename.
  The old company gets no hold on the slug it gave away, and any other hold it
  has stays its own.
- The rename limit per day counts for both.
- Undo: the same call the other way, while both still have the same owner.

What it doesn't do: an app is unreachable on its platform address from its own
switch until the last app has moved and the slug is handed over. In a move of
a whole company that is the length of the move. Preview links
come back too: the preview token moves with the app, so everyone who had a
link can open the preview again, as before the move. Visitors sign in again, as after any move
(`auth_salt` is new).

Apps aren't in D1 but in the company's object, so "no apps" can't be a
condition of the D1 statement by itself. The old company's object has to refuse
new apps first (a flag with an end time, like a move's lock), then the batch
runs, then the flag goes. A crash in between leaves a company that can't deploy
for some minutes, never two companies on one slug.

## What the review found

Independent, on the plan and the code, 27 Dec 2026.

Option 1: rejected, for the reasons above and more. "Both have the same owner"
stays true when both go to the same new owner; an app deleted and made again
under the same name would inherit the forward; and closing the holes takes
away sign-in in a browser, which was asked for.

Option 2 also isn't what was asked: it does nothing for a single app, or
between an app's switch and the handover. As written it isn't safe. It needs:

1. **The old company's object learns its new slug.** It keeps the slug in its
   own storage and sends mail with it, so its team could go on sending as an
   address that is the other company's now.
2. **A hold first.** A statement in a D1 batch that matches no row doesn't undo
   the others, so the old slug could end up nobody's, free for a stranger. The
   first statement holds it for the new company; the others need that hold.
3. **Both companies locked** (`lockCompany`), checked again in the batch.
   Otherwise a delete at the same time also leaves the slug free.
4. **Names compared.** An app can arrive under another name (`as`). Then
   `shop--<old>` would reach the new company's own `shop`, with the webhooks,
   tokens and cookies meant for the one that moved. The same for a name whose
   app was deleted. Refuse those, and reserve the names.
5. **Its end.** The slug is simply the new company's, so it doesn't end when
   that one is deleted or handed over. The handover page has to say what comes
   along, or the owner has to accept it.
6. **An undo of its own.** The same call the other way is refused, since the
   new company has apps by then.
7. **The new company's own addresses.** They stop at the rename, so everything
   already set up on them breaks. Refuse when it has live apps of its own.
8. **The trash counts as apps.** Restored, an app takes its old sessions again:
   raise their epoch, and block restores and incoming moves too.
9. **No repos left behind**, or their names reserved: clone addresses have the
   slug, and another repo of that name could be put there.
10. **A confirm link** for the owner, bound to both companies and slugs. Today
    the delete that comes first is that check.
11. **Mail and accounts.** Social accounts made with `<slug>+social@`, replies
    in threads the old company started, and the owner's answers to forwarded
    mail (dropped without a word) all follow the slug.

Smaller: scheduled tasks that name the company by slug act on the other one,
and an undo waits a minute for the edge's memory.

Not checked: addresses registered at other services, service workers left in
browsers, and whether every role that deploys may restore from the trash.

## Worth doing whatever is chosen

After a move, keep the app's name reserved in the old company until the owner
releases it. Without that its team can deploy the name once the trash is
emptied and receive late webhooks, tokens and cookies of the app that moved.
That is so today, without any forward.

## Tests it needs

Not the owner of one of them; a team admin; an app's connection; an app
deployed between check and write; a move running; the new company deleted or
handed over in between; the free slug taken at the same moment; two calls at
once; the daily limit; a crash after each step; mail to the slug before and
after; the edge's memory (`hostMs`, `staleMs`) and the near-visitor lists never
serving the old company on the slug after it went; undo.
