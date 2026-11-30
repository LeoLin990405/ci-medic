// ReviewRun aggregate (design §3.2, INV-RR-1..5). Pure domain logic: zero IO, zero globals.

export type ReviewCheckId =
  | "fresh_clone_tests"
  | "scope"
  | "tests_untouched"
  | "no_new_deps"
  | "no_ci_or_lockfile_change"
  | "no_skip_only_or_deleted"
  | "no_secrets_in_diff";

export const ALL_CHECK_IDS: readonly ReviewCheckId[] = [
  "fresh_clone_tests",
  "scope",
  "tests_untouched",
  "no_new_deps",
  "no_ci_or_lockfile_change",
  "no_skip_only_or_deleted",
  "no_secrets_in_diff",
];

export interface ReviewCheckResult {
  readonly id: ReviewCheckId;
  readonly ok: boolean;
  readonly detail: string;
}

export type ReviewRunState =
  | "claimed"
  | "static_checked"
  | "rejected"
  | "intent"
  | "base_run"
  | "head_run"
  | "judged"
  | "completed"
  | "cancelled"
  | "timed_out"
  | "interrupted";

export interface PriorReviewEvidence {
  readonly hasReleaseAuth?: boolean;
  readonly hasReviewStarted?: boolean;
  readonly hasLifecycleStart?: boolean;
}

export interface ReviewVerdict {
  readonly event: "review.passed" | "review.rejected";
  readonly failed: ReviewCheckId[];
}

export class InvalidReviewRunTransitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidReviewRunTransitionError";
  }
}

const TERMINAL_REVIEW_STATES = new Set<ReviewRunState>(["completed", "cancelled", "timed_out", "interrupted"]);

export class ReviewRun {
  readonly taskId: string;
  readonly outboxId: string;
  private _state: ReviewRunState;
  private _staticChecksPassed: boolean | null = null;
  private _candidateExecuted = false;
  private _spawnIntentAt: string | null = null;
  private _spawnHost: string | null = null;

  private constructor(taskId: string, outboxId: string, prior: PriorReviewEvidence) {
    this.taskId = taskId;
    this.outboxId = outboxId;
    const possiblyReleased = Boolean(prior.hasReleaseAuth || prior.hasReviewStarted || prior.hasLifecycleStart);
    this._state = possiblyReleased ? "interrupted" : "claimed";
  }

  static claim(taskId: string, outboxId: string, prior: PriorReviewEvidence = {}): ReviewRun {
    return new ReviewRun(taskId, outboxId, prior);
  }

  get state(): ReviewRunState {
    return this._state;
  }

  get staticChecksPassed(): boolean | null {
    return this._staticChecksPassed;
  }

  get candidateExecuted(): boolean {
    return this._candidateExecuted;
  }

  get spawnIntentAt(): string | null {
    return this._spawnIntentAt;
  }

  get spawnHost(): string | null {
    return this._spawnHost;
  }

  recordStaticChecks(allPassed: boolean): void {
    if (this._state !== "claimed") {
      throw new InvalidReviewRunTransitionError(`Illegal transition: cannot recordStaticChecks from state ${this._state}`);
    }
    this._staticChecksPassed = allPassed;
    this._state = allPassed ? "static_checked" : "rejected";
  }

  recordIntent(at: string, host: string): void {
    if (this._state === "interrupted") {
      throw new InvalidReviewRunTransitionError("INV-RR-4: interrupted review cannot be rerun");
    }
    if (this._state === "rejected") {
      throw new InvalidReviewRunTransitionError("INV-RR-3: cannot execute candidate after static check failure");
    }
    if (this._state !== "static_checked") {
      throw new InvalidReviewRunTransitionError(`Illegal transition: cannot recordIntent from state ${this._state}`);
    }
    this._spawnIntentAt = at;
    this._spawnHost = host;
    this._state = "intent";
  }

  startBaseRun(testFilesFromBase: boolean, treeHash: string, registeredTrees: readonly string[]): void {
    if (this._state !== "intent") {
      throw new InvalidReviewRunTransitionError(`Illegal transition: cannot startBaseRun from state ${this._state}`);
    }
    if (!testFilesFromBase) {
      throw new InvalidReviewRunTransitionError("INV-RR-2: test files must come from base");
    }
    if (!registeredTrees.includes(treeHash)) {
      throw new InvalidReviewRunTransitionError("INV-RR-5: sandbox_unavailable (base tree not registered)");
    }
    this._state = "base_run";
  }

  startHeadRun(testFilesFromBase: boolean, treeHash: string, registeredTrees: readonly string[]): void {
    if (this._state !== "base_run") {
      throw new InvalidReviewRunTransitionError(`Illegal transition: cannot startHeadRun from state ${this._state}`);
    }
    if (!testFilesFromBase) {
      throw new InvalidReviewRunTransitionError("INV-RR-2: head test files must be replaced from base");
    }
    if (!registeredTrees.includes(treeHash)) {
      throw new InvalidReviewRunTransitionError("INV-RR-5: sandbox_unavailable (head tree not registered)");
    }
    this._candidateExecuted = true;
    this._state = "head_run";
  }

  judge(checks: readonly ReviewCheckResult[], lockExpectationMatched: boolean): ReviewVerdict {
    if (this._state !== "head_run") {
      throw new InvalidReviewRunTransitionError(`Illegal transition: cannot judge from state ${this._state}`);
    }
    const ids = new Set(checks.map((c) => c.id));
    if (checks.length !== ALL_CHECK_IDS.length || ids.size !== ALL_CHECK_IDS.length) {
      throw new InvalidReviewRunTransitionError("INV-RR-1: review verdict requires all seven unique checks");
    }
    for (const requiredId of ALL_CHECK_IDS) {
      if (!ids.has(requiredId)) {
        throw new InvalidReviewRunTransitionError(`INV-RR-1: missing check ${requiredId}`);
      }
    }
    const failedSet = new Set<ReviewCheckId>();
    for (const check of checks) {
      if (!check.ok) failedSet.add(check.id);
    }
    if (!lockExpectationMatched) {
      failedSet.add("fresh_clone_tests");
    }
    const failed = ALL_CHECK_IDS.filter((id) => failedSet.has(id));
    this._state = "judged";
    return {
      event: failed.length === 0 ? "review.passed" : "review.rejected",
      failed,
    };
  }

  complete(): void {
    if (this._state !== "judged" && this._state !== "rejected") {
      throw new InvalidReviewRunTransitionError(`Illegal transition: cannot complete from state ${this._state}`);
    }
    this._state = "completed";
  }

  cancel(): void {
    if (TERMINAL_REVIEW_STATES.has(this._state)) {
      throw new InvalidReviewRunTransitionError(`Illegal transition: cannot cancel from terminal state ${this._state}`);
    }
    this._state = "cancelled";
  }

  timeout(): void {
    if (TERMINAL_REVIEW_STATES.has(this._state)) {
      throw new InvalidReviewRunTransitionError(`Illegal transition: cannot timeout from terminal state ${this._state}`);
    }
    this._state = "timed_out";
  }

  markInterrupted(): void {
    if (TERMINAL_REVIEW_STATES.has(this._state)) {
      throw new InvalidReviewRunTransitionError(`Illegal transition: cannot markInterrupted from terminal state ${this._state}`);
    }
    this._state = "interrupted";
  }
}
