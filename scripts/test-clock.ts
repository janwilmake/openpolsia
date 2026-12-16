// Imported first by tests of the waiting list: their "now" is at least an
// hour after WELCOME_FROM (waitlist.ts: accounts made before it get no
// welcome). fixed: exactly then, whenever the test runs.
import { WELCOME_FROM } from "../src/platform/waitlist";

const Real = Date;
export const realNow = () => Real.now();
export function setClock(fixed: boolean): void {
  const ahead = Real.parse(WELCOME_FROM) + 3600_000 - Real.now();
  const shift = fixed ? ahead : Math.max(0, ahead);
  globalThis.Date = class extends Real {
    constructor(...a: unknown[]) {
      super(...((a.length ? a : [Real.now() + shift]) as [number]));
    }
    static now() {
      return Real.now() + shift;
    }
  } as DateConstructor;
}
