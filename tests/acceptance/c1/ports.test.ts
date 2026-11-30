// C1-PORT-01 (specs/architecture-and-skeleton.md)
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { expect, it, vi } from "vitest";
import { REPO_ROOT, requireFile, useTmpDirs } from "../../helpers/repo.js";
import { run, jsonLines } from "../../helpers/proc.js";
import { fakes, infra } from "../../helpers/sut.js";

const tmp = useTmpDirs();

// ---------- C1-PORT-01a ----------
const PORT01A = "C1-PORT-01a fakes and real adapters pass the same contract";

it(`Scenario: ${PORT01A}`, () => {
  requireFile("tests/contract/ports");
  const outputFile = join(tmp("port01a"), "ports.json");
  const r = run(process.execPath, [join(REPO_ROOT, "node_modules/vitest/vitest.mjs"), "run", "tests/contract/ports", "--reporter=json", `--outputFile=${outputFile}`], {
    cwd: REPO_ROOT,
    timeoutMs: 600_000,
  });
  expect(r.code, r.stderr.slice(0, 2000)).toBe(0);
  const report = JSON.parse(readFileSync(outputFile, "utf8"));
  const cases: Array<{ fullName: string; title: string; status: string }> = report.testResults.flatMap(
    (f: { assertionResults: Array<{ fullName: string; title: string; status: string }> }) => f.assertionResults,
  );
  expect(cases.length).toBeGreaterThan(0);
  expect(cases.filter((c) => c.status !== "passed").map((c) => c.fullName)).toEqual([]);

  const byName = new Map<string, string[]>();
  for (const c of cases) {
    const m = /\[(fake|real)\]\s*/.exec(c.fullName);
    expect(m, `case is prefixed [fake] or [real]: ${c.fullName}`).not.toBeNull();
    const name = c.fullName.replace(/\[(fake|real)\]\s*/, "");
    byName.set(name, [...(byName.get(name) ?? []), (m as RegExpExecArray)[1] as string]);
  }
  for (const [name, variants] of byName) expect(variants.sort(), name).toEqual(["fake", "real"]);
  const all = cases.map((c) => c.fullName).join("\n");
  for (const port of ["SecretProvider", "Clock", "Flags", "Telemetry", "Logger"]) expect(all, `contract suite covers ${port}`).toContain(port);
}, 600_000);

// ---------- C1-PORT-01b ----------
const PORT01B = "C1-PORT-01b clock and logger failures are bounded and visible";

it(`Scenario: ${PORT01B} [clock]`, async () => {
  const createFakeClock = await fakes("createFakeClock");
  const clock = createFakeClock();
  clock.failWith(new Error("db down"));
  const dateNow = vi.spyOn(Date, "now");
  const perfNow = vi.spyOn(performance, "now");
  let value: unknown = "(not returned)";
  let error: { name?: string; code?: string } | undefined;
  try {
    value = await clock.now();
  } catch (e) {
    error = e as { name?: string; code?: string };
  } finally {
    dateNow.mockRestore();
    perfNow.mockRestore();
  }
  expect(value).toBe("(not returned)");
  expect([error?.name, error?.code]).toContain("ClockUnavailable");
  expect(dateNow).not.toHaveBeenCalled();
});

it(`Scenario: ${PORT01B} [logger]`, async () => {
  const createLogger = await infra("createLogger");
  const written: string[] = [];
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let stuck = true;
  const sink = {
    write(line: string): Promise<void> {
      written.push(line);
      return stuck ? gate : Promise.resolve();
    },
  };
  const logger = createLogger({ sink, known: [], level: "info" });
  const durations: number[] = [];
  for (let i = 0; i < 1500; i++) {
    const t0 = performance.now();
    logger.info({ detail: { i } }, "line");
    durations.push(performance.now() - t0);
  }
  // The first call may include one-off JIT/initialisation cost; every later call must return within 1 ms.
  expect(Math.max(...durations.slice(1))).toBeLessThan(1);
  stuck = false;
  release();
  await logger.flush();
  const lines = jsonLines(written.join("\n"));
  const normal = lines.filter((l) => l.msg === "line");
  const dropped = lines.filter((l) => l.msg === "log_dropped");
  expect(normal).toHaveLength(1000);
  expect(normal.map((l) => (l.detail as { i: number }).i)).toEqual([...Array(1000).keys()]);
  expect(dropped).toHaveLength(1);
  expect((dropped[0]?.detail as { count?: number } | undefined)?.count).toBe(500);
});
