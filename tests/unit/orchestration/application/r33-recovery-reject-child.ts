// R33-01 child: the 5th stop claim is the recovery probe. C2 rejects it when the abort lands.
// Node is started with --unhandled-rejections=throw. A discarded probe.finally rejection must not
// crash the process; shutdown still drains, releases, and exits 0.
import { register } from "node:module";

const SECRET = "r33-secret-token";
const GOAL = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TASK = "t_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const sleep = (ms: number): Promise<void> => new Promise((resolve) => {
  setTimeout(resolve, ms);
});
const stopRow = (n: number) => ({
  goal_id: GOAL,
  goalId: GOAL,
  kind: "stop_worker",
  attempts: 1,
  outbox_id: `o_01ARZ3NDEKTSV4RRFFQ69G5${String(n).padStart(3, "0")}`,
  claim_token: `tok${n}`,
  task_id: TASK,
});

await register(new URL("../../../../src/register-ts.mjs", import.meta.url).href, import.meta.url);
const { buildLiveHostPorts } = await import("../../../../src/orchestration/application/live-host-ports.js");
const { createOrchestrationHost, serveUntilSignal } = await import("../../../../src/orchestration/application/host.js");

const wedges = [0, 1, 2, 3].map(() => {
  let resolve: (rows: unknown[]) => void = () => undefined;
  const promise = new Promise<unknown[]>((done) => {
    resolve = done;
  });
  return { promise, resolve };
});
const lines: string[] = [];
let pulls = 0;
let disposed = false;
const store = {
  claimCommands(input: { kinds: readonly string[]; signal?: { aborted?: boolean; addEventListener?(type: "abort", listener: () => void): void } }) {
    if (input.kinds[0] !== "stop_worker") return Promise.resolve([]);
    pulls += 1;
    const wedge = wedges[pulls - 1];
    if (wedge !== undefined) return wedge.promise;
    return new Promise<unknown[]>((_resolve, reject) => {
      const fail = () => {
        reject(Object.assign(new Error(`cancel ${SECRET}`), { code: "StoreUnavailable" }));
      };
      if (input.signal?.aborted === true) {
        fail();
        return;
      }
      input.signal?.addEventListener?.("abort", fail);
    });
  },
  completeCommand() {
    return Promise.resolve({ ok: true });
  },
  failCommand() {
    return Promise.resolve({ ok: true });
  },
  async releaseLease() {
    return true;
  },
  async dispose() {
    disposed = true;
  },
  assertCommandLive() {
    return Promise.resolve({ live: true, kill_requested: false, goal_terminal: false, stop_requested: false });
  },
};
const hooks = { wake: () => {}, unsubs: [] as Array<() => void> };
const ports = buildLiveHostPorts(
  {
    store,
    executors: {
      get: (kind: string) => ({
        kind,
        hard_deadline_ms: 60_000,
        async execute() {
          return { kind: "complete", drafts: [] };
        },
        async recover() {
          return { kind: "complete", drafts: [] };
        },
        async cleanup() {
          return { confirmed_gone: true };
        },
      }),
    },
    faults: { hit() {}, async pause() {} },
    machine: {
      rehydrate() {
        return {};
      },
      step() {
        return { state: {}, effects: [] };
      },
      projection() {
        return { state: "working", needs_turn: false };
      },
      emergencyStop() {
        return [];
      },
    },
    policy: { check() { return { allow: true }; } },
    runtime: { async runTurn() { return {}; } },
    contextBuilder: { build() { return { prompt_version: "p33", system: "s", user: "u" }; } },
    holder: "child-r33",
    timeScale: 0.05,
    maxWorkers: 2,
    knownSecrets: [SECRET],
    onExecutorError(line: string) {
      lines.push(line);
    },
  } as never,
  hooks,
);
const host = createOrchestrationHost(ports);
hooks.wake = () => host.doorbell();
host.doorbell();
for (let poll = 0; poll < 30 && pulls < 4; poll += 1) {
  await sleep(10);
  host.doorbell();
}
await sleep(2_200);
host.doorbell();
await sleep(200);
for (const wedge of wedges) wedge.resolve([stopRow(1)]);
let fire: (() => void) | undefined;
const exit = serveUntilSignal({
  nodeEnv: "test",
  host,
  signals: {
    once(event, listener) {
      if (event === "SIGTERM") fire = listener;
    },
  },
});
fire?.();
const code = await exit;
const scrubbed = lines.every((line) => !line.includes(SECRET));
process.stdout.write(`${JSON.stringify({ code, disposed, pulls, scrubbed, lines })}\n`);
process.exit(code);
