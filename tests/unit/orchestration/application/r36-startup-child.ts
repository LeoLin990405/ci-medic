// R36-04 child: PromptStore.load or the store port's start() rejects while doorbell
// subscriptions are still pending. The parent expects exit 78, a redacted stderr line,
// zero claims, and the late subscriptions unsubscribed. Node must not print the raw rejection.
import { register } from "node:module";

const mode = process.argv[2] === "store" ? "store" : "prompt";
const keepAlive = setInterval(() => undefined, 1_000);
const SECRET = "R36-SECRET-TOKEN";
const PATH_MARK = "/tmp/r36-secret-marker";

await register(new URL("../../../../src/register-ts.mjs", import.meta.url).href, import.meta.url);
const { settleStartupError, wireLiveHost } = await import("../../../../src/orchestration/application/host.js");
const { wireTestRegistry } = await import("./r6-helpers.js");

let claims = 0;
const unsubscribed: string[] = [];
const listeners: Array<() => void> = [];
const releaseSubs: Array<(stop: () => void) => void> = [];

const failure = () => Object.assign(
  new Error(`${mode} start failed ${SECRET} ${PATH_MARK}`),
  { exitCode: 78 },
);

const store = {
  start() {
    if (mode === "store") return Promise.reject(failure());
    return Promise.resolve();
  },
  claimCommands() {
    claims += 1;
    return Promise.resolve([]);
  },
  completeCommand() {
    return { ok: true };
  },
  failCommand() {
    return { ok: true };
  },
  withGoalTx(_goalId: string, _lease: unknown, run: (tx: unknown) => unknown) {
    return run({});
  },
  withEmergencyTx(_goalId: string, run: (tx: unknown) => unknown) {
    return run({});
  },
  subscribe(channel: string, onSignal: () => void) {
    listeners.push(onSignal);
    return new Promise<() => void>((resolve) => {
      releaseSubs.push(resolve);
    }).then(() => () => {
      unsubscribed.push(channel);
    });
  },
  recordHeartbeat() {},
  listKillPending() {
    return [];
  },
  takeOverForKill() {},
  resumeKill() {},
  listIncompleteKills() {
    return [];
  },
};

class PromptBuilder {
  constructor(_deps: unknown) {}
  build() {
    return { prompt_version: "p36", system: "s", user: "u" };
  }
}

const known = [SECRET];
const wired = wireLiveHost({
  domain: {
    EventStoreFactory: { create: () => store },
    Goal: { rehydrate: () => ({}) },
    step: () => ({ state: {}, effects: [] }),
    projection: () => ({ state: "working", needs_turn: false }),
    emergencyStop: () => [],
    detectRunaway: () => undefined,
    allowedTools: () => ["retry", "stop"],
    check: () => ({ allow: true }),
    AgentRuntime: {
      async runTurn() {
        return {};
      },
      start() {
        return Promise.resolve();
      },
      dispose() {},
    },
    ContextBuilder: PromptBuilder,
    createStoreGoalView: () => ({ goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV" }),
    createPromptStore: () => ({
      load() {
        if (mode === "prompt") return Promise.reject(failure());
        return Promise.resolve();
      },
    }),
  },
  registry: wireTestRegistry(),
  faults: { hit() {}, async pause() {} },
  holder: "host-r36",
  storeKind: "fake",
  storeConfig: {},
  knownSecrets: known,
});

if (!wired.ok) {
  process.stderr.write(`${wired.detail}\n`);
  clearInterval(keepAlive);
  process.exit(wired.exitCode ?? 11);
}

for (const fire of listeners) fire();

const timer = setTimeout(() => {
  process.stderr.write("startup pending\n");
  clearInterval(keepAlive);
  process.exit(1);
}, 1_000);

try {
  await wired.started;
  clearTimeout(timer);
  clearInterval(keepAlive);
  process.exit(0);
} catch (error) {
  clearTimeout(timer);
  for (const release of releaseSubs) release(() => undefined);
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  const settled = settleStartupError(error, known);
  process.stdout.write(`${JSON.stringify({ claims, unsubscribed })}\n`);
  clearInterval(keepAlive);
  if (settled.action === "exit") {
    process.stderr.write(`${settled.line}\n`);
    process.exit(settled.code);
  }
  process.exit(1);
}
