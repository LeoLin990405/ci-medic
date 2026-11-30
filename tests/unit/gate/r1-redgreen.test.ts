// R1: skipped and todo are not red evidence, and the vitest child does not inherit host secrets.
import { expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { importOrFail } from "../../helpers/importOrFail.js";

it("R1 counts only a failed case as red evidence", async () => {
  const redHitDisposition = await importOrFail<(status: string) => string>("gate/driver/red-green.mjs", "redHitDisposition");
  expect(redHitDisposition("failed")).toBe("evidence");
  expect(redHitDisposition("skipped")).toBe("not-executed");
  expect(redHitDisposition("todo")).toBe("not-executed");
  expect(redHitDisposition("pending")).toBe("not-executed");
  expect(redHitDisposition("passed")).toBe("green-on-baseline");
});

it("R1 keeps host secrets out of the red-green child environment", async () => {
  const redGreenChildEnv = await importOrFail<
    (home: string, tmp: string) => Record<string, string | undefined>
  >("gate/driver/red-green.mjs", "redGreenChildEnv");
  const previousSentinel = process.env["SENTINEL_R1"];
  const previousNode = process.env["NODE_OPTIONS"];
  process.env["SENTINEL_R1"] = "sentinel-r1-secret";
  process.env["NODE_OPTIONS"] = "--require /tmp/pwn.js";
  try {
    const env = redGreenChildEnv("/private/home", "/private/tmp");
    expect(env["HOME"]).toBe("/private/home");
    expect(env["TMPDIR"]).toBe("/private/tmp");
    expect(env["PATH"]).toBe(process.env["PATH"]);
    expect(Object.keys(env).sort()).toEqual(["HOME", "PATH", "TMPDIR"]);
    expect(JSON.stringify(env)).not.toContain("sentinel-r1-secret");
    expect(JSON.stringify(env)).not.toContain("NODE_OPTIONS");
  } finally {
    if (previousSentinel === undefined) delete process.env["SENTINEL_R1"];
    else process.env["SENTINEL_R1"] = previousSentinel;
    if (previousNode === undefined) delete process.env["NODE_OPTIONS"];
    else process.env["NODE_OPTIONS"] = previousNode;
  }
});
