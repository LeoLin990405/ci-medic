// Review test helpers and C6 review pause hooks — importable ONLY from tests/** (C1-ARCH-01 testing-only-from-tests).
import fs from "node:fs";
import path from "node:path";
export { createRunReviewExecutorForTesting } from "./application/run-review-executor.js";

export const REVIEW_PAUSE_POINTS = [
  "review.after_started",
  "review.after_base_run",
] as const;

export type ReviewPausePoint = (typeof REVIEW_PAUSE_POINTS)[number];

export interface ReviewPauseController {
  waitAt(point: string, timeoutMs?: number): Promise<boolean>;
  release(point: string): void;
  isReached(point: string): boolean;
}

export function createReviewPauseController(pauseDir: string): ReviewPauseController {
  return {
    async waitAt(point: string, timeoutMs = 60_000): Promise<boolean> {
      fs.mkdirSync(pauseDir, { recursive: true });
      fs.writeFileSync(path.join(pauseDir, `${point}.reached`), `${process.pid}\n`, "utf8");
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (fs.existsSync(path.join(pauseDir, `${point}.release`))) return true;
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
