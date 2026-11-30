// Child processes for the C7 acceptance tests: the host (`npm start`) and the CLI
// (`npm run cli -- …`) as process groups, health polling, process-group liveness (`kill(-pgid, 0)`
// every 50 ms, as kill.md prescribes) and a pseudo-terminal runner for the colour rules.
import { spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";
import { afterEach } from "vitest";
import { run, type RunResult } from "../proc.js";
import { REPO_ROOT } from "../repo.js";
import { C7_ENTRY, npmScript } from "./entries.js";
import { sleep } from "./harness.js";

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

export interface Exit {
  code: number | null;
  signal: string | null;
}

export interface Child {
  /** Process-group leader (npm). */
  pid: number;
  stdout(): string;
  stderr(): string;
  exited: Promise<Exit>;
  killGroup(signal: NodeJS.Signals): void;
  kill(signal: NodeJS.Signals): void;
  /** pids of every process below the leader (the leader excluded). */
  descendants(): number[];
  /** `descendants()` that are node processes: the service or CLI itself. */
  nodePids(): number[];
}

const children: Child[] = [];
afterEach(() => {
  for (const c of children.splice(0)) c.killGroup("SIGKILL");
});

/** `ps` table as `[pid, ppid, command]` rows. */
function psTable(): Array<[number, number, string]> {
  const r = run("ps", ["-axo", "pid=,ppid=,command="]);
  return r.stdout
    .split("\n")
    .map((line) => {
      const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
      return m ? [Number(m[1]), Number(m[2]), m[3] as string] : null;
    })
    .filter((row): row is [number, number, string] => row !== null);
}

export function descendantsOf(pid: number): number[] {
  // The `ps` probe itself is a child of this process and is not part of any tree it measures.
  const table = psTable().filter(([, , command]) => !/^ps\s/.test(command));
  const out: number[] = [];
  const queue = [pid];
  while (queue.length > 0) {
    const current = queue.shift() as number;
    for (const [child, parent] of table) {
      if (parent === current && !out.includes(child) && child !== pid) {
        out.push(child);
        queue.push(child);
      }
    }
  }
  return out;
}

/** Spawns a command as the leader of a new process group, capturing stdout and stderr. */
export function spawnGroup(cmd: string, args: readonly string[], opts: { cwd?: string; env: Record<string, string> }): Child {
  const child = spawn(cmd, args, { cwd: opts.cwd ?? REPO_ROOT, env: opts.env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (d: string) => {
    stdout += d;
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (d: string) => {
    stderr += d;
  });
  const exited = new Promise<Exit>((resolve) => child.on("close", (code, signal) => resolve({ code, signal })));
  const pid = child.pid ?? -1;
  const handle: Child = {
    pid,
    stdout: () => stdout,
    stderr: () => stderr,
    exited,
    killGroup: (signal) => {
      try {
        process.kill(-pid, signal);
      } catch {
        // the group is already gone
      }
    },
    kill: (signal) => {
      try {
        child.kill(signal);
      } catch {
        // already gone
      }
    },
    descendants: () => descendantsOf(pid),
    nodePids: () => {
      const table = psTable();
      return handle.descendants().filter((p) => /\bnode\b/.test(table.find(([id]) => id === p)?.[2] ?? ""));
    },
  };
  children.push(handle);
  return handle;
}

// ---------- the host process ----------

export interface HostProcess {
  child: Child;
  baseUrl: string;
  port: number;
  stdout(): string;
  stderr(): string;
  exited: Promise<Exit>;
  /** SIGTERM to the service processes only (not npm), so their exit code is what npm reports. */
  sigtermService(): void;
  stop(): Promise<Exit>;
}

/** `GET /healthz` status of `baseUrl`, or null when nothing is listening. */
export function healthStatus(baseUrl: string): Promise<number | null> {
  return new Promise((resolve) => {
    const url = new URL(baseUrl);
    const req = http.request({ host: url.hostname, port: url.port || 80, method: "GET", path: "/healthz", timeout: 2_000 }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? null));
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", () => resolve(null));
    req.end();
  });
}

/** Starts `npm start` (the composition root `src/main.ts`) on a loopback port and waits for `/healthz` 200. */
export async function startHostProcess(
  env: Record<string, string>,
  opts: { cwd?: string; waitHealthy?: boolean; timeoutMs?: number } = {},
): Promise<HostProcess> {
  npmScript("start", [C7_ENTRY.hostMain]);
  const port = Number(env.CIMEDIC_API_PORT ?? (await freePort()));
  const child = spawnGroup("npm", ["--silent", "start"], { cwd: opts.cwd, env: { ...env, CIMEDIC_API_PORT: String(port), npm_config_update_notifier: "false" } });
  const baseUrl = `http://127.0.0.1:${port}`;
  const host: HostProcess = {
    child,
    baseUrl,
    port,
    stdout: child.stdout,
    stderr: child.stderr,
    exited: child.exited,
    sigtermService: () => {
      for (const pid of child.nodePids()) {
        try {
          process.kill(pid, "SIGTERM");
        } catch {
          // already gone
        }
      }
    },
    stop: async () => {
      child.killGroup("SIGKILL");
      return child.exited;
    },
  };
  if (opts.waitHealthy !== false) {
    const end = Date.now() + (opts.timeoutMs ?? 60_000);
    for (;;) {
      if ((await healthStatus(baseUrl)) === 200) return host;
      const early = await Promise.race([child.exited, sleep(200).then(() => null)]);
      if (early) throw new Error(`host exited before /healthz answered 200 (${early.code ?? early.signal}): ${child.stderr().slice(0, 600)}`);
      if (Date.now() > end) throw new Error(`host did not answer /healthz within ${opts.timeoutMs ?? 60_000} ms: ${child.stderr().slice(0, 600)}`);
    }
  }
  return host;
}

/** Resolves once nothing listens on `baseUrl` any more (connection refused). */
export async function waitNothingListening(baseUrl: string, timeoutMs: number): Promise<void> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    if ((await healthStatus(baseUrl)) === null) return;
    if (Date.now() > end) throw new Error(`something still listens on ${baseUrl} after ${timeoutMs} ms`);
    await sleep(50);
  }
}

// ---------- process-group liveness (kill.md) ----------

export function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Samples `kill(-pgid, 0)` every 50 ms; true once the group no longer exists. */
export async function waitGroupGone(pgid: number, timeoutMs: number): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (groupAlive(pgid)) {
    if (Date.now() > end) return false;
    await sleep(50);
  }
  return true;
}

/** Milliseconds until the group disappears, sampling every 50 ms; null when it outlives `timeoutMs`. */
export async function timeUntilGroupGone(pgid: number, timeoutMs: number): Promise<number | null> {
  const started = Date.now();
  return (await waitGroupGone(pgid, timeoutMs)) ? Date.now() - started : null;
}

// ---------- stand-ins between the CLI and the API ----------

export interface ProxiedRequest {
  method: string;
  path: string;
  idempotencyKey: string | null;
}

function parseHead(text: string): ProxiedRequest | null {
  const end = text.indexOf("\r\n\r\n");
  if (end < 0) return null;
  const lines = text.slice(0, end).split("\r\n");
  const first = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\S+)\s+HTTP\/[\d.]+$/i.exec(lines[0] ?? "");
  if (!first) return null;
  const key = lines.slice(1).find((l) => /^idempotency-key\s*:/i.test(l));
  return { method: first[1] as string, path: first[2] as string, idempotencyKey: key ? key.slice(key.indexOf(":") + 1).trim() : null };
}

function responseComplete(buf: Buffer): boolean {
  const end = buf.indexOf("\r\n\r\n");
  if (end < 0) return false;
  const headers = buf.slice(0, end).toString("latin1");
  const m = /content-length\s*:\s*(\d+)/i.exec(headers);
  if (m) return buf.length >= end + 4 + Number(m[1]);
  if (/transfer-encoding\s*:\s*chunked/i.test(headers)) return buf.length >= end + 9 && buf.subarray(-5).toString("latin1") === "0\r\n\r\n";
  return false;
}

export interface StandIn {
  url: string;
  requests(): ProxiedRequest[];
  close(): Promise<void>;
}

/**
 * A TCP stand-in between the CLI and the API. It forwards everything and records request heads;
 * the first request that matches `match` is answered by the server as usual, but the stand-in
 * closes the client's socket once the server's answer is complete, without forwarding it
 * (C7-CLI-02b [retry]: 「客户端网络替身让第一次 POST 在服务端提交后断开」).
 */
export function dropFirstResponseStandIn(target: string, match: (req: ProxiedRequest) => boolean): Promise<StandIn> {
  const upstream = new URL(target);
  const requests: ProxiedRequest[] = [];
  let dropped = false;
  const server = net.createServer((client) => {
    const up = net.connect({ host: upstream.hostname, port: Number(upstream.port || 80) });
    let head = "";
    let response = Buffer.alloc(0);
    let dropThis = false;
    let decided = false;
    client.on("data", (d: Buffer) => {
      up.write(d);
      if (decided) return;
      head += d.toString("utf8");
      const parsed = parseHead(head);
      if (!parsed) return;
      decided = true;
      requests.push(parsed);
      dropThis = !dropped && match(parsed);
      dropped = dropped || dropThis;
    });
    up.on("data", (d: Buffer) => {
      if (!dropThis) {
        client.write(d);
        return;
      }
      response = Buffer.concat([response, d]);
      if (responseComplete(response)) {
        up.end();
        client.destroy();
      }
    });
    up.on("end", () => client.end());
    up.on("error", () => client.destroy());
    client.on("error", () => up.destroy());
    client.on("close", () => up.destroy());
  });
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as net.AddressInfo).port;
      resolve({
        url: `http://127.0.0.1:${port}`,
        requests: () => requests.slice(),
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

/**
 * An HTTP stand-in that forwards each request to `target` and may rewrite the JSON response
 * (C7-TRC-03a [lying-server]: a server that returns tampered events but claims `chain.ok`).
 */
export function rewritingStandIn(
  target: string,
  rewrite: (req: ProxiedRequest, status: number, body: unknown) => { status: number; body: unknown },
): Promise<StandIn> {
  const upstream = new URL(target);
  const requests: ProxiedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const headers: Record<string, string | string[]> = { ...req.headers };
      delete headers.host;
      const proxied = http.request({ host: upstream.hostname, port: upstream.port || 80, method: req.method, path: req.url, headers }, (up) => {
        const parts: Buffer[] = [];
        up.on("data", (c: Buffer) => parts.push(c));
        up.on("end", () => {
          const raw = Buffer.concat(parts).toString("utf8");
          requests.push({ method: req.method ?? "GET", path: req.url ?? "/", idempotencyKey: (req.headers["idempotency-key"] as string | undefined) ?? null });
          let status = up.statusCode ?? 502;
          let out = raw;
          try {
            const altered = rewrite({ method: req.method ?? "GET", path: req.url ?? "/", idempotencyKey: null }, status, raw ? JSON.parse(raw) : undefined);
            status = altered.status;
            out = JSON.stringify(altered.body);
          } catch {
            // not JSON: pass through
          }
          const outHeaders: Record<string, string> = { "content-type": String(up.headers["content-type"] ?? "application/json") };
          const requestId = up.headers["x-request-id"];
          if (typeof requestId === "string") outHeaders["x-request-id"] = requestId;
          res.writeHead(status, outHeaders);
          res.end(out);
        });
      });
      proxied.on("error", () => {
        res.writeHead(502);
        res.end();
      });
      if (body.length > 0) proxied.write(body);
      proxied.end();
    });
  });
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as net.AddressInfo).port;
      resolve({
        url: `http://127.0.0.1:${port}`,
        requests: () => requests.slice(),
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

export interface RecordedRequest {
  method: string;
  path: string;
  idempotencyKey: string | null;
  /** Parsed JSON body, the raw text, or null when there was no body. */
  body: unknown;
  raw: string;
}

/**
 * The recording proxy layer of the intake spec (「一个记录请求体的代理层」). Without `target` it
 * only records and answers 503 `not_ready`, so a case can assert 「没有请求」; with `target` every
 * request is forwarded to the API and its body is kept.
 */
export async function recordingStandIn(options: { target?: string } = {}): Promise<{ url: string; requests(): RecordedRequest[]; close(): Promise<void> }> {
  const requests: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: unknown = raw;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        body = raw;
      }
      requests.push({ method: req.method ?? "GET", path: req.url ?? "/", idempotencyKey: (req.headers["idempotency-key"] as string | undefined) ?? null, body, raw });
      if (!options.target) {
        const requestId = "r_01JD0000000000000000000000S0";
        res.writeHead(503, { "content-type": "application/json", "x-request-id": requestId });
        res.end(JSON.stringify({ error: { code: "not_ready", message: "not ready", request_id: requestId } }));
        return;
      }
      const upstream = new URL(options.target);
      const headers: Record<string, string | string[]> = { ...req.headers };
      delete headers.host;
      const proxied = http.request({ host: upstream.hostname, port: upstream.port || 80, method: req.method, path: req.url, headers }, (up) => {
        const outHeaders: Record<string, string> = {};
        for (const [key, value] of Object.entries(up.headers)) if (value !== undefined) outHeaders[key] = Array.isArray(value) ? value.join(", ") : value;
        res.writeHead(up.statusCode ?? 502, outHeaders);
        up.pipe(res);
      });
      proxied.on("error", () => {
        res.writeHead(502);
        res.end();
      });
      if (raw.length > 0) proxied.write(raw);
      proxied.end();
    });
  });
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as net.AddressInfo).port;
      resolve({ url: `http://127.0.0.1:${port}`, requests: () => requests.slice(), close: () => new Promise<void>((done) => server.close(() => done())) });
    });
  });
}

// ---------- pseudo-terminal (C7-CLI-03b, C7-CLI-04a) ----------

/** Options of `runInPty`; `raw` puts the pseudo-terminal in raw mode (no CR-LF translation, no echo). */
export interface PtyOptions {
  cwd?: string;
  env: Record<string, string>;
  timeoutMs?: number;
  raw?: boolean;
}

/**
 * Runs a command under a pseudo-terminal (BSD `script` on macOS, util-linux `script -qec`
 * elsewhere), so that the command sees a TTY on stdout.
 */
export function runInPty(cmd: string, args: readonly string[], opts: PtyOptions): RunResult {
  const command = opts.raw ? "sh" : cmd;
  const commandArgs = opts.raw ? ["-c", 'stty raw -echo && exec "$0" "$@"', cmd, ...args] : args;
  if (process.platform === "darwin") {
    return run("script", ["-q", "/dev/null", command, ...commandArgs], { cwd: opts.cwd, env: opts.env, timeoutMs: opts.timeoutMs ?? 600_000 });
  }
  const quoted = [command, ...commandArgs].map((a) => `'${a.replace(/'/g, "'\\''")}'`).join(" ");
  return run("script", ["-qec", quoted, "/dev/null"], { cwd: opts.cwd, env: opts.env, timeoutMs: opts.timeoutMs ?? 600_000 });
}
