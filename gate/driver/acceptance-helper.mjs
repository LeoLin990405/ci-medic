// Fixed run-scoped helper. It is a child process with one ping operation.
// It does not see the Docker API, and a listen failure exits before any step.
import { spawn } from "node:child_process";
import { writeSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { fileURLToPath } from "node:url";

function replyFor(line) {
  let doc = {};
  try { doc = JSON.parse(line); } catch { doc = {}; }
  const op = doc && typeof doc.op === "string" ? doc.op : "";
  if (op === "ping") return { ok: true, op: "ping" };
  return { ok: false };
}

function handleClient(client) {
  let buf = "";
  client.on("error", () => client.destroy());
  client.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl = buf.indexOf("\n");
    while (nl >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      client.write(`${JSON.stringify(replyFor(line))}\n`);
      nl = buf.indexOf("\n");
    }
  });
}

function serveChild(socketPath) {
  const server = createServer(handleClient);
  server.on("error", (err) => {
    try { writeSync(1, `error ${err?.code || "listen"}\n`); } catch { /* pipe closed */ }
    process.exit(1);
  });
  server.listen(socketPath, () => {
    try { writeSync(1, "ready\n"); } catch { /* pipe closed */ }
  });
}

function requestOnce(socketPath, body) {
  return new Promise((resolve, reject) => {
    const conn = createConnection(socketPath);
    let buf = "";
    conn.on("error", reject);
    conn.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      conn.end();
      try { resolve(JSON.parse(buf.slice(0, nl))); } catch (err) { reject(err); }
    });
    conn.on("connect", () => conn.write(`${JSON.stringify(body)}\n`));
  });
}

/** Spawn the helper and wait until it is listening, or until listen fails. */
export function serve(socketPath) {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--socket", socketPath], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  return new Promise((resolve) => {
    let settled = false;
    let stdoutEnded = false;
    let childExited = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const conclude = () => {
      if (settled) return;
      if (out.includes("ready\n")) {
        finish({
          ok: true,
          pid: child.pid,
          request: (body) => requestOnce(socketPath, body),
          close: () => new Promise((done) => {
            if (child.exitCode !== null || child.signalCode !== null) {
              done();
              return;
            }
            child.once("exit", () => done());
            child.kill("SIGTERM");
          }),
        });
        return;
      }
      const match = /^error \S+/m.exec(out);
      if (match) {
        finish({ ok: false, error: match[0], stderr: err });
        return;
      }
      // Exit can win the race before the listen line is read. Wait until stdout closes.
      if (stdoutEnded && childExited) finish({ ok: false, error: "error exit", stderr: err });
    };
    child.on("error", (error) => finish({ ok: false, error: `error ${error.code || "spawn"}`, stderr: err }));
    child.stdout.on("data", (chunk) => {
      out += chunk.toString("utf8");
      conclude();
    });
    child.stdout.on("end", () => {
      stdoutEnded = true;
      conclude();
    });
    child.stderr.on("data", (chunk) => { err += chunk.toString("utf8"); });
    child.on("exit", () => {
      childExited = true;
      conclude();
    });
  });
}

const socketFlag = process.argv.indexOf("--socket");
if (socketFlag >= 0) serveChild(process.argv[socketFlag + 1] ?? "");
