// What the code has and /mcp (and /claude/mcp) don't serve yet: the one list.
// The stores review what /mcp and /claude/mcp list, so those stay as they
// were (scripts/mcp-freeze-test.ts holds them to a snapshot) until a part is
// released. /mcp/latest (mcp-paths.ts) serves the code's whole list, these
// too; the stable edition (mcp-stable.ts) takes them away everywhere else:
// out of tools/list, and a call that uses one is refused as if it weren't
// there.
//
// Releasing one: delete its entry, then update the snapshot
// (OP_FREEZE_UPDATE=1 node scripts/check.mjs mcp-freeze) in the same PR,
// and have the stores' listings synced and reviewed where they need it.
//
// Keyed by the tool's name as tools/list has it. tool: the working tool
// behind it, when tool-surface.ts lists it under another name (moveToCompany
// is move). Top-level input properties only.

export interface Unreleased {
  /** The working tool, when it isn't the listed name (tool-surface.ts) */
  tool?: string;
  /** The whole tool */
  whole?: true;
  /** Its input properties not released yet */
  properties?: readonly string[];
  /** Values of an enum property not released yet (property -> values) */
  values?: Readonly<Record<string, readonly string[]>>;
}

export const UNRELEASED: Readonly<Record<string, Unreleased>> = {
  // An EU company on the owner's choice (research/eu-region.md)
  createCompany: { properties: ["region"] },
  // A whole company into another one, by a script (mcp-move-company.ts;
  // skills/start-my-business/move-company.md)
  moveToCompany: { tool: "move", values: { kind: ["company"] } }
};

/** Skill files not served at /mcp and /claude/mcp yet ("<skill>/<path>"):
 *  the recipes of what is above. No released file names them. */
export const UNRELEASED_SKILL_FILES: readonly string[] = ["start-my-business/move-company.md"];
