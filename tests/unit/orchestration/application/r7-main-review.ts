// Composition root -> `./review/index.js` (C6 public entry).
import { reviewFactories } from "./r7-main-world.js";

export const CommandExecutorFactories = reviewFactories();
export const contextId = "review";
