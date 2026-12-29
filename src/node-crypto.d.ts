// The one part of node:crypto we use (nodejs_compat): a hash without await.
declare module "node:crypto" {
  interface Hash {
    update(data: string | Uint8Array): Hash;
    digest(encoding: "hex"): string;
    digest(): Uint8Array;
  }
  /** sha1: Git's own (a pack's checksum) */
  export function createHash(algorithm: "sha256" | "sha1"): Hash;
}
