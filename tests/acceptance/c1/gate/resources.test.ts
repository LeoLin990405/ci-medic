// C1-GATE-07 (specs/gate.md, v5)
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { useTmpDirs } from "../../../helpers/repo.js";
import { run } from "../../../helpers/proc.js";
import { GATE_CASE_TIMEOUT_MS, gateSandbox, lastLine, ulidAt, writeFiles, type Receipt } from "../../../helpers/gate.js";
import { PG_PROBE_TEST } from "../../../helpers/pg-probe.js";

const tmp = useTmpDirs();
const GATE07A = "C1-GATE-07a resources are isolated per run and always reclaimed";

const docker = (...args: string[]) => run("docker", args, { timeoutMs: 120_000 });
const labelled = (runId: string) => ({
  containers: docker("ps", "-a", "-q", "--filter", `label=cimedic-gate-run=${runId}`).stdout.trim(),
  networks: docker("network", "ls", "-q", "--filter", `label=cimedic-gate-run=${runId}`).stdout.trim(),
});
const removeLabelled = (runId: string) => {
  const left = labelled(runId);
  if (left.containers) docker("rm", "-f", ...left.containers.split("\n"));
  if (left.networks) docker("network", "rm", ...left.networks.split("\n"));
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

it(`Scenario: ${GATE07A} [concurrent]`, async () => {
  // v5 (#32): both runs create the same-named database; each writes its own marker and must not see the other's.
  const a = gateSandbox(tmp("gate07-a"));
  const b = gateSandbox(tmp("gate07-b"));
  const probe = { "tests/contract/c1-probe-db.test.mjs": PG_PROBE_TEST };
  const shaA = a.candidate((repo) => writeFiles(repo, probe), "db probe");
  const shaB = b.candidate((repo) => writeFiles(repo, probe), "db probe");
  const [ra, rb] = await Promise.all([a.gateAsync(shaA), b.gateAsync(shaB)]);
  expect(ra.code, ra.stderr.slice(-2000)).toBe(0);
  expect(rb.code, rb.stderr.slice(-2000)).toBe(0);
  const receipts = [a.receipts(shaA)[0], b.receipts(shaB)[0]] as Receipt[];
  const markers: string[] = [];
  for (const r of receipts) {
    expect(r, "a receipt was written").toBeTruthy();
    const m = /DBPROBE own=(\d+) foreign=(\d+) marker=(\S+)/.exec(r.text);
    expect(m, "the probe reported what it saw").not.toBeNull();
    expect([m?.[1], m?.[2]]).toEqual(["1", "0"]);
    markers.push(m?.[3] as string);
    expect(labelled(r.runId)).toEqual({ containers: "", networks: "" });
  }
  expect(markers[0]).not.toBe(markers[1]);
  expect(receipts[0]?.runId).not.toBe(receipts[1]?.runId);
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${GATE07A} [cleanup-fail]`, () => {
  const box = gateSandbox(tmp("gate07-cleanup"));
  const sha = box.candidate(() => undefined, "clean candidate");
  let runId = "";
  try {
    const r = box.gate(sha, ["--test-mode", "--test-fault", "cleanup-postgres-fail"]);
    expect(r.code).toBe(1);
    const receipt = box.receipts(sha)[0] as Receipt;
    expect(receipt, "a receipt was written").toBeTruthy();
    runId = receipt.runId;
    expect(receipt.text).toMatch(/cleanup failed: \S+/);
    expect(lastLine(receipt.text)).toBe(`GATE FAIL ${sha} complete`);
  } finally {
    // Remove what the injected fault left behind (outside the repository).
    if (runId) removeLabelled(runId);
  }
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${GATE07A} [crashed-driver]`, () => {
  const box = gateSandbox(tmp("gate07-crashed"));
  const stale = ulidAt(Date.now() - 3 * 60 * 60 * 1000);
  const net = docker("network", "create", "--internal", "--label", `cimedic-gate-run=${stale}`, `c1-probe-stale-${stale.toLowerCase()}`);
  expect(net.code, net.stderr).toBe(0);
  const image = docker("image", "ls", "-q").stdout.split("\n")[0]?.trim();
  if (image) {
    const c = docker("create", "--label", `cimedic-gate-run=${stale}`, "--name", `c1-probe-stale-${stale.toLowerCase()}`, image);
    expect(c.code, c.stderr).toBe(0);
  }
  // v5 (#32): the stale run's pid file names a process that no longer exists (a child that already exited).
  const deadPid = findExitedPid();
  mkdirSync(join(box.runner, "runs"), { recursive: true });
  writeFileSync(join(box.runner, "runs", `${stale}.pid`), `${deadPid} ${new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString()}\n`);
  try {
    const sha = box.candidate(() => undefined, "clean candidate");
    box.gate(sha);
    const receipt = box.receipts(sha)[0] as Receipt;
    expect(receipt, "a receipt was written").toBeTruthy();
    expect(receipt.text).toContain(`reaped stale run ${stale}`);
    expect(labelled(stale)).toEqual({ containers: "", networks: "" });
  } finally {
    removeLabelled(stale);
  }
}, GATE_CASE_TIMEOUT_MS);

/** The pid of a child process that has already exited (so it names no live process). */
function findExitedPid(): number {
  const r = run(process.execPath, ["-e", "process.stdout.write(String(process.pid))"]);
  return Number(r.stdout.trim());
}

it(`Scenario: ${GATE07A} [live-old]`, async () => {
  // v5 (#32): a run that is still alive is never reaped, even when its resources look 3 h old.
  const a = gateSandbox(tmp("gate07-live-a"));
  const b = gateSandbox(tmp("gate07-live-b"));
  const slow = `import { it } from "vitest";\nit("keeps the first run alive for a while", async () => {\n  await new Promise((r) => setTimeout(r, 60000));\n}, 120000);\n`;
  const shaA = a.candidate((repo) => writeFiles(repo, { "tests/unit/c1-probe-slow.test.mjs": slow }), "slow first run");
  const shaB = b.candidate(() => undefined, "second run");
  const first = a.gateAsync(shaA, ["--test-mode", "--test-fault", "backdate-resources"]);
  let liveRun = "";
  const deadline = Date.now() + 15 * 60 * 1000;
  while (!liveRun && Date.now() < deadline) {
    const ids = docker("ps", "-a", "--filter", "label=cimedic-gate-run", "--format", `{{.Label "cimedic-gate-run"}}`).stdout.split("\n").map((s) => s.trim()).filter(Boolean);
    liveRun = ids[0] ?? "";
    if (!liveRun) await sleep(2000);
  }
  expect(liveRun, "the first run created labelled resources").not.toBe("");
  b.gate(shaB);
  const second = b.receipts(shaB)[0] as Receipt;
  expect(second, "the second run wrote a receipt").toBeTruthy();
  expect(second.text).not.toContain(`reaped stale run ${liveRun}`);
  const ra = await first;
  expect(ra.code, ra.stderr.slice(-2000)).toBe(0);
  const firstReceipt = a.receipts(shaA)[0] as Receipt;
  expect(firstReceipt, "the first run completed and wrote a receipt").toBeTruthy();
  expect(lastLine(firstReceipt.text)).toBe(`GATE PASS ${shaA} complete`);
}, GATE_CASE_TIMEOUT_MS);
