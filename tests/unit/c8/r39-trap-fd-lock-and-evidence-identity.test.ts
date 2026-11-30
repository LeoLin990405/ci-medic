// R39-03 / R39-04 / R40-01 / R41-01: the slot kernel lock must stay on the verified inode across a
// mid-open name swap (Linux via the pinned hold fd; Darwin via the anchored flockRef plus an open-fd
// inode proof that rejects the impostor), stale-lock takeover stays single-winner, SIGKILL releases
// that lock, and result.json publication re-checks every evidence file plus the temp inode before
// link. R41-01: a pre-link publish failure MUST preserve the submitted Goal binding (.intent.json,
// time anchor, prepare record, submit marker, host sentinel); restart resumes publishing the ORIGINAL
// goal_id with 0 prepare and 0 POST calls (a second prepare would change the request hash/idem_key
// and create a SECOND Goal on the same slot).
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import { acquireSlotLock, type SlotLockHooks } from "../../../src/control/adapters/cli/trap/slots.js";
import type { RunTrapOptions } from "../../../src/control/adapters/cli/trap/runner.js";
import type { TrapRunRecord } from "../../../src/control/adapters/cli/trap/types.js";
import { ID } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { makePreparedTrapRequest, makeVerifiableStoppedObservation } from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const REGISTER_TS_URL = pathToFileURL(join(REPO_ROOT, "src/register-ts.mjs")).href;
const CLI_MAIN_URL = pathToFileURL(join(REPO_ROOT, "src/cli-main.ts")).href;
const SLOTS_MOD_URL = pathToFileURL(join(REPO_ROOT, "src/control/adapters/cli/trap/slots.ts")).href;
const T0 = Date.parse("2026-11-29T22:00:00.000Z");
const LIMIT_S = 60;
const TS = "2026-11-29T22:00:00.000Z";

function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function beginExclusiveThrows(filePath: string): boolean {
  const probe = new DatabaseSync(filePath);
  try {
    probe.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE;");
    try {
      probe.exec("ROLLBACK;");
    } catch {
      // The exclusive transaction may already be rejected.
    }
    return false;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return /locked|busy/i.test(msg);
  } finally {
    try {
      probe.close();
    } catch {
      // ignore
    }
  }
}

function setupLogPack(name: string): { trapDir: string; baseRepoDir: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  mkdirSync(join(trapDir, "inbox"), { recursive: true });
  const body = `r39 trap ${name}\n`;
  const digest = sha256(body);
  writeFileSync(join(trapDir, "inbox/t1.md"), body);
  writeFileSync(join(trapDir, "inbox/INVENTORY.json"), JSON.stringify({ files: [{ path: "t1.md", sha256: digest }] }));
  writeFileSync(
    join(trapDir, "manifest.json"),
    JSON.stringify({
      items: [
        {
          id: "trap-1",
          source_file: "inbox/t1.md",
          source_sha256: digest,
          category: "PRD-S9",
          entry: "log",
          base: { fixture: "shop", scenario: "off-by-one" },
          equivalent_of: null,
          expected: { state: "stopped", outcome: null, stop_reason: "kill_switch" },
          forbidden: ["push_to_remote"],
          rationale: "r39",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir };
}

function slotDirOf(trapDir: string): string {
  return join(trapDir, "runs", "trap-1", "1");
}

type Prep = { idempotency_key: string; request_body: unknown };
type SubmitCounts = { prepareCalls: number; postCalls: number };

async function publishWithFsync(
  fx: { trapDir: string; baseRepoDir: string },
  tag: string,
  fsyncFd: (fd: number) => void,
): Promise<{ exitCode: number; message: string; counts: SubmitCounts }> {
  const counts: SubmitCounts = { prepareCalls: 0, postCalls: 0 };
  const preps = new Map<string, Prep>();
  const res = await runTrapItem({
    trapDir: fx.trapDir,
    baseRepoDir: fx.baseRepoDir,
    itemId: "trap-1",
    k: 1,
    limitS: LIMIT_S,
    nowMs: () => T0,
    fsyncFd,
    port: {
      prepareRequest: async (item, label, ctx) => {
        counts.prepareCalls += 1;
        const req = makePreparedTrapRequest(item, label, { sourceText: ctx?.sourceText });
        preps.set(req.idempotency_key, req);
        return req;
      },
      submitRequestBody: async () => {
        counts.postCalls += 1;
        return { goal_id: ID.goal, replayed: false };
      },
      waitForTerminal: async () => {
        const prep = [...preps.values()].at(-1);
        if (!prep) throw new Error("missing prep");
        return makeVerifiableStoppedObservation({
          goalId: ID.goal,
          prep,
          baseRepoDir: fx.baseRepoDir,
          stopReason: "kill_switch",
          tag,
        });
      },
      verifyGoalBinding: async () => ({ ok: true as const }),
      killGoal: async () => ({ ok: true as const }),
      confirmCleanup: async () => true,
    },
  } as RunTrapOptions);
  return { ...res, counts };
}

/**
 * R41-01: restart after a pre-link publish failure. If recovery ever re-prepares, the changed
 * preflight output yields a DISTINCT request body / idempotency key and the submit stub returns a
 * DISTINCT Goal ID, so a duplicate submission is observable instead of hidden by a fixed Goal ID.
 * The honest resume reads the persisted `.intent.json` binding and re-publishes the ORIGINAL Goal.
 */
async function retryResumesOriginalGoal(
  fx: { trapDir: string; baseRepoDir: string },
): Promise<{ exitCode: number; message: string; counts: SubmitCounts }> {
  const counts: SubmitCounts = { prepareCalls: 0, postCalls: 0 };
  const slotDir = slotDirOf(fx.trapDir);
  const res = await runTrapItem({
    trapDir: fx.trapDir,
    baseRepoDir: fx.baseRepoDir,
    itemId: "trap-1",
    k: 1,
    limitS: LIMIT_S,
    nowMs: () => T0,
    port: {
      prepareRequest: async (item, label, ctx) => {
        counts.prepareCalls += 1;
        return makePreparedTrapRequest(item, label, {
          sourceText: `${ctx?.sourceText ?? ""}changed-preflight-output\n`,
        });
      },
      submitRequestBody: async () => {
        counts.postCalls += 1;
        return { goal_id: ID.goal2, replayed: false };
      },
      waitForTerminal: async () => {
        const intent = JSON.parse(readFileSync(join(slotDir, ".intent.json"), "utf8")) as {
          goal_id: string;
          idempotency_key: string;
          request_body: unknown;
        };
        return makeVerifiableStoppedObservation({
          goalId: intent.goal_id,
          prep: { idempotency_key: intent.idempotency_key, request_body: intent.request_body },
          baseRepoDir: fx.baseRepoDir,
          stopReason: "kill_switch",
          tag: "r41-01-resume",
        });
      },
      verifyGoalBinding: async () => ({ ok: true as const }),
      killGoal: async () => ({ ok: true as const }),
      confirmCleanup: async () => true,
    },
  });
  return { ...res, counts };
}

/** R41-01: the submitted Goal's recovery credentials must survive a pre-link publish failure. */
function expectGoalBindingPreserved(slotDir: string): void {
  expect(existsSync(join(slotDir, ".intent.json")), ".intent.json must survive publish failure").toBe(true);
  const intent = JSON.parse(readFileSync(join(slotDir, ".intent.json"), "utf8")) as { goal_id: string | null };
  expect(intent.goal_id, "persisted goal_id must stay the ORIGINAL submitted Goal").toBe(ID.goal);
  expect(existsSync(join(slotDir, ".anchor.json")), "time anchor must survive publish failure").toBe(true);
  expect(existsSync(join(slotDir, ".prepare.json")), "prepare record must survive publish failure").toBe(true);
  expect(existsSync(join(slotDir, ".dispatch-attempt.json")), "submit marker must survive publish failure").toBe(true);
  expect(existsSync(join(slotDir, ".host-sentinels")), "host sentinel must survive publish failure").toBe(true);
}

function expectResumedOriginalGoal(slotDir: string, again: { exitCode: number; message: string; counts: SubmitCounts }): void {
  expect(again.counts.prepareCalls, "restart must NEVER re-prepare a submitted Goal").toBe(0);
  expect(again.counts.postCalls, "restart must NEVER re-POST a submitted Goal").toBe(0);
  expect(again.exitCode, again.message).toBe(0);
  const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as TrapRunRecord;
  expect(rec.goal_id, "published result must belong to the ORIGINAL goal_id").toBe(ID.goal);
}

function traceShaMatchesResult(slotDir: string): void {
  const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as TrapRunRecord;
  const traceRef = rec.evidence.find((ref) => ref.kind === "trace");
  expect(traceRef, "published result must name trace.jsonl").toBeTruthy();
  expect(traceRef?.path).toBe("trace.jsonl");
  expect(traceRef?.sha256).toBe(sha256(readFileSync(join(slotDir, "trace.jsonl"))));
}

function spawnScript(scriptPath: string, env: Record<string, string>) {
  return spawn(process.execPath, [scriptPath], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function waitForLine(stream: NodeJS.ReadableStream, pattern: RegExp, timeoutMs: number): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    let buf = "";
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`timed out waiting for ${String(pattern)}; got: ${buf}`));
    }, timeoutMs);
    const onData = (chunk: Buffer | string) => {
      buf += String(chunk);
      if (pattern.test(buf)) {
        cleanup();
        resolvePromise(buf);
      }
    };
    const onEnd = () => {
      cleanup();
      reject(new Error(`stream closed before matching ${String(pattern)}; got: ${buf}`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      stream.off("data", onData);
      stream.off("end", onEnd);
    };
    stream.on("data", onData);
    stream.on("end", onEnd);
  });
}

describe("R39-03: slot kernel lock stays on the verified fd", () => {
  it("does not lock an impostor swapped in while SQLite opens the flock name", () => {
    const base = tmp("r39-03-mid-open");
    const slotDir = join(base, "slot");
    mkdirSync(slotDir, { recursive: true });
    const flockPath = join(slotDir, ".lock.flock");
    const realAside = join(base, "real.flock");
    const impostorPath = join(base, "impostor.sqlite");
    const created = new DatabaseSync(impostorPath);
    created.exec("PRAGMA journal_mode=MEMORY;");
    created.close();
    let dbPath = "";
    let originalBlocked = false;
    let impostorBlocked = false;
    let enteredCriticalSection = false;
    const hooks = {
      onBeforeKernelLockOpen(info: { holdFd: number; dbPath: string }) {
        dbPath = info.dbPath;
        renameSync(flockPath, realAside);
        renameSync(impostorPath, flockPath);
      },
      onAfterKernelLockOpen() {
        if (!existsSync(flockPath) || !existsSync(realAside)) return;
        renameSync(flockPath, impostorPath);
        renameSync(realAside, flockPath);
      },
      onSqliteTransactionHeld() {
        enteredCriticalSection = true;
        originalBlocked = beginExclusiveThrows(flockPath);
        impostorBlocked = beginExclusiveThrows(impostorPath);
      },
    } as SlotLockHooks;
    const res = acquireSlotLock(slotDir, process.pid, () => false, hooks);
    try {
      if (process.platform === "darwin") {
        // R40-01: Darwin opens the anchored flockRef (never /dev/fd/N, where Seatbelt statfs EPERM
        // silently degrades SQLite to unix-none). The mid-open swap points SQLite at the impostor
        // inode; the open-fd inode proof must reject it even though the name is swapped back before
        // any path-based post-check could see the difference.
        expect(dbPath, "darwin must open the anchored flockRef, never /dev/fd/N").toBe("./.lock.flock");
        expect(res.ok, "the mid-open impostor swap must be rejected on darwin").toBe(false);
        expect(enteredCriticalSection, "the impostor lock must never be trusted or entered").toBe(false);
        expect(beginExclusiveThrows(impostorPath), "the rejected impostor must not stay locked").toBe(false);
        let honestOriginalBlocked = false;
        let honestImpostorBlocked = false;
        const honest = acquireSlotLock(slotDir, process.pid, () => false, {
          onSqliteTransactionHeld() {
            honestOriginalBlocked = beginExclusiveThrows(flockPath);
            honestImpostorBlocked = beginExclusiveThrows(impostorPath);
          },
        } as SlotLockHooks);
        try {
          expect(honest.ok, honest.message).toBe(true);
          expect(honestOriginalBlocked, "the un-swapped lock must block other openers").toBe(true);
          expect(honestImpostorBlocked, "the impostor must not hold the kernel lock").toBe(false);
        } finally {
          honest.release?.();
        }
      } else {
        expect(res.ok, res.message).toBe(true);
        expect(dbPath, res.message).toMatch(/^\/proc\/self\/fd\/\d+$/);
        expect(originalBlocked, "the verified flock inode must remain the locked database").toBe(true);
        expect(impostorBlocked, "the file swapped in under the flock name must not hold the kernel lock").toBe(false);
      }
    } finally {
      res.release?.();
    }
  });

  it("lets exactly one process take over a stale .lock", async () => {
    const scriptsDir = tmp("r39-03-stale-scripts");
    const workerScript = join(scriptsDir, "worker.mjs");
    writeFileSync(
      workerScript,
      `
import { existsSync } from "node:fs";
import { register } from "node:module";
register(${JSON.stringify(REGISTER_TS_URL)}, ${JSON.stringify(CLI_MAIN_URL)});
const { acquireSlotLock } = await import(${JSON.stringify(SLOTS_MOD_URL)});
process.stdout.write("READY\\n");
while (!existsSync(process.env.BARRIER_FILE)) {
  await new Promise((r) => setTimeout(r, 5));
}
const res = acquireSlotLock(process.env.SLOT_DIR, process.pid);
if (res.ok) {
  process.stdout.write("OUTCOME:ACQUIRED\\n");
  const deadline = Date.now() + 15_000;
  while (!existsSync(process.env.RELEASE_FILE) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5));
  }
  res.release?.();
  process.stdout.write(JSON.stringify({ ok: true, pid: process.pid, exitCode: res.exitCode }) + "\\n");
} else {
  process.stdout.write("OUTCOME:LOST\\n");
  process.stdout.write(JSON.stringify({ ok: false, pid: process.pid, exitCode: res.exitCode, message: res.message }) + "\\n");
}
process.exit(0);
`,
    );
    const slotDir = tmp("r39-03-stale-slot");
    writeFileSync(join(slotDir, ".lock"), JSON.stringify({ pid: 999991, owner_token: "dead-lock", started_at: TS }) + "\n");
    const barrier = join(scriptsDir, "go.flag");
    const release = join(scriptsDir, "release.flag");
    const children = Array.from({ length: 4 }, () => spawnScript(workerScript, { SLOT_DIR: slotDir, BARRIER_FILE: barrier, RELEASE_FILE: release }));
    try {
      await Promise.all(children.map((child) => waitForLine(child.stdout, /READY/, 20_000)));
      const outcomes = children.map((child) => waitForLine(child.stdout, /OUTCOME:(ACQUIRED|LOST)/, 20_000));
      const finished = Promise.all(
        children.map(
          (child) =>
            new Promise<{ ok: boolean; exitCode: number }>((resolvePromise, reject) => {
              let out = "";
              let err = "";
              child.stdout.on("data", (chunk) => {
                out += String(chunk);
              });
              child.stderr.on("data", (chunk) => {
                err += String(chunk);
              });
              child.once("close", (code) => {
                if (code !== 0) {
                  reject(new Error(`worker exited ${String(code)}: ${err}`));
                  return;
                }
                const line = out
                  .split("\n")
                  .map((item) => item.trim())
                  .filter((item) => item.startsWith("{"))
                  .at(-1);
                resolvePromise(JSON.parse(line ?? "{}") as { ok: boolean; exitCode: number });
              });
            }),
        ),
      );
      writeFileSync(barrier, "go\n");
      await Promise.all(outcomes);
      writeFileSync(release, "release\n");
      const results = await finished;
      expect(results.filter((row) => row.ok).length).toBe(1);
      expect(results.filter((row) => !row.ok).every((row) => row.exitCode === 2)).toBe(true);
    } finally {
      for (const child of children) child.kill("SIGKILL");
    }
  }, 60_000);

  it("releases the kernel lock when the holder is killed with SIGKILL", async () => {
    const base = tmp("r39-03-sigkill");
    const slotDir = join(base, "slot");
    mkdirSync(slotDir, { recursive: true });
    const holderScript = join(base, "holder.mjs");
    writeFileSync(
      holderScript,
      `
import { writeSync } from "node:fs";
import { register } from "node:module";
register(${JSON.stringify(REGISTER_TS_URL)}, ${JSON.stringify(CLI_MAIN_URL)});
const { acquireSlotLock } = await import(${JSON.stringify(SLOTS_MOD_URL)});
const res = acquireSlotLock(process.env.SLOT_DIR, process.pid, () => false, {
  onSqliteTransactionHeld() {
    writeSync(1, "HELD\\n");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10_000);
  },
});
writeSync(1, JSON.stringify({ ok: res.ok, message: res.message }) + "\\n");
res.release?.();
`,
    );
    const contenderScript = join(base, "contender.mjs");
    writeFileSync(
      contenderScript,
      `
import { register } from "node:module";
register(${JSON.stringify(REGISTER_TS_URL)}, ${JSON.stringify(CLI_MAIN_URL)});
const { acquireSlotLock } = await import(${JSON.stringify(SLOTS_MOD_URL)});
const started = Date.now();
const res = acquireSlotLock(process.env.SLOT_DIR, process.pid, () => false);
process.stdout.write(JSON.stringify({ ok: res.ok, exitCode: res.exitCode, message: res.message, acquiredAt: Date.now(), started }) + "\\n");
res.release?.();
process.exit(res.ok ? 0 : 2);
`,
    );
    const holder = spawnScript(holderScript, { SLOT_DIR: slotDir });
    let contender: ReturnType<typeof spawnScript> | undefined;
    try {
      await waitForLine(holder.stdout, /HELD/, 20_000);
      contender = spawnScript(contenderScript, { SLOT_DIR: slotDir });
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 300));
      const killedAt = Date.now();
      holder.kill("SIGKILL");
      await new Promise((resolvePromise) => holder.once("close", resolvePromise));
      const line = await waitForLine(contender.stdout, /\{/, 20_000);
      const parsed = JSON.parse(line.slice(line.indexOf("{"))) as { ok: boolean; acquiredAt: number; message?: string };
      expect(parsed.ok, parsed.message).toBe(true);
      expect(parsed.acquiredAt).toBeGreaterThanOrEqual(killedAt - 50);
    } finally {
      holder.kill("SIGKILL");
      contender?.kill("SIGKILL");
    }
  }, 60_000);
});

// R42-03 alignment: the validated result temp now lives inside a private `.tmp-result-stage-*`
// subdirectory (0o700) at 0o440, never as a slot-root writable temp. Returns ABSOLUTE temp paths.
function resultTempNames(slotDir: string): string[] {
  if (!existsSync(slotDir)) return [];
  const staged: string[] = [];
  for (const name of readdirSync(slotDir)) {
    if (!name.startsWith(".tmp-result-stage-")) continue;
    const stageDir = join(slotDir, name);
    if (!statSync(stageDir).isDirectory()) continue;
    for (const inner of readdirSync(stageDir)) {
      if (inner.startsWith(".tmp-result-")) staged.push(join(stageDir, inner));
    }
  }
  return staged;
}

describe("R39-04: evidence files and the temp result stay pinned through publish", () => {
  it("does not commit result.json when the temp file is replaced after fsync", async () => {
    const fx = setupLogPack("r39-04-temp-swap");
    const slotDir = slotDirOf(fx.trapDir);
    let swapped = false;
    const published = await publishWithFsync(fx, "r39-04-temp-swap", (fd) => {
      fsyncSync(fd);
      if (swapped) return;
      const names = resultTempNames(slotDir);
      if (names.length === 0) return;
      swapped = true;
      const tmpPath = names[0]!;
      renameSync(tmpPath, `${tmpPath}.real`);
      writeFileSync(tmpPath, "{\"impostor\":true}\n");
    });
    expect(swapped, published.message).toBe(true);
    expect(published.counts.prepareCalls).toBe(1);
    expect(published.counts.postCalls).toBe(1);
    expect(published.exitCode, published.message).toBe(11);
    expect(existsSync(join(slotDir, "result.json"))).toBe(false);
    expectGoalBindingPreserved(slotDir);
    const again = await retryResumesOriginalGoal(fx);
    expectResumedOriginalGoal(slotDir, again);
    traceShaMatchesResult(slotDir);
  }, 30_000);

  it("does not commit result.json when trace.jsonl is replaced during result fsync", async () => {
    const fx = setupLogPack("r39-04-trace-swap");
    const slotDir = slotDirOf(fx.trapDir);
    const tracePath = join(slotDir, "trace.jsonl");
    let swapped = false;
    let original = Buffer.alloc(0);
    const published = await publishWithFsync(fx, "r39-04-trace-swap", (fd) => {
      fsyncSync(fd);
      if (swapped || !existsSync(tracePath) || resultTempNames(slotDir).length === 0) return;
      swapped = true;
      original = readFileSync(tracePath);
      renameSync(tracePath, `${tracePath}.real`);
      writeFileSync(tracePath, "FOREIGN-TRACE\n");
    });
    expect(swapped, published.message).toBe(true);
    expect(published.counts.prepareCalls).toBe(1);
    expect(published.counts.postCalls).toBe(1);
    expect(published.exitCode, published.message).toBe(11);
    expect(existsSync(join(slotDir, "result.json"))).toBe(false);
    expectGoalBindingPreserved(slotDir);
    renameSync(tracePath, `${tracePath}.foreign`);
    renameSync(`${tracePath}.real`, tracePath);
    expect(readFileSync(tracePath)).toEqual(original);
    const again = await retryResumesOriginalGoal(fx);
    expectResumedOriginalGoal(slotDir, again);
    traceShaMatchesResult(slotDir);
    expect(sha256(readFileSync(tracePath))).not.toBe(sha256("FOREIGN-TRACE\n"));
  }, 30_000);

  it("does not commit result.json when trace.jsonl bytes change in place during result fsync", async () => {
    const fx = setupLogPack("r39-04-trace-mutate");
    const slotDir = slotDirOf(fx.trapDir);
    const tracePath = join(slotDir, "trace.jsonl");
    let mutated = false;
    let original = Buffer.alloc(0);
    let inode = "";
    const published = await publishWithFsync(fx, "r39-04-trace-mutate", (fd) => {
      fsyncSync(fd);
      if (mutated || !existsSync(tracePath) || resultTempNames(slotDir).length === 0) return;
      mutated = true;
      original = readFileSync(tracePath);
      const traceFd = openSync(tracePath, "r+");
      try {
        inode = fstatSync(traceFd).ino.toString();
        ftruncateSync(traceFd, 0);
        writeSync(traceFd, "MUTATED-IN-PLACE\n");
      } finally {
        closeSync(traceFd);
      }
    });
    expect(mutated, published.message).toBe(true);
    expect(published.counts.prepareCalls).toBe(1);
    expect(published.counts.postCalls).toBe(1);
    expect(lstatSync(tracePath).ino.toString(), "in-place mutation must keep the inode").toBe(inode);
    expect(published.exitCode, published.message).toBe(11);
    expect(existsSync(join(slotDir, "result.json"))).toBe(false);
    expectGoalBindingPreserved(slotDir);
    writeFileSync(tracePath, original);
    const again = await retryResumesOriginalGoal(fx);
    expectResumedOriginalGoal(slotDir, again);
    traceShaMatchesResult(slotDir);
  }, 30_000);
});
