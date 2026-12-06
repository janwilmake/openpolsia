// The part of node:zlib that tar.ts uses (nodejs_compat; src has no Node types).
declare module "node:zlib" {
  interface Gunzip {
    on(event: "data", listener: (chunk: Uint8Array) => void): this;
    on(event: "end", listener: () => void): this;
    on(event: "error", listener: (error: Error) => void): this;
    write(chunk: Uint8Array, callback: (error?: Error | null) => void): boolean;
    end(): this;
    destroy(): this;
  }
  export function createGunzip(): Gunzip;
}
