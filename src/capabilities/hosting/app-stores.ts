// The sandbox of an app's KV namespaces and D1 databases. Their objects run
// OpenPolsia's code only (KV_CLASS and D1_CLASS of the app's runtime), so
// they don't load the app: a cold one starts without reading and compiling
// its bundle, has none of its secrets and no network, and goes on through a
// deploy. Its AppHost (app-host.ts start) makes it from the request's spec.
//
// The object, its name and its storage are what they were in the app's own
// sandbox, and the class is the same code of the same runtime (or of one that
// has it unchanged: STORE_RUNTIME): the two can take turns. The app's sandbox still runs these objects for an app script
// (it runs in the object) and for a runtime this platform doesn't know.
// Queues run in the app's sandbox always: they call its queue handler.
import { APP_COMPAT_DATE, APP_OBJECT_LIMITS, type HostSpec, type SandboxCode, type Tier } from "./app-serve";
import { D1_CLASS, KV_CLASS, WRAPPER_MODULE, syncHash } from "./runtime-api";
import { runtimeOf } from "./app-timing";
import { RUNTIMES, sandboxShapeParts } from "./runtimes/index";

/** Runtimes whose stores run as another's: the same KV_CLASS and D1_CLASS,
 *  and a fix in what OpenPolsia does with the object: a company move copies
 *  a store with large rows without running out of memory (r45), and checks
 *  the copy without reading every value again (r46: at 1 GB that took more
 *  CPU time than one request may have). Nothing else differs from r44. Only while that is so (app-stores-workerd-test). */
export const STORE_RUNTIME: Record<string, string> = { r44: "r46", r45: "r46" };

/** The app's entry, for the wrapper's import: nothing */
const ENTRY = "index.js";
const built = new Map<string, { code: SandboxCode; shape: string }>();

/** The sandbox for this object, or null: the app's own. The id has all that
 *  shapes the code and what its env says of the app, nothing of a version. */
export function storeSandbox(spec: HostSpec): { id: string; code: SandboxCode; shape: string } | null {
  if (spec.cls !== KV_CLASS && spec.cls !== D1_CLASS) return null;
  const pinned = runtimeOf(spec.loaderId);
  const runtime = STORE_RUNTIME[pinned] ?? pinned;
  if (!Object.hasOwn(RUNTIMES.builds, runtime) || RUNTIMES.insecure[runtime]) return null;
  const classes = [KV_CLASS, D1_CLASS].filter((c) => spec.classes.includes(c));
  const key = [runtime, spec.tier, ...classes].join(":");
  let b = built.get(key);
  if (!b) {
    const code = storeCode(runtime, spec.tier, classes);
    b = { code, shape: syncHash(sandboxShapeParts(code)) };
    built.set(key, b);
  }
  const cpu = spec.cpuMs ? `:cpu${spec.cpuMs}` : "";
  return { id: [spec.companyId, spec.app, spec.env, "stores", spec.key, spec.incarnation, spec.tier, runtime, b.shape].join(":") + cpu, ...b };
}

function storeCode(runtime: string, tier: Tier, classes: string[]): SandboxCode {
  const { soft, hard } = APP_OBJECT_LIMITS[tier];
  const wrapper = RUNTIMES.builds[runtime].wrapperSource({ soft, hard, classes, appClass: true, entry: ENTRY });
  return { compatibilityDate: APP_COMPAT_DATE, mainModule: WRAPPER_MODULE, modules: { [WRAPPER_MODULE]: { js: wrapper }, [ENTRY]: { js: "export {};" } }, env: {} };
}
