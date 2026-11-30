// Child used by the shutdown unit test. Prints ready only after the second-signal listener is armed
// and the event loop has turned, so SIGINT hits the listener instead of ending a pending await.
import { register } from "node:module";

const keepAlive = setInterval(() => undefined, 1_000);
process.on("SIGINT", () => undefined);

await register(new URL("../../../../src/register-ts.mjs", import.meta.url).href, import.meta.url);
const { beginShutdown } = await import("../../../../src/orchestration/application/shutdown.js");

let armed = false;
const pending = beginShutdown({
  runningCommands: ["c1"],
  stopClaiming() {},
  abortTurns() {},
  pause() {
    return new Promise<void>(() => undefined);
  },
  async waitTransactions() {
    return "done" as const;
  },
  releaseLeases() {},
  signals: process,
  onArmed() {
    armed = true;
  },
});
await new Promise<void>((resolve) => {
  setTimeout(resolve, 0);
});
if (!armed) {
  process.stderr.write("listener was not armed\n");
  process.exit(1);
}
process.stdout.write("ready\n");
const result = await pending;
process.stdout.write(`exit:${result.exitCode}\n`);
clearInterval(keepAlive);
setTimeout(() => {
  process.exit(result.exitCode);
}, 20);
