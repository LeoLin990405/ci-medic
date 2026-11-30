// Copies the executing gate/driver tree, including executable bits, into a formal runner.
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export function liveDriverDir(): string {
  return dirname(fileURLToPath(new URL("../../../gate/driver/execute.mjs", import.meta.url)));
}

/** Replace `<runner>/gate/driver` with the driver's current bytes and modes. */
export function plantLiveDriver(runner: string): void {
  const dest = join(runner, "gate/driver");
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  const copied = spawnSync("cp", ["-a", `${liveDriverDir()}/.`, dest], { encoding: "utf8" });
  if (copied.status !== 0) throw new Error((copied.stderr || copied.stdout || "cp driver failed").trim());
}

/**
 * Plant the runner's pinned Vitest tree. A formal run loads Vitest from here and
 * refuses when it is missing, so a formal runner always carries it.
 */
export function plantRunnerVitest(runner: string): void {
  writeFileSync(join(runner, ".git", "info", "exclude"), "node_modules\n", { flag: "a" });
  const modules = join(runner, "node_modules", "vitest");
  mkdirSync(join(modules, "dist", "workers"), { recursive: true });
  writeFileSync(join(modules, "vitest.mjs"), "// pinned runner vitest\n");
  writeFileSync(join(modules, "dist", "node.js"), "// pinned runner vitest\n");
  writeFileSync(join(modules, "dist", "workers", "threads.js"), "// pinned runner vitest\n");
}
