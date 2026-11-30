// A `review` entry that publishes `CommandExecutorFactories` but creates ports without the executor surface.
import { inertFactories } from "./r7-main-world.js";

export const CommandExecutorFactories = inertFactories(["run_review"]);
export const contextId = "review";
