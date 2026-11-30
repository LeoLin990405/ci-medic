// Registers the repository TS loader before C5 eval harness entrypoints load product code.
import { register } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
await register(
  pathToFileURL(resolve(repoRoot, "src/register-ts.mjs")).href,
  pathToFileURL(resolve(repoRoot, "src/cli-main.ts")).href,
);