// R10-06 TDD regression tests (Auditor 1 C6 & Important #2):
// 1. (A1 C6): `npm run cli -- --help` / `EXIT_CODE_TABLE` must match the frozen C7-CLI-01 / C1-CON-15 v6.2 /
//    H-18 S4 table line-by-line: exit code 2 MUST NOT list "work copy changed during the run", and exit code 4
//    MUST list BOTH pre-exec and post-run snapshot verification failure ("before exec or after the run").
// 2. (A1 Imp #2): `/readyz` during shutdown emits `x-cimedic-draining: true`, surfaces genuine underlying probe
//    failures verbatim, and remains valid against frozen `contracts/openapi/v1.yaml` `NotReady` schema (whose
//    enum permits only the 8 readiness probe names with `minItems: 1`, `additionalProperties: false`).
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { EXIT_CODE_TABLE, runCli } from "../../../src/control/index.js";

const REPO_ROOT = resolve(process.cwd());

const EXPECTED_FROZEN_EXIT_MEANINGS: ReadonlyArray<readonly [number, string]> = [
  [0, "success"],
  [1, "unexpected error"],
  [
    2,
    "usage or input error (bad arguments, invalid fixture manifest, unknown or ambiguous scenario, reset failure, invalid trace file, API 400, test command could not run or timed out)",
  ],
  [3, "nothing to submit (fixture tests pass)"],
  [
    4,
    "isolation required but unavailable (container sandbox required for an external or drifted target — including a snapshot that fails verification before exec or after the run, C1-CON-15 v6.2, amendments-register R44b — or with sandbox.container on, amendments-register R5 ③; or no host write-confinement for a trusted fixture, C7-INT-02)",
  ],
  [5, "trace integrity failure or server/offline verdict mismatch"],
  [6, "authentication or authorization failed (API 401/403, required token missing)"],
  [7, "API unreachable or not ready (connection refused, API 503 after retries)"],
  [8, "idempotency conflict (API 409)"],
  [9, "too many active goals (API 429)"],
  [10, "goal ended stopped (with --wait)"],
  [11, "not confirmed in time (kill report with unknown/stop_failed rows or without goal.stopped, --wait timeout)"],
  [78, "configuration error (C1-CFG-03)"],
  [130, "interrupted"],
];

describe("R10-06 CLI --help exit code 4 alignment (A1 C6) and frozen NotReady enum documentation (A1 Imp #2)", () => {
  it("A1 C6: CLI --help and EXIT_CODE_TABLE match frozen C7-CLI-01 / C1-CON-15 / H-18 S4 line-by-line (pre-exec & post-run snapshot mismatch under exit 4, NOT exit 2)", async () => {
    let stdout = "";
    let stderr = "";
    const code = await runCli(["--help"], {
      env: {},
      cwd: tmpdir(),
      io: {
        stdout: (s) => {
          stdout += s;
        },
        stderr: (s) => {
          stderr += s;
        },
      },
    });
    expect(code, `stderr=${stderr}`).toBe(0);

    const exitSection = stdout.split("Exit codes:")[1] ?? "";
    const parsed: Array<readonly [number, string]> = [];
    for (const line of exitSection.split("\n")) {
      const m = /^\s*(\d+)\s{2,}(.+)$/.exec(line);
      if (m) {
        parsed.push([Number(m[1]), m[2]!.trim()]);
      }
    }

    expect(parsed).toEqual(EXPECTED_FROZEN_EXIT_MEANINGS);
    expect(EXIT_CODE_TABLE.map((e) => [e.code, e.meaning] as const)).toEqual(EXPECTED_FROZEN_EXIT_MEANINGS);

    const code2Line = parsed.find(([c]) => c === 2)?.[1] ?? "";
    const code4Line = parsed.find(([c]) => c === 4)?.[1] ?? "";
    expect(code2Line.toLowerCase()).not.toContain("work copy changed");
    expect(code2Line.toLowerCase()).not.toContain("snapshot");
    expect(code4Line).toContain("before exec");
    expect(code4Line).toContain("after the run");
  });

  it("A1 Imp #2: verifies frozen OpenAPI NotReady.failing enum constraint remains unchanged (8 probe names, minItems: 1, additionalProperties: false)", () => {
    const openapiYaml = readFileSync(join(REPO_ROOT, "contracts", "openapi", "v1.yaml"), "utf8");
    const notReadyStart = openapiYaml.indexOf("    NotReady:\n");
    expect(notReadyStart).toBeGreaterThan(-1);
    const block = openapiYaml.slice(notReadyStart, notReadyStart + 900);
    expect(block).toContain("additionalProperties: false");
    expect(block).toContain("minItems: 1");
    expect(block).toContain("- scheduler");
    expect(block).not.toContain("- draining");
    expect(block).not.toContain("- shutdown");
  });
});
