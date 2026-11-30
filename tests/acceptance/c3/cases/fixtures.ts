// Phase fixtures for the C3-SM-03b matrix: the state each matrix column starts from, built
// with the GoalRun flows (valid events only). The fixtures an `as` variant needs beyond the
// phase itself are the `.open` ones: a decision phase whose turn T is open and undecided.
import { type GoalRun, type RunOpts } from "../../../helpers/c3/run.js";
import { stepUnderReview } from "./transitions.cases.js";

export const FIXTURES: Record<string, (run: GoalRun) => void> = {
  "classify.open": (run) => run.turnStarted(),
  "classify.open.large": (run) => run.turnStarted(),
  "plan.open": (run) => {
    run.toPlan();
    run.turnStarted();
  },
  "dispatch.open": (run) => {
    run.toDispatch();
    run.turnStarted();
  },
  "recover.open": (run) => {
    run.toRecoverAfterReject();
    run.turnStarted();
  },
  "finalize.open": (run) => {
    run.toFinalize();
    run.turnStarted();
  },
  "working.pending": (run) => run.toWorking(),
  "working.running": (run) => run.toRunning(),
  "working.exited": (run) => run.toExited(),
  "reviewing.created": (run) => run.toReviewing(),
  "reviewing.running": (run) => run.toReviewRunning(),
  "reviewing.large-step": (run) => {
    run.toLargeDispatch();
    stepUnderReview(run, { step_id: "s1", objective: "fix parser", scope_globs: ["src/parser/**"] });
  },
  "reviewing.large-last": (run) => {
    run.toLargeDispatch();
    run.passStep("s1");
    stepUnderReview(run, { step_id: "s2", objective: "fix printer", scope_globs: ["src/printer/**"] });
  },
  "final_review.created": (run) => {
    run.toLargeDispatch();
    run.passStep("s1");
    run.passStep("s2");
  },
  "final_review.running": (run) => {
    run.toLargeDispatch();
    run.passStep("s1");
    run.passStep("s2");
    run.reviewStarted();
  },
  finished: (run) => run.toFinished(),
  stopped: (run) => run.kill(),
};

/** `goal.received` options a fixture needs (the large workflow flag). */
export const FIXTURE_OPTS: Record<string, RunOpts> = {
  "classify.open.large": { large: true },
  "plan.open": { large: true },
  "reviewing.large-step": { large: true },
  "reviewing.large-last": { large: true },
  "final_review.created": { large: true },
  "final_review.running": { large: true },
};

/** The phase a fixture is expected to be in before any matrix event is stepped. */
export const FIXTURE_PHASE: Record<string, string> = {
  "classify.open": "classify",
  "classify.open.large": "classify",
  "plan.open": "plan",
  "dispatch.open": "dispatch",
  "recover.open": "recover",
  "finalize.open": "finalize",
  "working.pending": "working",
  "working.running": "working",
  "working.exited": "working",
  "reviewing.created": "reviewing",
  "reviewing.running": "reviewing",
  "reviewing.large-step": "reviewing",
  "reviewing.large-last": "reviewing",
  "final_review.created": "final_review",
  "final_review.running": "final_review",
  finished: "finished",
  stopped: "stopped",
};
