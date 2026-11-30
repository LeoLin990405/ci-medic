// R22-01 (PM static gate regression introduced by R21-03 / C1-ARCH-01 context-public-entry-only):
// `src/review/adapters/runtime/fs-review-copy.ts` reached across the context boundary straight into
// `src/execution/adapters/fs/safe-fs.ts`, so `depcruise src` reported `1 dependency violation` and the PM
// static gate failed. The review runtime must consume execution ONLY through the public barrel
// `src/execution/index.ts`. Cruising the real review tree with the real dependency-cruiser config MUST exit 0
// with ZERO `context-public-entry-only` violations.
import { expect, it } from "vitest";
import { REPO_ROOT } from "../../helpers/repo.js";
import { run } from "../../helpers/proc.js";

const REVIEW_TREE = "src/review";

it("review runtime reaches execution adapters only via src/execution/index.ts (depcruise context-public-entry-only)", () => {
  const result = run("npx", ["--no-install", "depcruise", "--config", ".dependency-cruiser.cjs", REVIEW_TREE], {
    cwd: REPO_ROOT,
    timeoutMs: 300_000,
  });
  const output = `${result.stdout}\n${result.stderr}`;
  expect(output, output).not.toContain("context-public-entry-only");
  expect(result.code, output).toBe(0);
}, 360_000);
