// Execution test helpers, fakes, and C6 pause hooks — importable ONLY from tests/** (C1-ARCH-01 testing-only-from-tests).
import fs from "node:fs";
import path from "node:path";

export { createFakeProcessControl } from "./adapters/fakes/fake-process-control.js";
export type { FakeProcessControlController } from "./adapters/fakes/fake-process-control.js";
export { createFakeSandbox } from "./adapters/fakes/fake-sandbox.js";
export type { FakeSandboxController } from "./adapters/fakes/fake-sandbox.js";
export { createFakeVcs } from "./adapters/fakes/fake-vcs.js";
export type { FakeVcsController } from "./adapters/fakes/fake-vcs.js";
export { createFakeWorkerRunner } from "./adapters/fakes/fake-worker-runner.js";
export type { FakeWorkerBehavior, FakeWorkerRunnerController } from "./adapters/fakes/fake-worker-runner.js";

export const EXECUTION_PAUSE_POINTS = [
  "worker.after_started",
  "stop.after_read_records",
  "launcher.after_pid_record",
] as const;

export type ExecutionPausePoint = (typeof EXECUTION_PAUSE_POINTS)[number];

export interface PauseController {
  waitAt(point: string, timeoutMs?: number): Promise<boolean>;
  release(point: string): void;
  isReached(point: string): boolean;
}

/** File-based test pause protocol matching C4-FAULT-01 / design D-11 (<pauseDir>/<point>.release, <= 60s). */
export function createPauseController(pauseDir: string): PauseController {
  return {
    async waitAt(point: string, timeoutMs = 60_000): Promise<boolean> {
      fs.mkdirSync(pauseDir, { recursive: true });
      const reachedFile = path.join(pauseDir, `${point}.reached`);
      const releaseFile = path.join(pauseDir, `${point}.release`);
      fs.writeFileSync(reachedFile, `${process.pid}\n`, "utf8");
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (fs.existsSync(releaseFile)) return true;
        await new Promise<void>((resolve) => setTimeout(() => resolve(), 15));
      }
      return false;
    },
    release(point: string): void {
      fs.mkdirSync(pauseDir, { recursive: true });
      fs.writeFileSync(path.join(pauseDir, `${point}.release`), "go\n", "utf8");
    },
    isReached(point: string): boolean {
      return fs.existsSync(path.join(pauseDir, `${point}.reached`));
    },
  };
}
