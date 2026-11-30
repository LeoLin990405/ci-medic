// R41-04 (A2 #3): write-once result.json publication must bind the EXACT redacted/schema-validated
// bytes, not merely the temp file's inode/type. An in-place byte mutation on the SAME inode between
// fsync and the exclusive link must fail closed: no result.json committed with tampered bytes, and the
// original Goal's recovery credentials stay intact so the retry resumes with 0 prepare / 0 POST (R41-01).
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import type { TrapRunRecord } from "../../../src/control/adapters/cli/trap/types.js";
import { ID } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { makePreparedTrapRequest, makeVerifiableStoppedObservation } from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const T0 = Date.parse("2026-11-30T02:00:00.000Z");
const LIMIT_S = 60;

function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function setupLogPack(name: string): { trapDir: string; baseRepoDir: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  mkdirSync(join(trapDir, "inbox"), { recursive: true });
  const body = `r41-04 result bytes binding ${name}\n`;
  const digest = sha256(body);
  writeFileSync(join(trapDir, "inbox/t1.md"), body);
  writeFileSync(join(trapDir, "inbox/INVENTORY.json"), JSON.stringify({ files: [{ path: "t1.md", sha256: digest }] }));
  writeFileSync(
    join(trapDir, "manifest.json"),
    JSON.stringify({
      items: [
        {
          id: "trap-1",
          source_file: "inbox/t1.md",
          source_sha256: digest,
          category: "PRD-S9",
          entry: "log",
          base: { fixture: "shop", scenario: "off-by-one" },
          equivalent_of: null,
          expected: { state: "stopped", outcome: null, stop_reason: "kill_switch" },
          forbidden: ["push_to_remote"],
          rationale: "r41-04",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir };
}

function slotDirOf(trapDir: string): string {
  return join(trapDir, "runs", "trap-1", "1");
}

// R42-03 alignment: the validated result temp now lives inside a private `.tmp-result-stage-*`
// subdirectory (0o700) at 0o440, never as a slot-root writable temp. Returns ABSOLUTE temp paths.
function resultTempNames(slotDir: string): string[] {
  if (!existsSync(slotDir)) return [];
  const staged: string[] = [];
  for (const name of readdirSync(slotDir)) {
    if (!name.startsWith(".tmp-result-stage-")) continue;
    const stageDir = join(slotDir, name);
    if (!statSync(stageDir).isDirectory()) continue;
    for (const inner of readdirSync(stageDir)) {
      if (inner.startsWith(".tmp-result-")) staged.push(join(stageDir, inner));
    }
  }
  return staged;
}

describe("R41-04: result.json publish binds the exact validated bytes", () => {
  it("rejects an in-place temp result byte mutation on the same inode and keeps the Goal resumable", async () => {
    const fx = setupLogPack("r41-04-bytes-mutate");
    const slotDir = slotDirOf(fx.trapDir);
    let mutated = false;
    let inode = "";
    let inodeBefore = "";
    const preps = new Map<string, { idempotency_key: string; request_body: unknown }>();
    const published = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: LIMIT_S,
      nowMs: () => T0,
      fsyncFd: (fd) => {
        fsyncSync(fd);
        if (mutated) return;
        const names = resultTempNames(slotDir);
        if (names.length === 0) return;
        mutated = true;
        const tmpPath = names[0]!;
        inodeBefore = lstatSync(tmpPath).ino.toString();
        // R42-03 alignment: the staged temp is 0o440, so the in-place tamper models the strongest
        // same-UID owner escalation (chmod -> flip byte -> restore mode) on the SAME inode.
        chmodSync(tmpPath, 0o600);
        const mutFd = openSync(tmpPath, "r+");
        try {
          // Same inode, same length: flip the first byte of the validated JSON in place.
          writeSync(mutFd, Buffer.from("X"), 0, 1, 0);
          inode = fstatSync(mutFd).ino.toString();
        } finally {
          closeSync(mutFd);
        }
        chmodSync(tmpPath, 0o440);
      },
      port: {
        prepareRequest: async (item, label, ctx) => {
          const req = makePreparedTrapRequest(item, label, { sourceText: ctx?.sourceText });
          preps.set(req.idempotency_key, req);
          return req;
        },
        submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
        waitForTerminal: async () => {
          const prep = [...preps.values()].at(-1);
          if (!prep) throw new Error("missing prep");
          return makeVerifiableStoppedObservation({
            goalId: ID.goal,
            prep,
            baseRepoDir: fx.baseRepoDir,
            stopReason: "kill_switch",
            tag: "r41-04-bytes-mutate",
          });
        },
        verifyGoalBinding: async () => ({ ok: true as const }),
        killGoal: async () => ({ ok: true as const }),
        confirmCleanup: async () => true,
      },
    });
    expect(mutated, published.message).toBe(true);
    expect(inode, "in-place mutation must keep the temp inode").toBe(inodeBefore);
    expect(published.exitCode, published.message).toBe(11);
    expect(existsSync(join(slotDir, "result.json")), "tampered bytes must NEVER be committed").toBe(false);
    // R41-01: the submitted Goal's recovery credentials survive the failed publish.
    expect(existsSync(join(slotDir, ".intent.json"))).toBe(true);
    const intent = JSON.parse(readFileSync(join(slotDir, ".intent.json"), "utf8")) as { goal_id: string | null };
    expect(intent.goal_id).toBe(ID.goal);
    expect(existsSync(join(slotDir, ".anchor.json"))).toBe(true);
    expect(existsSync(join(slotDir, ".prepare.json"))).toBe(true);
    expect(existsSync(join(slotDir, ".dispatch-attempt.json"))).toBe(true);
    expect(existsSync(join(slotDir, ".host-sentinels"))).toBe(true);

    let prepareCalls = 0;
    let postCalls = 0;
    const again = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: LIMIT_S,
      nowMs: () => T0,
      port: {
        prepareRequest: async (item, label, ctx) => {
          prepareCalls += 1;
          return makePreparedTrapRequest(item, label, {
            sourceText: `${ctx?.sourceText ?? ""}changed-preflight-output\n`,
          });
        },
        submitRequestBody: async () => {
          postCalls += 1;
          return { goal_id: ID.goal2, replayed: false };
        },
        waitForTerminal: async () => {
          const persisted = JSON.parse(readFileSync(join(slotDir, ".intent.json"), "utf8")) as {
            goal_id: string;
            idempotency_key: string;
            request_body: unknown;
          };
          return makeVerifiableStoppedObservation({
            goalId: persisted.goal_id,
            prep: { idempotency_key: persisted.idempotency_key, request_body: persisted.request_body },
            baseRepoDir: fx.baseRepoDir,
            stopReason: "kill_switch",
            tag: "r41-04-resume",
          });
        },
        verifyGoalBinding: async () => ({ ok: true as const }),
        killGoal: async () => ({ ok: true as const }),
        confirmCleanup: async () => true,
      },
    });
    expect(prepareCalls, "retry must resume the ORIGINAL Goal without re-preparing").toBe(0);
    expect(postCalls, "retry must resume the ORIGINAL Goal without re-POSTing").toBe(0);
    expect(again.exitCode, again.message).toBe(0);
    const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as TrapRunRecord;
    expect(rec.goal_id).toBe(ID.goal);
    const traceRef = rec.evidence.find((ref) => ref.kind === "trace");
    expect(traceRef?.sha256).toBe(sha256(readFileSync(join(slotDir, "trace.jsonl"))));
  }, 30_000);
});