# www apps → one app per site (run after the deploy of the www rule)

Not run yet. The main session runs it once the platform with the x/www.x rule is live.

Each www app below only redirects (openpolsia.json `{"redirect": "https://x"}`; in domainflip an index.js that strips `www.`). Per app:

1. `move` www.x onto the app that has x, inside the company (same Cloudflare hostname, no gap; it joins as a non-main address, x stays main). Dry run first.
2. After ~10 s (the edge keeps a host's target 10 s): `curl -sI https://www.x/` shows `301` and `location: https://x/`. Hosts marked *not live yet* answer nothing until their DNS is done; skip the curl there.
3. `deleteApp` the www app (to the trash for 7 days). A connection deletes 3 apps a day: past that the answer has a one-time unlock link for that company (Jan opens it signed in, Confirm, 30 min). So do a company's moves first, then its deletes in one go.

Fallback if `move` refuses: `removeDomain {"company":C,"hostname":"www.x"}` from the www app, then `setupDomain {"company":C,"app":MAIN,"domain":"www.x","www":true,"bare":false}` (a short gap while the hostname is made again).

Found 62 www apps in 20 companies (listCompanies, listApps, overview and the app's files, 9 Dec).

```sh
set -u
ac() { agent-codemode call openpolsia "$@" --text; }
check() { sleep 12; curl -sI "https://$1/" | grep -iE '^(HTTP|location)'; }
```

## basedpeople

| www app | hostname | → app (main) | note |
|---|---|---|---|
| www | www.basedpeople.com | site (basedpeople.com) |  |

```sh
ac move --json '{"kind":"domain","name":"www.basedpeople.com","from":"basedpeople","to":"basedpeople","app":"site","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.basedpeople.com","from":"basedpeople","to":"basedpeople","app":"site"}'
check www.basedpeople.com   # 301, location: https://basedpeople.com/
ac deleteApp --json '{"company":"basedpeople","name":"www"}'
```

## boncron

| www app | hostname | → app (main) | note |
|---|---|---|---|
| www-bonmonitor | www.bonmonitor.com | bonmonitor (bonmonitor.com) |  |
| www | — | — | no hostname (redirect to https://boncron.com): only deleteApp |

```sh
ac move --json '{"kind":"domain","name":"www.bonmonitor.com","from":"boncron","to":"boncron","app":"bonmonitor","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.bonmonitor.com","from":"boncron","to":"boncron","app":"bonmonitor"}'
check www.bonmonitor.com   # 301, location: https://bonmonitor.com/
ac deleteApp --json '{"company":"boncron","name":"www-bonmonitor"}'
ac deleteApp --json '{"company":"boncron","name":"www"}'
```

## cfa

| www app | hostname | → app (main) | note |
|---|---|---|---|
| www-anymime | www.anymime.com | anymime (anymime.com) |  |
| www-fileoverlay | www.fileoverlay.com | fileoverlay (fileoverlay.com) |  |
| www-filetransformers | www.filetransformers.com | filetransformers (filetransformers.com) |  |
| www-monacobro | www.monacobro.com | monacobro (monacobro.com) |  |
| www-nachocache | www.nachocache.com | nachocache (nachocache.com) |  |
| www-nlang | www.nlang.dev | nlang (nlang.dev) |  |
| www-quickog | www.quickog.com | quickog (quickog.com) |  |
| www-selfsimplify | www.selfsimplify.com | selfsimplify (selfsimplify.com) |  |
| www-ssreact | www.ssreact.com | ssreact (ssreact.com) |  |
| www-strongturns | www.strongturns.com | strongturns (strongturns.com) |  |
| www-valuejson | www.valuejson.com | valuejson (valuejson.com) |  |

```sh
ac move --json '{"kind":"domain","name":"www.anymime.com","from":"cfa","to":"cfa","app":"anymime","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.anymime.com","from":"cfa","to":"cfa","app":"anymime"}'
check www.anymime.com   # 301, location: https://anymime.com/
ac move --json '{"kind":"domain","name":"www.fileoverlay.com","from":"cfa","to":"cfa","app":"fileoverlay","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.fileoverlay.com","from":"cfa","to":"cfa","app":"fileoverlay"}'
check www.fileoverlay.com   # 301, location: https://fileoverlay.com/
ac move --json '{"kind":"domain","name":"www.filetransformers.com","from":"cfa","to":"cfa","app":"filetransformers","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.filetransformers.com","from":"cfa","to":"cfa","app":"filetransformers"}'
check www.filetransformers.com   # 301, location: https://filetransformers.com/
ac move --json '{"kind":"domain","name":"www.monacobro.com","from":"cfa","to":"cfa","app":"monacobro","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.monacobro.com","from":"cfa","to":"cfa","app":"monacobro"}'
check www.monacobro.com   # 301, location: https://monacobro.com/
ac move --json '{"kind":"domain","name":"www.nachocache.com","from":"cfa","to":"cfa","app":"nachocache","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.nachocache.com","from":"cfa","to":"cfa","app":"nachocache"}'
check www.nachocache.com   # 301, location: https://nachocache.com/
ac move --json '{"kind":"domain","name":"www.nlang.dev","from":"cfa","to":"cfa","app":"nlang","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.nlang.dev","from":"cfa","to":"cfa","app":"nlang"}'
check www.nlang.dev   # 301, location: https://nlang.dev/
ac move --json '{"kind":"domain","name":"www.quickog.com","from":"cfa","to":"cfa","app":"quickog","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.quickog.com","from":"cfa","to":"cfa","app":"quickog"}'
check www.quickog.com   # 301, location: https://quickog.com/
ac move --json '{"kind":"domain","name":"www.selfsimplify.com","from":"cfa","to":"cfa","app":"selfsimplify","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.selfsimplify.com","from":"cfa","to":"cfa","app":"selfsimplify"}'
check www.selfsimplify.com   # 301, location: https://selfsimplify.com/
ac move --json '{"kind":"domain","name":"www.ssreact.com","from":"cfa","to":"cfa","app":"ssreact","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.ssreact.com","from":"cfa","to":"cfa","app":"ssreact"}'
check www.ssreact.com   # 301, location: https://ssreact.com/
ac move --json '{"kind":"domain","name":"www.strongturns.com","from":"cfa","to":"cfa","app":"strongturns","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.strongturns.com","from":"cfa","to":"cfa","app":"strongturns"}'
check www.strongturns.com   # 301, location: https://strongturns.com/
ac move --json '{"kind":"domain","name":"www.valuejson.com","from":"cfa","to":"cfa","app":"valuejson","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.valuejson.com","from":"cfa","to":"cfa","app":"valuejson"}'
check www.valuejson.com   # 301, location: https://valuejson.com/
ac deleteApp --json '{"company":"cfa","name":"www-anymime"}'
ac deleteApp --json '{"company":"cfa","name":"www-fileoverlay"}'
ac deleteApp --json '{"company":"cfa","name":"www-filetransformers"}'
ac deleteApp --json '{"company":"cfa","name":"www-monacobro"}'
ac deleteApp --json '{"company":"cfa","name":"www-nachocache"}'
ac deleteApp --json '{"company":"cfa","name":"www-nlang"}'
ac deleteApp --json '{"company":"cfa","name":"www-quickog"}'
ac deleteApp --json '{"company":"cfa","name":"www-selfsimplify"}'
ac deleteApp --json '{"company":"cfa","name":"www-ssreact"}'
ac deleteApp --json '{"company":"cfa","name":"www-strongturns"}'
ac deleteApp --json '{"company":"cfa","name":"www-valuejson"}'
```

## chatcompletions

| www app | hostname | → app (main) | note |
|---|---|---|---|
| www-ambsearch | www.ambsearch.com | ambsearch (ambsearch.com) |  |
| www-faircompletions | www.faircompletions.com | faircompletions (faircompletions.com) |  |
| www-promptmodules | www.promptmodules.com | promptmodules (promptmodules.com) |  |
| www | www.chatcompletions.com | site (chatcompletions.com) | www not live yet |

```sh
ac move --json '{"kind":"domain","name":"www.ambsearch.com","from":"chatcompletions","to":"chatcompletions","app":"ambsearch","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.ambsearch.com","from":"chatcompletions","to":"chatcompletions","app":"ambsearch"}'
check www.ambsearch.com   # 301, location: https://ambsearch.com/
ac move --json '{"kind":"domain","name":"www.faircompletions.com","from":"chatcompletions","to":"chatcompletions","app":"faircompletions","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.faircompletions.com","from":"chatcompletions","to":"chatcompletions","app":"faircompletions"}'
check www.faircompletions.com   # 301, location: https://faircompletions.com/
ac move --json '{"kind":"domain","name":"www.promptmodules.com","from":"chatcompletions","to":"chatcompletions","app":"promptmodules","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.promptmodules.com","from":"chatcompletions","to":"chatcompletions","app":"promptmodules"}'
check www.promptmodules.com   # 301, location: https://promptmodules.com/
ac move --json '{"kind":"domain","name":"www.chatcompletions.com","from":"chatcompletions","to":"chatcompletions","app":"site","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.chatcompletions.com","from":"chatcompletions","to":"chatcompletions","app":"site"}'
# not live yet: check www.chatcompletions.com   # 301, location: https://chatcompletions.com/
ac deleteApp --json '{"company":"chatcompletions","name":"www-ambsearch"}'
ac deleteApp --json '{"company":"chatcompletions","name":"www-faircompletions"}'
ac deleteApp --json '{"company":"chatcompletions","name":"www-promptmodules"}'
ac deleteApp --json '{"company":"chatcompletions","name":"www"}'
```

## domainflip

| www app | hostname | → app (main) | note |
|---|---|---|---|
| www-claudeflair | www.claudeflair.com | claudeflair (claudeflair.com) | index.js strips www; shares folder apps/www with the other www app: move both hostnames before deleting either |
| www | www.boncron.com | forsale (boncron.com) | index.js strips www; shares folder apps/www with the other www app: move both hostnames before deleting either |

```sh
ac move --json '{"kind":"domain","name":"www.claudeflair.com","from":"domainflip","to":"domainflip","app":"claudeflair","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.claudeflair.com","from":"domainflip","to":"domainflip","app":"claudeflair"}'
check www.claudeflair.com   # 301, location: https://claudeflair.com/
ac move --json '{"kind":"domain","name":"www.boncron.com","from":"domainflip","to":"domainflip","app":"forsale","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.boncron.com","from":"domainflip","to":"domainflip","app":"forsale"}'
check www.boncron.com   # 301, location: https://boncron.com/
ac deleteApp --json '{"company":"domainflip","name":"www-claudeflair"}'
ac deleteApp --json '{"company":"domainflip","name":"www"}'
```

## familie-karsens

| www app | hostname | → app (main) | note |
|---|---|---|---|
| www | www.shiftingdungeon.com | shiftingdungeon (shiftingdungeon.com) |  |

```sh
ac move --json '{"kind":"domain","name":"www.shiftingdungeon.com","from":"familie-karsens","to":"familie-karsens","app":"shiftingdungeon","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.shiftingdungeon.com","from":"familie-karsens","to":"familie-karsens","app":"shiftingdungeon"}'
check www.shiftingdungeon.com   # 301, location: https://shiftingdungeon.com/
ac deleteApp --json '{"company":"familie-karsens","name":"www"}'
```

## gcombinator

| www app | hostname | → app (main) | note |
|---|---|---|---|
| www | www.gcombinator.com | site (gcombinator.com) |  |

```sh
ac move --json '{"kind":"domain","name":"www.gcombinator.com","from":"gcombinator","to":"gcombinator","app":"site","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.gcombinator.com","from":"gcombinator","to":"gcombinator","app":"site"}'
check www.gcombinator.com   # 301, location: https://gcombinator.com/
ac deleteApp --json '{"company":"gcombinator","name":"www"}'
```

## hackbot

| www app | hostname | → app (main) | note |
|---|---|---|---|
| www | www.hackbot.cc | site (hackbot.cc) |  |

```sh
ac move --json '{"kind":"domain","name":"www.hackbot.cc","from":"hackbot","to":"hackbot","app":"site","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.hackbot.cc","from":"hackbot","to":"hackbot","app":"site"}'
check www.hackbot.cc   # 301, location: https://hackbot.cc/
ac deleteApp --json '{"company":"hackbot","name":"www"}'
```

## itscooldo

| www app | hostname | → app (main) | note |
|---|---|---|---|
| www-getdorm | www.getdorm.com | getdorm (getdorm.com) |  |
| www | www.itscooldo.com | site (itscooldo.com) |  |

```sh
ac move --json '{"kind":"domain","name":"www.getdorm.com","from":"itscooldo","to":"itscooldo","app":"getdorm","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.getdorm.com","from":"itscooldo","to":"itscooldo","app":"getdorm"}'
check www.getdorm.com   # 301, location: https://getdorm.com/
ac move --json '{"kind":"domain","name":"www.itscooldo.com","from":"itscooldo","to":"itscooldo","app":"site","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.itscooldo.com","from":"itscooldo","to":"itscooldo","app":"site"}'
check www.itscooldo.com   # 301, location: https://itscooldo.com/
ac deleteApp --json '{"company":"itscooldo","name":"www-getdorm"}'
ac deleteApp --json '{"company":"itscooldo","name":"www"}'
```

## llmtext

| www app | hostname | → app (main) | note |
|---|---|---|---|
| www-agent-friendly | www.agent-friendly.com | agent-friendly (agent-friendly.com) |  |
| www-arxivmd | www.arxivmd.org | arxivmd (arxivmd.org) |  |
| www-curlmcp | www.curlmcp.com | curlmcp (curlmcp.com) |  |
| www-installthismcp | www.installthismcp.com | installthismcp (installthismcp.com) |  |
| www-markdownbrowser | www.markdownbrowser.com | markdownbrowser (markdownbrowser.com) |  |
| www-markdownops | www.markdownops.com | markdownops (markdownops.com) |  |
| www-openwebgate | www.openwebgate.com | openwebgate (openwebgate.com) |  |
| www-openwebwiki | www.openwebwiki.com | openwebwiki (openwebwiki.com) |  |
| www-rendermd | www.rendermd.com | rendermd (rendermd.com) |  |
| www | www.llmtext.com | site (llmtext.com) |  |

```sh
ac move --json '{"kind":"domain","name":"www.agent-friendly.com","from":"llmtext","to":"llmtext","app":"agent-friendly","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.agent-friendly.com","from":"llmtext","to":"llmtext","app":"agent-friendly"}'
check www.agent-friendly.com   # 301, location: https://agent-friendly.com/
ac move --json '{"kind":"domain","name":"www.arxivmd.org","from":"llmtext","to":"llmtext","app":"arxivmd","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.arxivmd.org","from":"llmtext","to":"llmtext","app":"arxivmd"}'
check www.arxivmd.org   # 301, location: https://arxivmd.org/
ac move --json '{"kind":"domain","name":"www.curlmcp.com","from":"llmtext","to":"llmtext","app":"curlmcp","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.curlmcp.com","from":"llmtext","to":"llmtext","app":"curlmcp"}'
check www.curlmcp.com   # 301, location: https://curlmcp.com/
ac move --json '{"kind":"domain","name":"www.installthismcp.com","from":"llmtext","to":"llmtext","app":"installthismcp","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.installthismcp.com","from":"llmtext","to":"llmtext","app":"installthismcp"}'
check www.installthismcp.com   # 301, location: https://installthismcp.com/
ac move --json '{"kind":"domain","name":"www.markdownbrowser.com","from":"llmtext","to":"llmtext","app":"markdownbrowser","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.markdownbrowser.com","from":"llmtext","to":"llmtext","app":"markdownbrowser"}'
check www.markdownbrowser.com   # 301, location: https://markdownbrowser.com/
ac move --json '{"kind":"domain","name":"www.markdownops.com","from":"llmtext","to":"llmtext","app":"markdownops","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.markdownops.com","from":"llmtext","to":"llmtext","app":"markdownops"}'
check www.markdownops.com   # 301, location: https://markdownops.com/
ac move --json '{"kind":"domain","name":"www.openwebgate.com","from":"llmtext","to":"llmtext","app":"openwebgate","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.openwebgate.com","from":"llmtext","to":"llmtext","app":"openwebgate"}'
check www.openwebgate.com   # 301, location: https://openwebgate.com/
ac move --json '{"kind":"domain","name":"www.openwebwiki.com","from":"llmtext","to":"llmtext","app":"openwebwiki","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.openwebwiki.com","from":"llmtext","to":"llmtext","app":"openwebwiki"}'
check www.openwebwiki.com   # 301, location: https://openwebwiki.com/
ac move --json '{"kind":"domain","name":"www.rendermd.com","from":"llmtext","to":"llmtext","app":"rendermd","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.rendermd.com","from":"llmtext","to":"llmtext","app":"rendermd"}'
check www.rendermd.com   # 301, location: https://rendermd.com/
ac move --json '{"kind":"domain","name":"www.llmtext.com","from":"llmtext","to":"llmtext","app":"site","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.llmtext.com","from":"llmtext","to":"llmtext","app":"site"}'
check www.llmtext.com   # 301, location: https://llmtext.com/
ac deleteApp --json '{"company":"llmtext","name":"www-agent-friendly"}'
ac deleteApp --json '{"company":"llmtext","name":"www-arxivmd"}'
ac deleteApp --json '{"company":"llmtext","name":"www-curlmcp"}'
ac deleteApp --json '{"company":"llmtext","name":"www-installthismcp"}'
ac deleteApp --json '{"company":"llmtext","name":"www-markdownbrowser"}'
ac deleteApp --json '{"company":"llmtext","name":"www-markdownops"}'
ac deleteApp --json '{"company":"llmtext","name":"www-openwebgate"}'
ac deleteApp --json '{"company":"llmtext","name":"www-openwebwiki"}'
ac deleteApp --json '{"company":"llmtext","name":"www-rendermd"}'
ac deleteApp --json '{"company":"llmtext","name":"www"}'
```

## openapisearch

| www app | hostname | → app (main) | note |
|---|---|---|---|
| www-oapis | www.oapis.org | oapis (oapis.org) |  |
| www-openfunctions | www.openfunctions.com | openfunctions (openfunctions.com) |  |
| www-slopguide | www.slopguide.com | slopguide (slopguide.com) |  |

```sh
ac move --json '{"kind":"domain","name":"www.oapis.org","from":"openapisearch","to":"openapisearch","app":"oapis","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.oapis.org","from":"openapisearch","to":"openapisearch","app":"oapis"}'
check www.oapis.org   # 301, location: https://oapis.org/
ac move --json '{"kind":"domain","name":"www.openfunctions.com","from":"openapisearch","to":"openapisearch","app":"openfunctions","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.openfunctions.com","from":"openapisearch","to":"openapisearch","app":"openfunctions"}'
check www.openfunctions.com   # 301, location: https://openfunctions.com/
ac move --json '{"kind":"domain","name":"www.slopguide.com","from":"openapisearch","to":"openapisearch","app":"slopguide","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.slopguide.com","from":"openapisearch","to":"openapisearch","app":"slopguide"}'
check www.slopguide.com   # 301, location: https://slopguide.com/
ac deleteApp --json '{"company":"openapisearch","name":"www-oapis"}'
ac deleteApp --json '{"company":"openapisearch","name":"www-openfunctions"}'
ac deleteApp --json '{"company":"openapisearch","name":"www-slopguide"}'
```

## placed

| www app | hostname | → app (main) | note |
|---|---|---|---|
| www | www.placedwork.com | site (placedwork.com) |  |

```sh
ac move --json '{"kind":"domain","name":"www.placedwork.com","from":"placed","to":"placed","app":"site","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.placedwork.com","from":"placed","to":"placed","app":"site"}'
check www.placedwork.com   # 301, location: https://placedwork.com/
ac deleteApp --json '{"company":"placed","name":"www"}'
```

## productsim

| www app | hostname | → app (main) | note |
|---|---|---|---|
| www | www.productsim.com | site (productsim.com) |  |

```sh
ac move --json '{"kind":"domain","name":"www.productsim.com","from":"productsim","to":"productsim","app":"site","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.productsim.com","from":"productsim","to":"productsim","app":"site"}'
check www.productsim.com   # 301, location: https://productsim.com/
ac deleteApp --json '{"company":"productsim","name":"www"}'
```

## promind

| www app | hostname | → app (main) | note |
|---|---|---|---|
| www | www.getpromind.com | site (getpromind.com) |  |

```sh
ac move --json '{"kind":"domain","name":"www.getpromind.com","from":"promind","to":"promind","app":"site","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.getpromind.com","from":"promind","to":"promind","app":"site"}'
check www.getpromind.com   # 301, location: https://getpromind.com/
ac deleteApp --json '{"company":"promind","name":"www"}'
```

## roost

| www app | hostname | → app (main) | note |
|---|---|---|---|
| www | www.roostmac.com | site (roostmac.com) |  |

```sh
ac move --json '{"kind":"domain","name":"www.roostmac.com","from":"roost","to":"roost","app":"site","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.roostmac.com","from":"roost","to":"roost","app":"site"}'
check www.roostmac.com   # 301, location: https://roostmac.com/
ac deleteApp --json '{"company":"roost","name":"www"}'
```

## simplerauth

| www app | hostname | → app (main) | note |
|---|---|---|---|
| www | www.simplerauth.com | site (simplerauth.com) |  |

```sh
ac move --json '{"kind":"domain","name":"www.simplerauth.com","from":"simplerauth","to":"simplerauth","app":"site","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.simplerauth.com","from":"simplerauth","to":"simplerauth","app":"site"}'
check www.simplerauth.com   # 301, location: https://simplerauth.com/
ac deleteApp --json '{"company":"simplerauth","name":"www"}'
```

## socialdatapod

| www app | hostname | → app (main) | note |
|---|---|---|---|
| www-grokthyself | www.grokthyself.com | grokthyself (grokthyself.com) |  |
| www-markdownfeed | www.markdownfeed.com | markdownfeed (markdownfeed.com) |  |
| www-xmoviegrokker | www.xmoviegrokker.com | xmoviegrokker (xmoviegrokker.com) |  |
| www-xybrowse | www.xybrowse.com | xybrowse (xybrowse.com) |  |
| www-xymake | www.xymake.com | xymake (xymake.com) |  |
| www-xytext | www.xytext.com | xytext (xytext.com) |  |
| www | www.socialdatapod.com | site (socialdatapod.com) |  |

```sh
ac move --json '{"kind":"domain","name":"www.grokthyself.com","from":"socialdatapod","to":"socialdatapod","app":"grokthyself","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.grokthyself.com","from":"socialdatapod","to":"socialdatapod","app":"grokthyself"}'
check www.grokthyself.com   # 301, location: https://grokthyself.com/
ac move --json '{"kind":"domain","name":"www.markdownfeed.com","from":"socialdatapod","to":"socialdatapod","app":"markdownfeed","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.markdownfeed.com","from":"socialdatapod","to":"socialdatapod","app":"markdownfeed"}'
check www.markdownfeed.com   # 301, location: https://markdownfeed.com/
ac move --json '{"kind":"domain","name":"www.xmoviegrokker.com","from":"socialdatapod","to":"socialdatapod","app":"xmoviegrokker","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.xmoviegrokker.com","from":"socialdatapod","to":"socialdatapod","app":"xmoviegrokker"}'
check www.xmoviegrokker.com   # 301, location: https://xmoviegrokker.com/
ac move --json '{"kind":"domain","name":"www.xybrowse.com","from":"socialdatapod","to":"socialdatapod","app":"xybrowse","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.xybrowse.com","from":"socialdatapod","to":"socialdatapod","app":"xybrowse"}'
check www.xybrowse.com   # 301, location: https://xybrowse.com/
ac move --json '{"kind":"domain","name":"www.xymake.com","from":"socialdatapod","to":"socialdatapod","app":"xymake","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.xymake.com","from":"socialdatapod","to":"socialdatapod","app":"xymake"}'
check www.xymake.com   # 301, location: https://xymake.com/
ac move --json '{"kind":"domain","name":"www.xytext.com","from":"socialdatapod","to":"socialdatapod","app":"xytext","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.xytext.com","from":"socialdatapod","to":"socialdatapod","app":"xytext"}'
check www.xytext.com   # 301, location: https://xytext.com/
ac move --json '{"kind":"domain","name":"www.socialdatapod.com","from":"socialdatapod","to":"socialdatapod","app":"site","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.socialdatapod.com","from":"socialdatapod","to":"socialdatapod","app":"site"}'
check www.socialdatapod.com   # 301, location: https://socialdatapod.com/
ac deleteApp --json '{"company":"socialdatapod","name":"www-grokthyself"}'
ac deleteApp --json '{"company":"socialdatapod","name":"www-markdownfeed"}'
ac deleteApp --json '{"company":"socialdatapod","name":"www-xmoviegrokker"}'
ac deleteApp --json '{"company":"socialdatapod","name":"www-xybrowse"}'
ac deleteApp --json '{"company":"socialdatapod","name":"www-xymake"}'
ac deleteApp --json '{"company":"socialdatapod","name":"www-xytext"}'
ac deleteApp --json '{"company":"socialdatapod","name":"www"}'
```

## uithub

| www app | hostname | → app (main) | note |
|---|---|---|---|
| www-backup | www.github-backup.com | backup (github-backup.com) | www not live yet; main not live yet |
| www-contextjson | www.contextjson.com | contextjson (contextjson.com) |  |
| www-forgithub | www.forgithub.com | forgithub (forgithub.com) | www not live yet |
| www-githubwatch | www.githubwatch.com | githubwatch (githubwatch.com) |  |
| www-githuq | www.githuq.com | githuq (githuq.com) | www not live yet; main not live yet |
| www-githus | — | — | no hostname (redirect to https://githus.com): only deleteApp |
| www-npmjz | www.npmjz.com | npmjz (npmjz.com) |  |
| www-uuithub | www.uuithub.com | uuithub (uuithub.com) | www not live yet; main not live yet |

```sh
ac move --json '{"kind":"domain","name":"www.github-backup.com","from":"uithub","to":"uithub","app":"backup","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.github-backup.com","from":"uithub","to":"uithub","app":"backup"}'
# not live yet: check www.github-backup.com   # 301, location: https://github-backup.com/
ac move --json '{"kind":"domain","name":"www.contextjson.com","from":"uithub","to":"uithub","app":"contextjson","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.contextjson.com","from":"uithub","to":"uithub","app":"contextjson"}'
check www.contextjson.com   # 301, location: https://contextjson.com/
ac move --json '{"kind":"domain","name":"www.forgithub.com","from":"uithub","to":"uithub","app":"forgithub","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.forgithub.com","from":"uithub","to":"uithub","app":"forgithub"}'
# not live yet: check www.forgithub.com   # 301, location: https://forgithub.com/
ac move --json '{"kind":"domain","name":"www.githubwatch.com","from":"uithub","to":"uithub","app":"githubwatch","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.githubwatch.com","from":"uithub","to":"uithub","app":"githubwatch"}'
check www.githubwatch.com   # 301, location: https://githubwatch.com/
ac move --json '{"kind":"domain","name":"www.githuq.com","from":"uithub","to":"uithub","app":"githuq","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.githuq.com","from":"uithub","to":"uithub","app":"githuq"}'
# not live yet: check www.githuq.com   # 301, location: https://githuq.com/
ac move --json '{"kind":"domain","name":"www.npmjz.com","from":"uithub","to":"uithub","app":"npmjz","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.npmjz.com","from":"uithub","to":"uithub","app":"npmjz"}'
check www.npmjz.com   # 301, location: https://npmjz.com/
ac move --json '{"kind":"domain","name":"www.uuithub.com","from":"uithub","to":"uithub","app":"uuithub","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.uuithub.com","from":"uithub","to":"uithub","app":"uuithub"}'
# not live yet: check www.uuithub.com   # 301, location: https://uuithub.com/
ac deleteApp --json '{"company":"uithub","name":"www-backup"}'
ac deleteApp --json '{"company":"uithub","name":"www-contextjson"}'
ac deleteApp --json '{"company":"uithub","name":"www-forgithub"}'
ac deleteApp --json '{"company":"uithub","name":"www-githubwatch"}'
ac deleteApp --json '{"company":"uithub","name":"www-githuq"}'
ac deleteApp --json '{"company":"uithub","name":"www-githus"}'
ac deleteApp --json '{"company":"uithub","name":"www-npmjz"}'
ac deleteApp --json '{"company":"uithub","name":"www-uuithub"}'
```

## wilmake

| www app | hostname | → app (main) | note |
|---|---|---|---|
| www-janwilmake | www.janwilmake.com | janwilmake (janwilmake.com) |  |
| www-yaptabber | www.yaptabber.com | yaptabber (yaptabber.com) |  |
| www | www.wilmake.com | site (wilmake.com) |  |

```sh
ac move --json '{"kind":"domain","name":"www.janwilmake.com","from":"wilmake","to":"wilmake","app":"janwilmake","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.janwilmake.com","from":"wilmake","to":"wilmake","app":"janwilmake"}'
check www.janwilmake.com   # 301, location: https://janwilmake.com/
ac move --json '{"kind":"domain","name":"www.yaptabber.com","from":"wilmake","to":"wilmake","app":"yaptabber","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.yaptabber.com","from":"wilmake","to":"wilmake","app":"yaptabber"}'
check www.yaptabber.com   # 301, location: https://yaptabber.com/
ac move --json '{"kind":"domain","name":"www.wilmake.com","from":"wilmake","to":"wilmake","app":"site","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.wilmake.com","from":"wilmake","to":"wilmake","app":"site"}'
check www.wilmake.com   # 301, location: https://wilmake.com/
ac deleteApp --json '{"company":"wilmake","name":"www-janwilmake"}'
ac deleteApp --json '{"company":"wilmake","name":"www-yaptabber"}'
ac deleteApp --json '{"company":"wilmake","name":"www"}'
```

## yumscan

| www app | hostname | → app (main) | note |
|---|---|---|---|
| www | www.getyumscan.com | site (getyumscan.com) | www not live yet; main not live yet |

```sh
ac move --json '{"kind":"domain","name":"www.getyumscan.com","from":"yumscan","to":"yumscan","app":"site","dryRun":true}'
ac move --json '{"kind":"domain","name":"www.getyumscan.com","from":"yumscan","to":"yumscan","app":"site"}'
# not live yet: check www.getyumscan.com   # 301, location: https://getyumscan.com/
ac deleteApp --json '{"company":"yumscan","name":"www"}'
```

## After

- `listApps` per company: no app named `www` or `www-*` left.
- /dashboard: each site one entry (x and www.x together).
