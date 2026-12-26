// The one part of node:crypto we use (nodejs_compat): a hash without await.
declare module "node:crypto" {
  export function createHash(algorithm: "sha256"): { update(data: string): { digest(encoding: "hex"): string } };
}
