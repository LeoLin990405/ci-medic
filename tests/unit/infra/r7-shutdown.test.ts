// R9-02: SIGTERM must bound the whole shutdown chain, not only the first flush.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { aHostEnv, aScript } from "../../helpers/builders.js";
import { REPO_ROOT, repoPath, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

it("exits 0 within 3s when stdout stays blocked after the config line", async () => {
  const dir = tmp("r9-shutdown");
  const script = join(dir, "script.json");
  writeFileSync(script, JSON.stringify(aScript()));
  const child = spawn(process.execPath, [
    "--import",
    repoPath("tests/unit/infra/r9-block-stdout.mjs"),
    "--experimental-strip-types",
    repoPath("src/main.ts"),
  ], {
    cwd: REPO_ROOT,
    env: { ...aHostEnv(script), HOME: dir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr?.resume();
  let buf = "";
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("config line missing")), 5_000);
    child.stdout?.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      if (buf.includes("\"msg\":\"config\"")) {
        clearTimeout(timer);
        child.stdout?.pause();
        resolve();
      }
    });
    child.once("exit", () => {
      clearTimeout(timer);
      reject(new Error(`exited before config: ${buf.slice(0, 200)}`));
    });
  });
  try {
    await ready;
    const started = Date.now();
    const code = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve(null);
      }, 3_000);
      child.once("exit", (status) => {
        clearTimeout(timer);
        resolve(status);
      });
      child.kill("SIGTERM");
    });
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(code).toBe(0);
  } finally {
    child.kill("SIGKILL");
  }
}, 15_000);
