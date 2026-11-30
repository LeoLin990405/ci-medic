// A determined startup refusal must exit 78 with no delay. SIGTERM during the
// old 1500ms mask must not turn that refusal into exit 0. An unreachable
// database stays inside the 10s connect budget, and dispose cancels that wait.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { aHostEnv, aScript, someTokens } from "../../helpers/builders.js";
import { importOrFail } from "../../helpers/importOrFail.js";
import { REPO_ROOT, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const kids: ChildProcess[] = [];

afterEach(() => {
  for (const child of kids.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
});

interface ChildDone {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

interface Launched {
  child: ChildProcess;
  done: Promise<ChildDone>;
  stdout: () => string;
  stderr: () => string;
}

function hostEnv(dir: string, data: string): Record<string, string> {
  const script = join(dir, "script.json");
  writeFileSync(script, JSON.stringify(aScript()));
  return {
    ...aHostEnv(script, someTokens("r410")),
    CIMEDIC_DATA_DIR: data,
    CIMEDIC_HOST_ID: "r4-host",
    HOME: dir,
  };
}

function launch(env: Record<string, string>): Launched {
  let stdout = "";
  let stderr = "";
  const child = spawn(process.execPath, ["--experimental-strip-types", join(REPO_ROOT, "src/main.ts")], {
    cwd: REPO_ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  kids.push(child);
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const done = new Promise<ChildDone>((resolve) => {
    child.on("close", (code, signal) => {
      resolve({ code, signal, stdout, stderr });
    });
  });
  return { child, done, stdout: () => stdout, stderr: () => stderr };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(() => resolve(), ms);
  });
}

function waitExit(done: Promise<ChildDone>, ms: number): Promise<ChildDone | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    done.then((value) => {
      clearTimeout(timer);
      resolve(value);
    }, () => {
      clearTimeout(timer);
      resolve(undefined);
    });
  });
}

async function waitForConfig(launched: Launched): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < 8_000) {
    if (/"msg"\s*:\s*"config"/.test(launched.stdout())) return;
    if (launched.child.exitCode !== null || launched.child.signalCode !== null) break;
    await delay(20);
  }
  throw new Error(`config line missing\n${launched.stdout()}\n${launched.stderr()}`);
}

it("a determined startup refusal exits 78 before a late SIGTERM can turn it into 0", async () => {
  const dir = tmp("refuse");
  const data = join(dir, "data");
  mkdirSync(join(data, "blobs"), { recursive: true });
  chmodSync(join(data, "blobs"), 0o777);
  const launched = launch(hostEnv(dir, data));
  await waitForConfig(launched);
  const early = await waitExit(launched.done, 1_200);
  if (early === undefined) launched.child.kill("SIGTERM");
  const result = early ?? await launched.done;
  expect(result.code, result.stderr).toBe(78);
  expect(result.stderr).toContain("blobs directory permissions too wide");
}, 15_000);

it("an unreachable database stays inside the 10s connect budget and then exits 78", async () => {
  const dir = tmp("budget");
  const data = join(dir, "data");
  mkdirSync(data, { recursive: true });
  const launched = launch(hostEnv(dir, data));
  await waitForConfig(launched);
  const early = await waitExit(launched.done, 3_000);
  expect(early, early === undefined ? "still starting" : `code ${String(early.code)} ${early.stderr}`).toBeUndefined();
  const result = await waitExit(launched.done, 12_000);
  expect(result?.code, result?.stderr ?? "still starting").toBe(78);
  expect(result?.stderr).toContain("store unavailable");
}, 20_000);

it("SIGTERM during a refused connect exits 0", async () => {
  const dir = tmp("term");
  const data = join(dir, "data");
  mkdirSync(data, { recursive: true });
  const launched = launch(hostEnv(dir, data));
  await waitForConfig(launched);
  await delay(800);
  launched.child.kill("SIGTERM");
  const result = await launched.done;
  expect(result.code, result.stderr).toBe(0);
}, 15_000);

it("dispose aborts a refused connect without waiting out the budget", async () => {
  const dir = tmp("dispose");
  const data = join(dir, "data");
  mkdirSync(data, { recursive: true });
  const factory = await importOrFail<{
    create(kind: "postgres", config: Record<string, unknown>): { start(): Promise<void>; dispose(): Promise<void> };
  }>("src/infra/store/index.ts", "EventStoreFactory");
  const store = factory.create("postgres", {
    database_url: "postgres://app:budgetsecret@127.0.0.1:1/cimedic",
    tenant_id: "default",
    data_dir: data,
    host_id: "r4-host",
  });
  let settled: unknown = "pending";
  const pending = store.start().then(() => {
    settled = "ok";
  }, (error: unknown) => {
    settled = error;
  });
  await delay(200);
  expect(settled, settled instanceof Error ? settled.message : String(settled)).toBe("pending");
  await store.dispose();
  await pending;
  expect(settled).toMatchObject({ name: "Aborted" });
}, 5_000);
