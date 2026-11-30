// Registers the repository's TypeScript resolution hook so that
// `node tests/eval/harness/main.ts` can import sibling modules that carry a `.js`
// suffix (the repository convention, see src/register-ts.mjs). Vitest resolves those
// suffixes itself and never loads this file.
import { register } from "node:module";

register("../../../src/register-ts.mjs", import.meta.url);
