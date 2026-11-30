// Acceptance-command stand-in: starts a child, then hangs until the process group is killed
// (C7-INT-02a [timeout]).
import { spawn } from "node:child_process";

spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
process.stdout.write("hanging\n");
setInterval(() => {}, 1000);
