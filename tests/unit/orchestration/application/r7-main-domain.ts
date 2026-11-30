// Composition root -> `./orchestration/index.js` (C3 public entry) for the R7 subprocess world.
import { domainDouble } from "./r7-main-world.js";

const domain = domainDouble();
export const Goal = domain.Goal;
export const step = domain.step;
export const projection = domain.projection;
export const emergencyStop = domain.emergencyStop;
export const Policy = domain.Policy;
export const detectRunaway = domain.detectRunaway;
export const allowedTools = domain.allowedTools;
