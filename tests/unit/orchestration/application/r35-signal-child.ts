// R35-01 child: internal shutdown is already draining. The parent sends the same signal twice.
// A persistent listener must exit 130. Node's default action must not reap the second signal.
import { register } from "node:module";

const signal = process.argv[2] === "SIGINT" ? "SIGINT" : "SIGTERM";
const keepAlive = setInterval(() => undefined, 1_000);

await register(new URL("../../../../src/register-ts.mjs", import.meta.url).href, import.meta.url);
const { serveUntilSignal } = await import("../../../../src/orchestration/application/host.js");

let releases = 0;
const code = await serveUntilSignal({
  nodeEnv: "test",
  signals: process,
  host: {
    closeClaims() {},
    tick() {},
    bindControlledShutdown(notify: () => void) {
      notify();
    },
    shutdown() {
      releases += 1;
      queueMicrotask(() => {
        process.stdout.write(`ready ${signal}\n`);
      });
      return new Promise(() => undefined);
    },
  },
});
process.stdout.write(`${JSON.stringify({ code, releases })}\n`);
clearInterval(keepAlive);
process.exit(code);
