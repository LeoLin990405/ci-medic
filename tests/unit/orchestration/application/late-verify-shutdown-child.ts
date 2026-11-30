// Child used by R27-04a (unit test). A timed-out stop pull delivers a large LATE batch while the
// store's assertCommandLive fence never answers: the late-verification queue fills with in-flight
// reads. The host then closes its claims (the first shutdown step). Prints `backlog` only after the
// event loop has turned, arms a timer, and installs the second-signal handler exactly as the served
// host does. The parent sends SIGINT and expects exit 130 within 500 ms (C4-SHUT-01/01a row 2).
import { register } from "node:module";

const GOAL = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TASK = "t_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });
const stopRow = (n: number) => ({
  goal_id: GOAL, goalId: GOAL, kind: "stop_worker", attempts: 1,
  outbox_id: `o_01ARZ3NDEKTSV4RRFFQ69G5${String(n).padStart(3, "0")}`, claim_token: `tok${n}`, task_id: TASK,
});

await register(new URL("../../../../src/register-ts.mjs", import.meta.url).href, import.meta.url);
const { buildLiveHostPorts } = await import("../../../../src/orchestration/application/live-host-ports.js");
const { createOrchestrationHost } = await import("../../../../src/orchestration/application/host.js");

let resolveHung!: (rows: unknown[]) => void;
const hung = new Promise<unknown[]>((resolve) => { resolveHung = resolve; });
let pulls = 0;
const store = {
  claimCommands(input: { kinds: readonly string[] }) {
    if (input.kinds[0] !== "stop_worker") return Promise.resolve([]);
    pulls += 1;
    return pulls === 1 ? hung : Promise.resolve([]);
  },
  // The fence never answers: every late receipt stays an in-flight read, then a retry.
  assertCommandLive(): Promise<never> {
    return new Promise<never>(() => undefined);
  },
  completeCommand() {
    return Promise.resolve({ ok: true });
  },
  listGoalsToAdvance: () => [],
  listKillPending: () => [],
  listIncompleteKills: () => [],
};
const hooks = { wake: () => {}, unsubs: [] as Array<() => void> };
const ports = buildLiveHostPorts(
  {
    store,
    executors: {
      get: (kind: string) => ({
        kind,
        hard_deadline_ms: 60_000,
        async execute() { return { kind: "complete", drafts: [] }; },
        async recover() { return { kind: "complete", drafts: [] }; },
        async cleanup() { return { confirmed_gone: true }; },
      }),
    },
    faults: { hit() {}, async pause() {} },
    machine: { rehydrate() { return {}; }, step(_s: unknown, _e: unknown) { return { state: {}, effects: [] }; }, projection() { return { state: "working", needs_turn: false }; }, emergencyStop() { return []; } },
    policy: { check() { return { allow: true }; } },
    runtime: { async runTurn() { return {}; } },
    contextBuilder: { build() { return { prompt_version: "p27", system: "s", user: "u" }; } },
    holder: "child-r27",
    timeScale: 0.05,
    maxWorkers: 2,
  } as never,
  hooks,
);
const host = createOrchestrationHost(ports);
hooks.wake = () => host.doorbell();

// Pull #1 hangs and times out; its late receipt carries more commands than the verification queue
// could ever drain against a fence that never answers.
ports.claim("stop");
await sleep(40);
resolveHung(Array.from({ length: 20 }, (_value, index) => stopRow(index + 1)));
await sleep(60);
process.stdout.write("backlog\n");
// The first shutdown step: claims close while late verifications are queued and in flight.
host.closeClaims();
setTimeout(() => {
  process.stdout.write("timer-fired\n");
}, 50);
process.on("SIGINT", () => {
  process.stdout.write("second-signal\n");
  process.exit(130);
});
setInterval(() => undefined, 1_000);
