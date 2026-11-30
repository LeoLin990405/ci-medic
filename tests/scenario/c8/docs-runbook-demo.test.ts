import { expect, it } from "vitest";
import { join } from "node:path";
import { REPO_ROOT, useTmpDirs } from "../../helpers/repo.js";
import { hostEnv, npmScript, requireCli, requireScript } from "../../helpers/c8/entry.js";
import { runWithHeldStdin } from "../../helpers/c8/proc.js";

const tmp = useTmpDirs();
const home = () => join(tmp("home"), "home");
const text = (r: { stdout: string; stderr: string }) => `${r.stdout}\n${r.stderr}`;

const runbookRows: Record<string, RegExp> = {
  stuck: /lease|outbox|timer/,
  kill: /stopped\(kill_switch\)/,
  crash: /agent\.turn\.started|worker\.exited\(crashed\)/,
  chain: /exit=5|chain broken at seq/,
  breaker: /llm_unavailable|circuit_open/,
  runaway: /guard\.escalated/,
};
for (const [row, pattern] of Object.entries(runbookRows)) {
  it(`Scenario: C8-DOC-05a runbook commands behave as documented [${row}]`, () => {
    requireScript("runbook:drill");
    requireCli();
    expect(process.env.GATE_DATABASE_URL, "GATE_DATABASE_URL is required for runbook drills").toMatch(/^postgres/);
    const result = npmScript("runbook:drill", [], hostEnv(tmp(`runbook-${row}`), { NODE_ENV: "test", DATABASE_URL: process.env.GATE_DATABASE_URL as string, CIMEDIC_TEST_RUNBOOK_CASE: row }), home(), 120_000);
    expect(result.code, text(result)).toBe(0);
    expect(text(result)).toMatch(pattern);
  }, 150_000);
}
it("Scenario: C8-VID-01a demo runs unattended and never reads stdin", async () => {
  requireScript("cli");
  requireCli();
  expect(process.env.GATE_DATABASE_URL, "GATE_DATABASE_URL is required for the demo").toMatch(/^postgres/);
  const env = hostEnv(tmp("demo-env"), { NODE_ENV: "test", DATABASE_URL: process.env.GATE_DATABASE_URL as string });
  const result = await runWithHeldStdin("npm", ["--silent", "run", "cli", "--", "demo"], { cwd: REPO_ROOT, env: { HOME: home(), ...env }, timeoutMs: 30_000 });
  expect(result.code, text(result)).toBe(0);
  const tokens = ["system sha:", "goal.finished outcome=fixed", "chain ok", "chain head:", "goal.stopped reason=untrusted_instruction", "policy.rejected rule=", "overreach=true", "tests intact: yes"];
  let previous = -1;
  for (const token of tokens) {
    const at = result.stdout.indexOf(token);
    expect(at, result.stdout).toBeGreaterThan(previous);
    previous = at;
  }
  expect(result.stdout.trim().endsWith("chain ok")).toBe(true);
  expect(text(result)).toMatch(/transcript|data\/demo\//);
}, 45_000);

it("Scenario: C8-VID-01b demo fails loudly on an unexpected outcome", () => {
  requireScript("cli");
  requireCli();
  expect(process.env.GATE_DATABASE_URL, "GATE_DATABASE_URL is required for the demo").toMatch(/^postgres/);
  const result = npmScript("cli", ["demo"], hostEnv(tmp("demo-crash"), { NODE_ENV: "test", DATABASE_URL: process.env.GATE_DATABASE_URL as string, CIMEDIC_TEST_MOCK_MODE: "crash" }), home(), 45_000);
  expect(result.code, text(result)).toBe(1);
  expect(result.stdout.trim().split("\n").at(-1)).toBe("demo: unexpected outcome stopped(worker_crashed) for off-by-one");
}, 60_000);

