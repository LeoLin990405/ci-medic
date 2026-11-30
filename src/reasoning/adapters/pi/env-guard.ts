// Detects test profile through C1's sanctioned createFactory guard without touching process.env directly.

import { createFactory } from "../../../shared-kernel/index.js";

const envProbeFactory = createFactory<true>("TestProfileProbe");
envProbeFactory.register("fake", {
  validate: () => [],
  create: () => ({ port: true }),
});

export function isTestProfile(): boolean {
  try {
    envProbeFactory.create("fake", {});
    return true;
  } catch {
    return false;
  }
}

export function createConfigError(path: string): Error & { code: string } {
  const err = new Error(`factory_invalid_config ${path}`) as Error & { code: string };
  err.code = "factory_invalid_config";
  err.name = "factory_invalid_config";
  return err;
}
