// Acceptance-command stand-in (C7-INT-02a [tamper-during-run]): writes <signal>, waits until
// <go> exists (at most 30 s), then exits 1.
//   node hold-until.mjs <signal file> <go file>
import { existsSync, writeFileSync } from "node:fs";

const [signal, go] = [process.argv[2], process.argv[3]];
writeFileSync(signal, "started");
const started = Date.now();
const tick = () => {
  if (existsSync(go) || Date.now() - started > 30_000) process.exit(1);
  setTimeout(tick, 20);
};
tick();
