// Composition root -> `./execution/index.js` (C6 public entry).
// C6 publishes `CommandExecutorFactories`: one C1 `Factory<CommandExecutor>` per executor kind.
import { executionFactories } from "./r7-main-world.js";

export const CommandExecutorFactories = executionFactories();
export const contextId = "execution";
