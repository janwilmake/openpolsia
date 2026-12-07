// The part of node:async_hooks that cards.ts uses (nodejs_compat; src has no Node types).
declare module "node:async_hooks" {
  export class AsyncLocalStorage<T> {
    run<R>(store: T, fn: () => R): R;
    getStore(): T | undefined;
  }
}
