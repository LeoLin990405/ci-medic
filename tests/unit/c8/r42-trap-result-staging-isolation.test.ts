// R42-03 (A1 #3 + A2 #2): the write-once result.json commit must cross the linkSync boundary from an
// ISOLATED staging boundary: a private 0o700 staging subdirectory pinned by the publisher, holding the
// validated temp at 0o440 (no write bits) before the final identity+byte verification and link. A direct
// in-place write open at the commit boundary must be refused; even a same-UID owner escalation
// (chmod -> flip byte -> restore mode) must be caught BEFORE linkSync with ZERO result.json visible and
// ZERO deletion of the submit credentials, and the retry must resume the ORIGINAL Goal (0 prepare/0 POST).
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
const T0 = Date.parse("2026-11-30T04:00:00.000Z");
const LIMIT_S = 60;

function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function setupLogPack(name: string): { trapDir: string; baseRepoDir: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  mkdirSync(join(trapDir, "inbox"), { recursive: true });
  const body = `r42-03 result staging isolation ${name}\n`;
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
          rationale: "r42-03",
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

/** Locate the result temp in the isolated staging layout, falling back to the legacy slot-root layout. */
function findResultTemp(slotDir: string): { stageDir: string | null; tmpPath: string } | null {
  if (!existsSync(slotDir)) return null;
  for (const name of readdirSync(slotDir)) {
    if (!name.startsWith(".tmp-result-stage-")) continue;
    const stageDir = join(slotDir, name);
    if (!statSync(stageDir).isDirectory()) continue;
    const inner = readdirSync(stageDir).filter((f) => f.startsWith(".tmp-result-"));
    if (inner.length > 0) return { stageDir, tmpPath: join(stageDir, inner[0]!) };
  }
  const direct = readdirSync(slotDir).filter(
    (f) => f.startsWith(".tmp-result-") && !f.startsWith(".tmp-result-stage-") && statSync(join(slotDir, f)).isFile(),
  );
  if (direct.length > 0) return { stageDir: null, tmpPath: join(slotDir, direct[0]!) };
  return null;
}

describe("R42-03: result.json crosses the commit boundary only from isolated read-only staging", () => {
  it("refuses a boundary in-place tamper with zero result visibility and keeps the original Goal resumable", async () => {
    const fx = setupLogPack("r42-03-boundary");
    const slotDir = slotDirOf(fx.trapDir);
    let boundaryDone = false;
    let stageDir: string | null = null;
    let stageMode = -1;
    let tempMode = -1;
    let directWriteOpenSucceeded = false;
    let inodeBefore = "";
    let inodeAfter = "";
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
        if (boundaryDone) return;
        const found = findResultTemp(slotDir);
        if (!found) return;
        boundaryDone = true;
        stageDir = found.stageDir;
        stageMode = found.stageDir !== null ? statSync(found.stageDir).mode & 0o777 : -1;
        tempMode = lstatSync(found.tmpPath).mode & 0o777;
        inodeBefore = lstatSync(found.tmpPath).ino.toString();
        // The plain in-place write primitive must already be refused at the commit boundary.
        try {
          const directFd = openSync(found.tmpPath, "r+");
          closeSync(directFd);
          directWriteOpenSucceeded = true;
        } catch {
          directWriteOpenSucceeded = false;
        }
        // Strongest same-UID escalation: owner chmod -> flip one byte in place -> restore the mode.
        chmodSync(found.tmpPath, 0o600);
        const mutFd = openSync(found.tmpPath, "r+");
        try {
          writeSync(mutFd, Buffer.from("X"), 0, 1, 0);
          inodeAfter = fstatSync(mutFd).ino.toString();
        } finally {
          closeSync(mutFd);
        }
        chmodSync(found.tmpPath, 0o440);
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
            tag: "r42-03-boundary",
          });
        },
        verifyGoalBinding: async () => ({ ok: true as const }),
        killGoal: async () => ({ ok: true as const }),
        confirmCleanup: async () => true,
      },
    });
    expect(boundaryDone, published.message).toBe(true);
    expect(stageDir, "the validated temp must be staged inside a private staging subdirectory").not.toBeNull();
    expect(stageMode, "the staging subdirectory must be a private 0o700 directory").toBe(0o700);
    expect(tempMode, "the staged temp must be read-only (0o440) before the commit boundary").toBe(0o440);
    expect(
      directWriteOpenSucceeded,
      "a direct write open on the staged temp must be refused at the commit boundary",
    ).toBe(false);
    expect(inodeAfter, "the escalation tamper must stay on the SAME inode").toBe(inodeBefore);
    expect(published.exitCode, published.message).toBe(11);
    expect(existsSync(join(slotDir, "result.json")), "tampered bytes must NEVER become visible at result.json").toBe(false);
    expect(
      readdirSync(slotDir).filter((name) => name.startsWith(".tmp-result-stage-")),
      "the failed commit must clean up its own staging directory",
    ).toEqual([]);
    // R41-01: ZERO deletion of the submitted Goal's recovery credentials.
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
            tag: "r42-03-resume",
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
