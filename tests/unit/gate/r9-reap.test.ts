// R9-01: the external entry reaps its own child in pure ESM.
// A native addon is not part of the audited driver tree.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { importOrFail } from "../../helpers/importOrFail.js";
import { repoPath } from "../../helpers/repo.js";

function nativeAddons(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules") continue;
      const path = join(dir, name);
      const stat = statSync(path);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        walk(path);
        continue;
      }
      if (name.endsWith(".node")) found.push(path);
    }
  };
  walk(root);
  return found;
}

it("ships no native reap addon and no createRequire loader", () => {
  expect(nativeAddons(repoPath("gate"))).toEqual([]);
  expect(nativeAddons(repoPath("src"))).toEqual([]);
  const source = readFileSync(repoPath("gate/driver/external-exec.mjs"), "utf8");
  expect(source).not.toContain("createRequire");
  expect(source).not.toContain("reapBinding");
  expect(source).not.toContain("reapChild");
  expect(source).not.toContain("reap.darwin");
  expect(source).not.toContain(".node");
});

it("reaps a direct child after exit without loading a native addon", async () => {
  const executePayload = await importOrFail<
    (payload: { argv: string[]; timeoutMs: number }) => Promise<{ status: number | null; scope_empty: boolean }>
  >("gate/driver/external-exec.mjs", "executePayload");
  const result = await executePayload({
    argv: [process.execPath, "-e", "process.exit(0)"],
    timeoutMs: 5_000,
  });
  expect(result.status).toBe(0);
  expect(result.scope_empty).toBe(true);
});
