// C6 launcher-child: runs as process group B leader (detached: true).
// Blocks on gate pipe (fd 3) until launcher has fsync'd {worker,review}.pid and sent { go: true }.
// On EOF before go (e.g. launcher crashed before writing pid record), exits immediately without exec (R45a).
import { spawn } from "node:child_process";
import fs from "node:fs";

let gateBuf = "";
let launched = false;

function launchTarget(payload) {
  if (launched) return;
  launched = true;

  // Design D-11: build target child env strictly from explicit allowlisted payload.env (NEVER spread process.env)
  const childEnv = { ...(payload.env || {}) };
  delete childEnv.NODE_ENV;
  for (const key of Object.keys(childEnv)) {
    if (key.startsWith("CIMEDIC_TEST_")) {
      delete childEnv[key];
    }
  }

  let cmd = payload.command;
  let args = Array.isArray(payload.args) ? payload.args : [];

  if (payload.seatbeltPolicy && process.platform === "darwin") {
    args = ["-p", payload.seatbeltPolicy, cmd, ...args];
    cmd = "sandbox-exec";
  }

  // Note: detached is FALSE so target stays in our process group B (pgid = process.pid)
  const target = spawn(cmd, args, {
    cwd: payload.cwd,
    env: childEnv,
    stdio: ["ignore", "inherit", "inherit"],
    detached: false,
  });

  // Forward SIGTERM so well-behaved workers receive it; SIGKILL goes directly to -pgidB
  process.on("SIGTERM", () => {
    try {
      target.kill("SIGTERM");
    } catch {
      // ignore if already gone
    }
  });

  target.on("error", (err) => {
    process.stderr.write(`launcher-child spawn error: ${err.message}\n`);
    process.exit(127);
  });

  target.on("exit", (code, signal) => {
    if (signal) {
      // Propagate termination by signal cleanly
      try {
        process.kill(process.pid, signal);
      } catch {
        process.exit(128);
      }
      return;
    }
    process.exit(code ?? 0);
  });
}

const gateStream = fs.createReadStream("", { fd: 3, encoding: "utf8", autoClose: true });

gateStream.on("data", (chunk) => {
  gateBuf += chunk;
  const nl = gateBuf.indexOf("\n");
  if (nl !== -1) {
    const line = gateBuf.slice(0, nl);
    gateStream.destroy();
    try {
      const payload = JSON.parse(line);
      if (payload && payload.go === true && typeof payload.command === "string") {
        launchTarget(payload);
        return;
      }
    } catch {
      // malformed gate message -> fail closed
    }
    process.exit(125);
  }
});

gateStream.on("end", () => {
  if (!launched) {
    process.exit(125);
  }
});

gateStream.on("error", () => {
  if (!launched) {
    process.exit(125);
  }
});
