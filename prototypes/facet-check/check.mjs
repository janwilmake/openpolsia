// node prototypes/facet-check/check.mjs <base url>: what a facet can do.
const base = process.argv[2];
if (!base) throw new Error("usage: node check.mjs https://openpolsia-proto-facets.<sub>.workers.dev");
const run = Date.now().toString(36);
const out = {};
const get = async (path) => {
  const r = await fetch(base + path);
  const t = await r.text();
  try {
    return { status: r.status, body: JSON.parse(t) };
  } catch {
    return { status: r.status, body: t };
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

out.mem = [await get(`/c/App/m-${run}/mem`), await get(`/c/App/m-${run}/mem`)];
out.kv = await get(`/c/App/kv-${run}/kv`);
out.rpcApp = await get(`/c/App/rpc-${run}/rpc`);
out.rpcRoom = [await get(`/c/Room/r-${run}/rpc`), await get(`/c/Room/r-${run}/rpc`)];
out.room = await get(`/c/Room/r-${run}/x`);
out.alarmNative = await get(`/c/App/an-${run}/alarm-native`);
out.alarmForward = await get(`/c/App/af-${run}/alarm-forward`);
await sleep(6000);
out.alarmNativeFired = await get(`/c/App/an-${run}/fired`);
out.alarmForwardFired = await get(`/c/App/af-${run}/fired`);

async function ws(path, msgs) {
  return new Promise((resolve) => {
    const got = [];
    let socket;
    try {
      socket = new WebSocket(base.replace(/^http/, "ws") + path);
    } catch (e) {
      return resolve({ error: String(e) });
    }
    const t = setTimeout(() => {
      try { socket.close(); } catch {}
      resolve({ got, timeout: true });
    }, 8000);
    socket.addEventListener("open", () => msgs.forEach((m) => socket.send(m)));
    socket.addEventListener("message", (e) => {
      got.push(String(e.data));
      if (got.length === msgs.length) {
        clearTimeout(t);
        socket.close();
        resolve({ got });
      }
    });
    socket.addEventListener("error", (e) => {
      clearTimeout(t);
      resolve({ got, error: String(e?.message || e?.type || e) });
    });
  });
}
out.wsPlain = await ws(`/c/App/wp-${run}/ws-plain`, ["a", "b"]);
out.wsHibernation = await ws(`/c/App/wh-${run}/ws-hib`, ["a", "b"]);
// Hibernation: messages after the object was idle for a while
const late = await new Promise((resolve) => {
  const s = new WebSocket(base.replace(/^http/, "ws") + `/c/App/wl-${run}/ws-hib`);
  const got = [];
  s.addEventListener("open", async () => {
    s.send("first");
    await sleep(15000);
    s.send("after-15s");
  });
  s.addEventListener("message", (e) => {
    got.push(String(e.data));
    if (got.length === 2) {
      s.close();
      resolve({ got });
    }
  });
  s.addEventListener("error", (e) => resolve({ got, error: String(e?.message || e?.type || e) }));
  setTimeout(() => resolve({ got, timeout: true }), 25000);
});
out.wsHibernationIdle = late;
out.sockets = await get(`/c/App/wh-${run}/sockets`);
console.log(JSON.stringify(out, null, 2));
