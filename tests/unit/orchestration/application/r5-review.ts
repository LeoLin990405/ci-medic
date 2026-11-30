// `src/review` test entry for the `src/main.ts` subprocess tests: it publishes the review executor factory.
import { executorFactory } from "./r5-executors.js";

export const CommandExecutorFactories = { run_review: executorFactory("run_review") };
export const contextId = "review";
