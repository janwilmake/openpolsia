// What the platform puts on a computer (SCRIPTS in computer-rules.ts, and
// look), as files in the folder given: node containers/computer/test/scripts.mjs <folder>
import { copyFileSync, mkdirSync } from "node:fs";
const to = process.argv[2];
mkdirSync(to, { recursive: true });
const from = new URL("../../../src/capabilities/computer/tools/", import.meta.url);
for (const [name, as] of Object.entries({ words: "words", hyperframes: "hyperframes", install: "install.sh", files: "files.txt", package: "package.json", "package-lock": "package-lock.json", look: "look.py" })) copyFileSync(new URL(`${name}.txt`, from), `${to}/${as}`);
