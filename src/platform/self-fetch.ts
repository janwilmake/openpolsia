// The worker's own fetch handler, callable from inside the worker (worker.ts
// registers it): a request to one of our own hosts (a company's site, its
// own domain) doesn't route back to this worker from a subrequest, so pages
// we serve are read by handing the request to the handler in-process, with
// the caller's own ExecutionContext (its exports serve the apps). Used by the
// ads' landing page check (ads-landing.ts). No imports: worker.ts sets it.
type Handler = (request: Request, env: any, ctx: ExecutionContext) => Promise<Response>;
let handler: Handler | null = null;

export function setSelfHandler(h: Handler): void {
  handler = h;
}

/** A fetcher that serves our own hosts in-process, or undefined before worker.ts registered the handler. */
export function selfFetch(env: unknown, ctx: ExecutionContext): ((request: Request) => Promise<Response>) | undefined {
  const h = handler;
  return h ? (request: Request) => h(request, env, ctx) : undefined;
}
