// One filesystem lock and one isolated state root per test file, so parallel
// unit files never share the external quarantine path or a live run's state.
import { spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "vitest";

let held: string | null = null;
let seq = 0;
let stateRoot = "";

/**
 * The gate state root this file's tests use. The driver reads it from the
 * environment, so every subprocess these tests spawn inherits it too. Nothing
 * here touches the shared `/tmp/cimedic-gate` tree.
 */
export function gateStateRoot(): string {
  if (!stateRoot) {
    stateRoot = mkdtempSync(join(realpathSync(tmpdir()), "c1-unit-gate-"));
    process.env.CIMEDIC_GATE_STATE_ROOT = stateRoot;
  }
  return stateRoot;
}

/** Drop the whole isolated root, including any quarantine record it holds. */
export function clearGateState(): void {
  if (!stateRoot) return;
  rmSync(stateRoot, { recursive: true, force: true });
  mkdirSync(stateRoot, { recursive: true });
}

function lockPath(): string {
  const root = gateStateRoot();
  mkdirSync(root, { recursive: true });
  return join(root, "unit-external.lock");
}

function clearDead(path: string): void {
  try {
    const info = lstatSync(path);
    if (info.isSymbolicLink() || !info.isFile()) {
      unlinkSync(path);
      return;
    }
    const holder = Number(String(readFileSync(path, "utf8")).split(" ")[0]);
    if (!(holder > 0)) return;
    try {
      process.kill(holder, 0);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ESRCH") {
        try { unlinkSync(path); } catch { /* the owner released it */ }
      }
    }
  } catch { /* the lock disappeared while we looked */ }
}

function acquire(): void {
  const path = lockPath();
  const token = `${process.pid} ${++seq}\n`;
  const deadline = Date.now() + 110_000;
  while (Date.now() < deadline) {
    try {
      const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600);
      try { writeSync(fd, token); } finally { closeSync(fd); }
      held = token;
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw error;
      clearDead(path);
      spawnSync("/bin/sleep", ["0.05"]);
    }
  }
  throw new Error("external unit lock refused");
}

function release(): void {
  const token = held;
  held = null;
  if (!token) return;
  const path = lockPath();
  try {
    if (readFileSync(path, "utf8") === token) unlinkSync(path);
  } catch { /* already gone */ }
}

/** Hold the external state for each test in this file, then drop the whole root. */
export function serializeExternalGate(): void {
  gateStateRoot();
  beforeEach(() => { acquire(); }, 120_000);
  afterEach(() => {
    release();
    clearGateState();
  });
}
