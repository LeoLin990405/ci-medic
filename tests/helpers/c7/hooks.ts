// C7 test hook points.
//
// The C7 specs say 「钩子」 about thirty times without naming the points. Two mechanisms are
// assumed, both following C4-FAULT-01 (the only hook facility the frozen specs define):
//
//  * in-process hook functions passed to the test assembly (`createControlPlane({ hooks })`,
//    `runCli({ hooks })`): observe or change a value at a point (HOOK below);
//  * file-based pause and SIGKILL points through the C1 test keys `CIMEDIC_TEST_PAUSE_DIR`
//    (block until `<dir>/<point>.release` exists after creating `<point>.waiting`) and
//    `CIMEDIC_TEST_FAULT=<point>[:<n>]` (PAUSE below; the same names serve both).
//
// The names are a design assumption of the tester (QUESTION in the T2 report); they live only
// here, so a different naming is a one-file change.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { until } from "./harness.js";

export const HOOK = {
  /** GoalService.submit: after `ArtifactStore.put`, before `createGoal`. Receives `{ shas }`. */
  submitAfterPut: "submit.after_put",
  /** GoalService.submit: after the re-put of the `artifact_missing` retry, before the retried `createGoal`. */
  submitAfterRetryPut: "submit.after_retry_put",
  /** GoalService.submit: replaces the fast capacity check; the hook returns `"pass"` or `"full"`. */
  submitFastCapacity: "submit.fast_capacity",
  /** `/readyz`: wraps one check, e.g. `readyz.check.db`; receives the check function and returns a replacement. */
  readyzCheck: (name: string) => `readyz.check.${name}`,
  fixturesRunResult: "fixtures.run_result",
  /** local-ci: receives the argv resolved by `resolveTrustedTarget` and returns the argv to execute. */
  intakeResolvedArgv: "intake.resolved_argv",
  /** local-ci: replaces the confinement self-test result (C7-INT-02b: 「让自检写入成功」). */
  intakeSelfTest: "intake.self_test",
  /** local-ci: replaces the lookup of `sandbox-exec`/`bwrap`; returning `{ found: false }` simulates a host without either. */
  intakeConfinement: "intake.confinement",
} as const;

export const PAUSE = {
  /** C4 host pause points released by default when a case targets a different pause. */
  turnAfterContextBuild: "turn.after_context_build",
  turnInprocessPoll: "turn.inprocess_poll",
  /** C7: GoalService.submit after `put`, before `createGoal` (pause or SIGKILL). */
  submitAfterPut: "submit.after_put",
  /** C7: inside the `createGoal` call of a submission, after store work started (pause). */
  submitInCreateGoal: "submit.in_create_goal",
  /** C7: HTTP layer after the kill transaction committed, before the 202 is sent (C7b C7-KILL-04c). */
  httpBeforeKillResponse: "http.before_kill_response",
  /** C7: `resetFixture` after copying, before the rename (pause or SIGKILL). */
  intakeResetBeforeRename: "intake.reset_before_rename",
  /** C7: local-ci after `resetFixture`, before `snapshotWorkCopy` (pause). */
  intakeAfterReset: "intake.after_reset",
  /** C7: local-ci launcher after the release signal, before the authoritative re-check and exec (pause). */
  intakeLauncherAfterRelease: "intake.launcher_after_release",
  /** C4-FAULT-01 pause points used by the C7 cases. */
  dispAfterClaim: "disp.after_claim",
  dispBeforeBeginSpawn: "disp.before_begin_spawn",
  dispAfterBeginSpawn: "disp.after_begin_spawn",
  dispBetweenRecheckAndRelease: "disp.between_recheck_and_release",
} as const;

/** `CIMEDIC_TEST_FAULT=<point>[:<n>]`: the process SIGKILLs itself at its n-th pass of `point`. */
export const faultEnv = (point: string, n?: number): Record<string, string> => ({ CIMEDIC_TEST_FAULT: n ? `${point}:${n}` : point });

/** A pause directory following C4-FAULT-01: `<point>.waiting` appears when a process pauses, `<point>.release` lets it continue. */
export class PauseDir {
  readonly path: string;
  constructor(root: string) {
    this.path = join(root, "pause");
    mkdirSync(this.path, { recursive: true });
  }
  env(onlyPoint?: string): Record<string, string> {
    if (onlyPoint !== undefined) this.releaseAllExcept(onlyPoint);
    return { CIMEDIC_TEST_PAUSE_DIR: this.path };
  }
  waiting(point: string): boolean {
    return existsSync(join(this.path, `${point}.waiting`));
  }
  released(point: string): boolean {
    return existsSync(join(this.path, `${point}.release`));
  }
  async wait(point: string, timeoutMs = 30_000): Promise<void> {
    await until(() => Promise.resolve(this.waiting(point) ? true : null), `pause point ${point}`, timeoutMs, 20);
  }
  release(point: string): void {
    writeFileSync(join(this.path, `${point}.release`), "release\n");
  }
  releaseAllExcept(point: string): void {
    for (const candidate of Object.values(PAUSE)) {
      if (candidate !== point) this.release(candidate);
    }
  }
}
