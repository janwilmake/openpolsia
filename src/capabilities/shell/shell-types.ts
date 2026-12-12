// What passes between the company's object and the shell's isolate
// (run-shell.ts, shell-worker.ts): no imports, both sides bundle it.

/** Where the company's files are in the shell */
export const ROOT = "/company";

/** One file of the tree, by its place in the list (its ref). No content:
 *  the shell asks for that when a command reads it. */
export interface ShellEntry {
  /** In the tree, without a leading "/" */
  path: string;
  /** Bytes (a base64 document's: at most 2 off until it is read) */
  size: number;
  mtime: number;
}

/** What the shell gets for one ref: its bytes, or why not */
export type ShellRead = { ref: number; bytes: Uint8Array } | { ref: number; error: string; /** Read no more: nothing of this command is saved */ stop?: boolean };
/** The company's object, for the shell: the contents of these files. The
 *  first is needed now, the others are read ahead. */
export type ShellReader = (refs: number[]) => Promise<ShellRead[]>;

/** A file that isn't as it was before the command. */
export interface ShellChange {
  path: string;
  /** The listed file that this is, when it was moved or changed in place
   *  (not when it was made anew, or copied) */
  was?: number;
  /** Its content: a listed file's, as it was, or new bytes */
  content: { ref: number } | { bytes: Uint8Array };
}

export interface ShellOutcome {
  stdout: string;
  stderr: string;
  exitCode: number;
  /** A limit ended the command: nothing is saved */
  stopped?: string;
  /** Files that are new, changed or elsewhere */
  changes: ShellChange[];
  /** Listed files that are no longer anywhere */
  gone: number[];
  /** Folders made that hold nothing (folders exist through their files) */
  emptyFolders: string[];
  /** Listed files whose content a command used */
  used: number[];
  /** Files that aren't UTF-8 text (`of`) whose letters a text command
   *  changed on the way into `path`. Not `kept`: in place of the file itself */
  garbled: { path: string; of: string; kept: boolean }[];
  /** Files a command couldn't read, with the reason */
  notRead: { path: string; reason: string }[];
}

export interface ShellInput {
  command: string;
  entries: ShellEntry[];
  /** Stops the command after this long (between its steps) */
  timeMs: number;
}
