// Review TAP v13 adapter (design §3.3 anti-corruption layer, C6-REV-05).
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compareBaseAndHeadTests, parseTapOutput } from "../../domain/tap-core.js";
import type { ParsedTestCase, TapParseOptions, TapParser } from "../../ports/tap-parser.js";

export { compareBaseAndHeadTests };

export const NODE_FILE_TAP_REPORTER_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "node-file-tap-reporter.mjs",
);

export function createTapParser(): TapParser {
  return {
    parse(output: string, exitCode: number, opts?: TapParseOptions) {
      return parseTapOutput(output, exitCode, opts);
    },
  };
}

export function computeIdsSha256(tests: readonly ParsedTestCase[]): string {
  const sorted = [...tests].sort((a, b) => {
    if (a.id !== b.id) return a.id < b.id ? -1 : 1;
    return a.status < b.status ? -1 : a.status > b.status ? 1 : 0;
  });
  const canonical = sorted.map((t) => `${t.id}\0${t.status}\n`).join("");
  return createHash("sha256").update(canonical).digest("hex");
}
