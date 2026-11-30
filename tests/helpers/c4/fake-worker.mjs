#!/usr/bin/env node
// Test fake Worker / review test process for the C4 acceptance tests (proposal: "自带 fake Worker
// 可执行程序，按 C6 启动器约定启动"). FakeExecutors exec it inside process group B as
//   node fake-worker.mjs '<json behaviour>'
// Behaviour fields: mode ("worker"|"review_test"), trace_dir, run_ms, ignore_sigterm, exit_code,
// output_lines, progress_every_ms, detach_from_launcher, bulkhead_dir.
// It appends one JSON line per start and per exit to <trace_dir>/fake-processes.jsonl, with the
// system monotonic clock (`process.hrtime.bigint()`, same clock for every process on the host).
// It writes only below trace_dir / bulkhead_dir, which the tests create under os.tmpdir().
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";

const cfg = JSON.parse(process.argv[2] ?? "{}");
const traceDir = cfg.trace_dir;
const mono = () => process.hrtime.bigint().toString();
const record = (what, extra = {}) => {
  if (!traceDir) return;
  mkdirSync(traceDir, { recursive: true });
  appendFileSync(
    join(traceDir, "fake-processes.jsonl"),
    `${JSON.stringify({ what, mode: cfg.mode ?? "worker", pid: process.pid, ppid: process.ppid, outbox_id: process.env.CIMEDIC_OUTBOX_ID ?? null, mono: mono(), wall: new Date().toISOString(), ...extra })}\n`,
  );
};

if (cfg.detach_from_launcher && !process.env.C4_FAKE_DETACHED) {
  // Re-start detached (new process group, reparented), keeping the CIMEDIC_OUTBOX_ID marker.
  const child = spawn(process.execPath, [process.argv[1], process.argv[2]], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, C4_FAKE_DETACHED: "1" },
  });
  child.unref();
  record("detached", { child_pid: child.pid });
  process.exit(0);
}

record("start");

// Global bulkhead probe (C4-DSP-01b): non-blocking flock on slot-0 or slot-1, held by a perl child
// that lives exactly as long as this process (it exits on stdin EOF).
const holders = [];
if (cfg.bulkhead_dir) {
  mkdirSync(cfg.bulkhead_dir, { recursive: true });
  let got = false;
  for (const slot of ["slot-0.lock", "slot-1.lock"]) {
    const holder = spawn("perl", ["-e", 'use Fcntl ":flock"; open(F, ">>", $ARGV[0]) or exit 2; flock(F, LOCK_EX|LOCK_NB) or exit 1; print "ok\\n"; $| = 1; <STDIN>; exit 0;', join(cfg.bulkhead_dir, slot)], { stdio: ["pipe", "pipe", "ignore"] });
    const ok = await new Promise((resolve) => {
      holder.stdout.once("data", () => resolve(true));
      holder.once("exit", () => resolve(false));
    });
    if (ok) {
      holders.push(holder);
      got = true;
      break;
    }
  }
  if (!got) {
    mkdirSync(join(cfg.bulkhead_dir, "..", "probe"), { recursive: true });
    writeFileSync(join(cfg.bulkhead_dir, "..", "probe", "OVERLAP-bulkhead"), `${process.pid}\n`);
    record("exit", { code: 99, reason: "bulkhead_overlap" });
    process.exit(99);
  }
}

let stopping = false;
process.on("SIGTERM", () => {
  record("sigterm", { ignored: Boolean(cfg.ignore_sigterm) });
  if (cfg.ignore_sigterm) return;
  stopping = true;
  record("exit", { code: 143, reason: "sigterm" });
  process.exit(143);
});

const runMs = Number(cfg.run_ms ?? 200);
const lines = Number(cfg.output_lines ?? 1);
const started = Date.now();
for (let i = 0; i < lines; i++) {
  process.stdout.write(`fake worker line ${i + 1}\n`);
  const wait = lines > 1 ? runMs / lines : 0;
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
}
if (cfg.progress_every_ms) {
  const timer = setInterval(() => process.stdout.write("fake worker progress tick\n"), Number(cfg.progress_every_ms));
  timer.unref();
}
const left = runMs - (Date.now() - started);
if (left > 0) await new Promise((r) => setTimeout(r, left));
if (!stopping) {
  record("exit", { code: Number(cfg.exit_code ?? 0), reason: "done" });
  for (const h of holders) h.stdin.end();
  process.exit(Number(cfg.exit_code ?? 0));
}
