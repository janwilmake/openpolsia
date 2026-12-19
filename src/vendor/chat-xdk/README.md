# X's Chat XDK (WebAssembly)

Files of npm `@xdevplatform/chat-xdk` 0.8.4 (MIT, https://github.com/xdevplatform/chat-xdk, built with npm provenance), unchanged: the engine (`pkg/`) without its JavaScript wrapper, which loads the file with Node's `fs` and keeps keys in Juicebox. Our wrapper is `src/capabilities/social/xchat-kit.ts`.

Kept here, not installed: these files handle the key that opens founders' X DMs, so a new version is a change someone reads. `scripts/xchat-test.ts` checks the SHA-256 of each:

| File | SHA-256 |
|---|---|
| `chat_xdk_wasm.js` | `c9a60189b38df070553b8416f107785738877ac40446848ad9d9a27fedf22f00` |
| `chat_xdk_wasm_bg.wasm` | `ff21af6234acff50455cda9e076ed24e9155536da12142351e3268bfa731f079` |
| `chat_xdk_wasm.d.ts` | `7450c267b10dff33e4c059f26ca2be4018094393ca3a995422d8dff664d78bbf` |

A new version: `npm pack @xdevplatform/chat-xdk@<version>`, copy the same files from `package/pkg/`, the licences from `package/`, change the version and the sums here, and run `node scripts/check.mjs social`.
