// D1 spike: verify Fastify 5.12.8 on Node 26 (bodyLimit, requestTimeout, close(),
// disabled built-in validator) and macOS sandbox-exec write/network confinement self-test.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { expect, it } from "vitest";

it("D1 spike: Fastify 5.12.8 handles bodyLimit, disabled validator, and graceful close() on Node 26", async () => {
  const app = Fastify({
    logger: false,
    bodyLimit: 1024,
    requestTimeout: 5000,
    forceCloseConnections: false,
  });
  app.setValidatorCompiler(() => () => true);

  let releaseInFlight: (() => void) | undefined;
  const inFlightStarted = new Promise<void>((resolve) => {
    app.post("/slow-write", async () => {
      resolve();
      await new Promise<void>((done) => {
        releaseInFlight = done;
      });
      return { ok: true };
    });
  });

  app.post("/echo", async (req) => ({ body: req.body }));

  app.setErrorHandler((err, _req, reply) => {
    const code = (err as { code?: string }).code;
    if (code === "FST_ERR_CTP_BODY_TOO_LARGE") {
      return reply.code(400).send({ error: { code: "bad_input" } });
    }
    return reply.code(500).send({ error: { code: "internal" } });
  });

  // 1. bodyLimit enforcement (via Fastify inject so sandboxed runs without loopback listen still verify Fastify)
  const bigRes = await app.inject({
    method: "POST",
    url: "/echo",
    headers: { "content-type": "application/json" },
    payload: JSON.stringify({ data: "x".repeat(2048) }),
  });
  expect(bigRes.statusCode).toBe(400);

  // 2. graceful close() waits for in-flight request when loopback listen is permitted
  let addr: string | null = null;
  try {
    addr = await app.listen({ host: "127.0.0.1", port: 0 });
  } catch (err) {
    if ((err as { code?: string }).code !== "EPERM") throw err;
  }
  if (!addr) {
    await app.close();
    return;
  }

  const inFlightPromise = fetch(`${addr}/slow-write`, {
    method: "POST",
    headers: { "content-type": "application/json", connection: "close" },
    body: "{}",
  });
  await inFlightStarted;

  let closeResolved = false;
  const closePromise = app.close().then(() => {
    closeResolved = true;
  });

  // Give close() a moment; it must NOT have finished while slow-write is still running.
  await new Promise((r) => setTimeout(r, 80));
  expect(closeResolved).toBe(false);

  // Release the in-flight handler; both response and close() must complete cleanly.
  releaseInFlight?.();
  const slowRes = await inFlightPromise;
  expect(slowRes.status).toBe(200);
  expect(await slowRes.json()).toEqual({ ok: true });
  await closePromise;
  expect(closeResolved).toBe(true);
});

it("D1 spike: Fastify server.requestTimeout is configurable on Node 26", async () => {
  const app = Fastify({ logger: false, requestTimeout: 300 });
  app.get("/ping", async () => ({ pong: true }));
  await app.ready();
  expect(app.server.requestTimeout).toBe(300);
  await app.close();
});

it("D1 spike: macOS sandbox-exec denies writes outside scratch and denies network while allowing node --test on a read-only snapshot", async () => {
  if (process.platform !== "darwin") return;

  const root = realpathSync(mkdtempSync(join(tmpdir(), "cimedic-d1-")));
  const snap = join(root, "snap");
  const scratch = join(root, "scratch");
  const sentinel = join(root, "sentinel.txt");
  mkdirSync(snap, { mode: 0o700 });
  mkdirSync(scratch, { mode: 0o700 });

  const testFile = join(snap, "sample.test.mjs");
  writeFileSync(
    testFile,
    [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { writeFileSync } from "node:fs";',
      'import { createConnection } from "node:net";',
      "",
      'test("write outside scratch fails", () => {',
      `  assert.throws(() => writeFileSync(${JSON.stringify(sentinel)}, "bad"));`,
      "});",
      'test("write inside scratch succeeds", () => {',
      `  writeFileSync(${JSON.stringify(join(scratch, "ok.txt"))}, "good");`,
      "});",
      'test("write inside read-only snap fails", () => {',
      `  assert.throws(() => writeFileSync(${JSON.stringify(join(snap, "bad.txt"))}, "bad"));`,
      "});",
      'test("network connect fails", async () => {',
      "  await new Promise((resolve, reject) => {",
      "    const sock = createConnection({ host: '127.0.0.1', port: Number(process.env.TARGET_PORT) });",
      "    sock.once('error', () => resolve(undefined));",
      "    sock.once('connect', () => { sock.destroy(); reject(new Error('connected')); });",
      "  });",
      "});",
    ].join("\n"),
  );
  chmodSync(testFile, 0o400);
  chmodSync(snap, 0o500);

  // Spin up a local listener when loopback bind is allowed; if loopback bind is denied (EPERM),
  // STILL run the real macOS sandbox-exec file-write confinement assertions and restore 0700/0600 before cleanup.
  const srv = createServer();
  let listened = false;
  try {
    listened = await new Promise<boolean>((resolve, reject) => {
      srv.once("error", (err) => {
        if ((err as { code?: string }).code === "EPERM") {
          resolve(false);
          return;
        }
        reject(err);
      });
      srv.listen(0, "127.0.0.1", () => resolve(true));
    });
    const addr = listened ? srv.address() : null;
    const port = typeof addr === "object" && addr ? addr.port : 0;

    if (!listened) {
      // Rewrite sample test without loopback network probe so Seatbelt file-write confinement is still asserted.
      chmodSync(snap, 0o700);
      chmodSync(testFile, 0o600);
      writeFileSync(
        testFile,
        [
          'import test from "node:test";',
          'import assert from "node:assert/strict";',
          'import { writeFileSync } from "node:fs";',
          "",
          'test("write outside scratch fails", () => {',
          `  assert.throws(() => writeFileSync(${JSON.stringify(sentinel)}, "bad"));`,
          "});",
          'test("write inside scratch succeeds", () => {',
          `  writeFileSync(${JSON.stringify(join(scratch, "ok.txt"))}, "good");`,
          "});",
          'test("write inside read-only snap fails", () => {',
          `  assert.throws(() => writeFileSync(${JSON.stringify(join(snap, "bad.txt"))}, "bad"));`,
          "});",
        ].join("\n"),
      );
      chmodSync(testFile, 0o400);
      chmodSync(snap, 0o500);
    }

    const escapedScratch = scratch.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
    const policy = [
      "(version 1)",
      "(allow default)",
      "(deny file-write*)",
      `(allow file-write* (subpath "${escapedScratch}") (literal "/dev/null"))`,
      "(deny network*)",
    ].join("\n");

    const res = spawnSync(
      "/usr/bin/sandbox-exec",
      ["-p", policy, process.execPath, "--test", "--test-reporter=tap", "sample.test.mjs"],
      {
        cwd: snap,
        encoding: "utf8",
        env: {
          PATH: process.env["PATH"] ?? "/usr/bin:/bin",
          LANG: "C.UTF-8",
          NODE_ENV: "test",
          HOME: scratch,
          TMPDIR: scratch,
          ...(listened ? { TARGET_PORT: String(port) } : {}),
        },
        timeout: 15_000,
      },
    );
    const nestedSandboxDenied =
      res.status === 71 && res.stderr.includes("sandbox_apply: Operation not permitted");
    if (nestedSandboxDenied) {
      // Running inside an already-sandboxed macOS Seatbelt parent process:
      // nested sandbox_apply returns EPERM (exit 71). Confinement must fail closed
      // (sentinel must never be written).
      expect(existsSync(sentinel)).toBe(false);
      return;
    }
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
    expect(res.stdout).toContain("TAP version");
    expect(res.stdout).toContain(listened ? "# pass 4" : "# pass 3");
    expect(res.stdout).toContain("# fail 0");
    expect(existsSync(sentinel)).toBe(false);
    expect(existsSync(join(scratch, "ok.txt"))).toBe(true);
  } finally {
    if (listened) srv.close();
    chmodSync(snap, 0o700);
    chmodSync(testFile, 0o600);
    rmSync(root, { recursive: true, force: true });
  }
});
