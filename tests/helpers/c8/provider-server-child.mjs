import { register } from "node:module";
import { pathToFileURL } from "node:url";

await register(
  pathToFileURL(`${process.cwd()}/src/register-ts.mjs`).href,
  pathToFileURL(`${process.cwd()}/tests/helpers/c8/provider-server-child.mjs`).href,
);

const { countReply, httpError, isCountPath, providerReply, startRecordingServer } = await import(
  "../c5/recording-server.ts"
);
const scenario = process.argv[2];
if (!["08a", "08b", "08c"].includes(scenario)) process.exit(2);

const server = await startRecordingServer((req) => {
  const count = isCountPath(req.path);
  process.stdout.write(`REQ ${JSON.stringify({ kind: count ? "count" : "completion", count: req.nth.count, completion: req.nth.completion })}\n`);
  if (count) return countReply(1000);
  if (scenario === "08c" && req.nth.completion <= 2) {
    const tool = req.nth.completion === 1
      ? { name: "classify", input: { size: "small", reason: "Single off-by-one bug in src/cart.mjs." } }
      : { name: "dispatch", input: { objective: "Fix off-by-one loop bound in src/cart.mjs.", scope_globs: ["src/**"] } };
    return providerReply(req, { tool, usage: { input: 1000, output: 20 } });
  }
  return httpError(503);
});

process.stdout.write(`READY ${server.url}\n`);
process.on("SIGTERM", () => {
  void server.close().finally(() => process.exit(0));
});
process.on("SIGINT", () => {
  void server.close().finally(() => process.exit(0));
});
