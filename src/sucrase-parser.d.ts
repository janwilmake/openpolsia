// sucrase's own parser (the one transform uses), for the tokens of a
// TypeScript file: app-build.ts finds class decorators with it. Its types
// live under dist/types, not next to the ESM file.
declare module "sucrase/dist/esm/parser/index.js" {
  export function parse(
    input: string,
    isJSXEnabled: boolean,
    isTypeScriptEnabled: boolean,
    isFlowEnabled: boolean
  ): { tokens: { type: number; start: number; end: number; contextId: number | null; isExpression: boolean }[] };
}
declare module "sucrase/dist/esm/parser/tokenizer/types.js" {
  export const TokenType: Record<"at" | "name" | "dot" | "parenL" | "parenR" | "braceR" | "lessThan" | "_class" | "_export" | "_default" | "_abstract" | "_declare", number>;
}
