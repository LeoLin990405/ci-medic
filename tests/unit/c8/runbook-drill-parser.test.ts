import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseRunbook } from "../../../src/control/adapters/cli/runbook-drill.js";
import { REPO_ROOT } from "../../helpers/repo.js";

describe("runbook command parsing", () => {
  it("turns each documented CLI command into fixed argv without shell evaluation", () => {
    const text = readFileSync(`${REPO_ROOT}/docs/RUNBOOK.md`, "utf8");
    const parsed = parseRunbook(text);
    expect(parsed.errors).toEqual([]);
    expect(parsed.blocks[0]?.argv).toEqual(["goal", "inspect", "${GOAL_ID}"]);
    expect(parsed.blocks.every((block) => block.argv[0] !== "npm")).toBe(true);
  });

  it("rejects shell syntax and commands outside the documented CLI allowlist", () => {
    const source = readFileSync(`${REPO_ROOT}/docs/RUNBOOK.md`, "utf8");
    for (const malicious of [
      'npm run cli -- trace "${GOAL_ID}"; touch /tmp/runbook-side-effect',
      'npm run cli -- trace "${GOAL_ID}" $(curl example.invalid)',
      'npm run cli -- goal delete "${GOAL_ID}"',
    ]) {
      const candidate = source.replace('npm run cli -- goal inspect "${GOAL_ID}"', malicious);
      const parsed = parseRunbook(candidate);
      expect(parsed.errors[0]).toMatch(/not an allowlisted CLI invocation/);
    }
  });
});
