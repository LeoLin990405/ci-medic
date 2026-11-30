// An `execution` entry that publishes `CommandExecutorFactories` but creates ports without the executor surface.
import { inertFactories } from "./r7-main-world.js";

export const CommandExecutorFactories = inertFactories(["start_worker", "stop_worker"]);
export const contextId = "execution";
