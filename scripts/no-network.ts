// For check sets that fake everything outside: a real connection (fetch, or
// Stripe's library, which uses node:https) is refused and noted, also when
// the code under test catches the error. The set's last check reads `reached`.
import net from "node:net";

export const reached: string[] = [];
net.Socket.prototype.connect = function (this: net.Socket, ...args: any[]) {
  const o = [args[0]].flat()[0];
  const host = String(o?.host ?? o?.servername ?? o?.path ?? o);
  reached.push(host);
  process.nextTick(() => this.destroy(new Error("no network in checks: " + host)));
  return this;
} as typeof net.Socket.prototype.connect;
