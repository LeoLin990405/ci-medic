// Child-process helpers: run a command, run until a condition, git in a scratch repo.
import { spawn, spawnSync } from "node:child_process";

export interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  /** True only when `timeoutMs` ended the child (not when it died by a signal for any other reason). */
  timedOut: boolean;
}

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  input?: string;
}

export function run(cmd: string, args: readonly string[], opts: RunOptions = {}): RunResult {
  const started = Date.now();
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    timeout: opts.timeoutMs ?? 120_000,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    ...(opts.input === undefined ? {} : { input: opts.input }),
  });
  return {
    code: r.status,
    signal: r.signal,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
    durationMs: Date.now() - started,
    timedOut: r.error?.code === "ETIMEDOUT",
  };
}

export interface RunAsyncOptions extends RunOptions {
  /** Called on every output chunk; returning true sends `killSignal` to the child. */
  until?: (stdout: string, stderr: string) => boolean;
  killSignal?: NodeJS.Signals;
  /** Delay between `until` matching and the kill, to collect trailing output. */
  graceMs?: number;
}

export function runAsync(cmd: string, args: readonly string[], opts: RunAsyncOptions = {}): Promise<RunResult> {
  const started = Date.now();
  return new Promise((resolvePromise) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env, stdio: "pipe" });
    let stdout = "";
    let stderr = "";
    let killing = false;
    let timedOut = false;
    const kill = (signal: NodeJS.Signals) => {
      if (killing) return;
      killing = true;
      setTimeout(() => child.kill(signal), opts.graceMs ?? 0);
    };
    const timer = setTimeout(() => {
      killing = true;
      timedOut = true;
      child.kill("SIGKILL");
    }, opts.timeoutMs ?? 120_000);
    const check = () => {
      if (opts.until && opts.until(stdout, stderr)) kill(opts.killSignal ?? "SIGTERM");
    };
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
      check();
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
      check();
    });
    if (opts.input !== undefined) child.stdin.end(opts.input);
    else child.stdin.end();
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolvePromise({ code, signal, stdout, stderr, durationMs: Date.now() - started, timedOut });
    });
  });
}

/** Runs git in `cwd` with a fixed synthetic identity; throws with stderr on failure. */
export function git(cwd: string, ...args: string[]): string {
  const r = run("git", ["-c", "user.name=c1-tester", "-c", "user.email=c1-tester@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd });
  if (r.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.trim()}`);
  return r.stdout.trim();
}

/** Runs a script with the current Node binary. */
export function node(script: string, args: readonly string[], opts: RunOptions = {}): RunResult {
  return run(process.execPath, [script, ...args], opts);
}

/** Splits output into JSON log lines, ignoring lines that are not JSON objects. */
export function jsonLines(text: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try {
      const v: unknown = JSON.parse(t);
      if (v && typeof v === "object" && !Array.isArray(v)) out.push(v as Record<string, unknown>);
    } catch {
      // not a JSON line
    }
  }
  return out;
}
