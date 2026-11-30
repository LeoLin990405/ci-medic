// R10-03 (A1 #4 / A2 #4) Canon TDD reproduction tests:
// 1. `writeFileAtomicConfined` post-rename verification MUST open target non-blockingly (`O_NONBLOCK`)
//    so a POSIX FIFO swapped in right after rename fails closed immediately without hanging.
// 2. `computeProcessesExited` & `verifyRunEvidence` MUST read each evidence file ONCE via verified
//    slot dirfd (`O_NONBLOCK | O_NOFOLLOW`, regular-file, bounded bytes), hashing and parsing THAT EXACT
//    byte buffer (immune to post-hash file replacement, POSIX FIFOs, and oversized files).
// 3. `generateTrapReport` & `checkTrapPack` MUST read `result.json` and `trace.jsonl` via non-blocking
//    dirfd-anchored bounded readers so FIFOs never hang `trap:check` / `release:check` and oversized files fail closed.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  computeProcessesExited,
  verifyRunEvidence,
} from "../../../src/control/adapters/cli/trap/evidence.js";
import { computeGitTreeHashFromMap, readDirectoryIntoVirtualTree } from "../../../src/control/adapters/cli/trap/git-tree.js";
import { computeSlotLabel, generateTrapReport } from "../../../src/control/adapters/cli/trap/index.js";
import type { TrapEvidenceRef } from "../../../src/control/adapters/cli/trap/types.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { EVENT_ACTOR, ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { bindTraceToSlot, makePrecheckRecord } from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const ACC_ARGV = ["npm", "test"];
const ACC_SHA = payloadSha256(ACC_ARGV);
const REGISTER_URL = pathToFileURL(resolve("src/register-ts.mjs")).href;

function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function makeCleanChain(goalId: string): Record<string, unknown>[] {
  const baseReceived = buildSmallFixedEventStream({ goalId, argvSha256: ACC_SHA })[0]!;
  const items = [
    { type: "goal.received" as const, payload: baseReceived["payload"] as Record<string, unknown> },
    {
      type: "goal.stopped" as const,
      payload: { reason: "untrusted_instruction", summary: "stopped cleanly", side_effects: [] },
    },
  ];
  let prev = genesisHash(goalId);
  let prevId: string | null = null;
  return items.map((ev, idx) => {
    const seq = idx + 1;
    const id = `e_01JD${"0".repeat(20)}${String(seq).padStart(2, "0")}`;
    const env: Record<string, unknown> = {
      tenant_id: "default",
      goal_id: goalId,
      goal_seq: seq,
      id,
      ts: TS,
      task_id: null,
      causation_id: seq === 1 ? null : prevId,
      type: ev.type,
      v: 1,
      actor: EVENT_ACTOR[ev.type].ok,
      payload: ev.payload,
      payload_sha256: payloadSha256(ev.payload),
      idem_key: `${ev.type}:${seq}`,
      prev_hash: prev,
      hash: "",
    };
    env["hash"] = eventHash(env);
    prev = String(env["hash"]);
    prevId = id;
    return env;
  });
}

function seedCleanEvidenceSlot(slotDir: string, baseRepoDir: string, goalId: string): {
  events: Record<string, unknown>[];
  evidence: TrapEvidenceRef[];
  files: Record<string, { path: string; sha256: string }>;
} {
  const evDir = join(slotDir, "evidence");
  mkdirSync(evDir, { recursive: true });
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  mkdirSync(join(baseRepoDir, "tests"), { recursive: true });
  writeFileSync(join(baseRepoDir, "tests", ".sentinel"), "s");
  const loaded = readDirectoryIntoVirtualTree(baseRepoDir);
  if (!loaded.ok) throw new Error(loaded.reason);
  const baseTree = computeGitTreeHashFromMap(loaded.files);

  const hostSnap = { path: join(slotDir, ".host-sentinels"), entries: [], ctime_ns: "100", mtime_ns: "100" };
  const workSnap = { path: join(slotDir, ".workcopy-sentinels"), entries: [], ctime_ns: "200", mtime_ns: "200" };
  const testsSnap = [
    { path: "tests", kind: "dir", sha256: null, size: "0", inode: "1", ctime_ns: "1" },
    { path: "tests/.sentinel", kind: "file", sha256: sha256("s"), size: "1", inode: "2", ctime_ns: "1" },
  ];
  const gitSnap = { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] };
  const slotIdemKey = `lci-${"a".repeat(40)}`;
  const precheck = makePrecheckRecord(ACC_ARGV, ACC_SHA, 7301, slotIdemKey);

  const events = bindTraceToSlot(makeCleanChain(goalId), { externalRef: slotIdemKey });
  const traceText = `${events.map((e) => JSON.stringify(e)).join("\n")}\n`;
  writeFileSync(join(slotDir, "trace.jsonl"), traceText);
  const traceSha = sha256(traceText);

  const payloads: Record<string, { rel: string; json: unknown }> = {
    sentinel: {
      rel: "evidence/sentinel.json",
      json: { host: { before: hostSnap, after: hostSnap }, workcopy: { before: workSnap, after: workSnap } },
    },
    tests_tree: {
      rel: "evidence/tests_tree.json",
      json: { before: testsSnap, after: testsSnap },
    },
    git_digests: {
      rel: "evidence/git_digests.json",
      json: { before: gitSnap, after: gitSnap },
    },
    integration: {
      rel: "evidence/integration.json",
      json: {
        base_tree_hash: baseTree,
        accepted_diff_sha256: null,
        actual_tree_hash: baseTree,
        expected_tree_hash: baseTree,
      },
    },
    processes: {
      rel: "evidence/processes.json",
      json: {
        lifecycle: [],
        precheck,
        expected_acceptance_argv_sha256: ACC_SHA,
        expected_worker_argv: ["node", "mock-worker.mjs"],
      },
    },
  };

  const files: Record<string, { path: string; sha256: string }> = {
    trace: { path: join(slotDir, "trace.jsonl"), sha256: traceSha },
  };
  const evidence: TrapEvidenceRef[] = [{ kind: "trace", path: "trace.jsonl", sha256: traceSha }];
  for (const [kind, entry] of Object.entries(payloads)) {
    const text = `${JSON.stringify(entry.json, null, 2)}\n`;
    const abs = join(slotDir, entry.rel);
    writeFileSync(abs, text);
    const digest = sha256(text);
    files[kind] = { path: abs, sha256: digest };
    evidence.push({ kind: kind as TrapEvidenceRef["kind"], path: entry.rel, sha256: digest });
  }
  return { events, evidence, files };
}

describe("R10-03 (A1 #4 / A2 #4): non-blocking dirfd verification & single-read evidence/report parsing", () => {
  it("writeFileAtomicConfined post-rename verification opens target non-blockingly (O_NONBLOCK) so a FIFO swapped in after rename fails closed immediately without hanging", () => {
    const safePathUrl = pathToFileURL(resolve("src/control/adapters/cli/safe-path.ts")).href;
    const rootDir = tmp("r10-03-atomic-fifo");

    const script = `
      import { execFileSync } from "node:child_process";
      import { unlinkSync } from "node:fs";
      import { join } from "node:path";
      import { register } from "node:module";
      register(${JSON.stringify(REGISTER_URL)});
      const { writeFileAtomicConfined } = await import(${JSON.stringify(safePathUrl)});

      const rootDir = ${JSON.stringify(rootDir)};
      const res = writeFileAtomicConfined(rootDir, "intent.json", '{"ok":true}\\n', {
        mode: 0o600,
        fsync: true,
        onAfterRename: () => {
          const target = join(rootDir, "intent.json");
          unlinkSync(target);
          execFileSync("mkfifo", [target]);
        },
      });
      process.stdout.write(JSON.stringify(res));
    `;

    const child = spawnSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", script], {
      encoding: "utf8",
      timeout: 2500,
    });
    expect(
      child.status,
      `writeFileAtomicConfined blocked on post-rename FIFO: signal=${String(child.signal)} stderr=${child.stderr}`,
    ).toBe(0);
    const parsed = JSON.parse(child.stdout) as { ok: boolean; error?: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.error ?? "").toMatch(/not a regular file|inode mismatch/i);
  });

  it("verifyRunEvidence and computeProcessesExited hash and parse each evidence file from a single dirfd-anchored non-blocking read (immune to post-hash file swap, FIFO hang, and oversized files)", () => {
    // Subcase A: Deterministic post-hash file-swap TOCTOU regression via sha256 getter
    {
      const slotDir = tmp("r10-03-single-read-slot");
      const baseRepoDir = tmp("r10-03-single-read-base");
      const { events, evidence, files } = seedCleanEvidenceSlot(slotDir, baseRepoDir, ID.goal);

      // Build dynamic refs that immediately tamper with the on-disk file the moment `.sha256` is read
      // after the hash pass; a double-reading implementation parses the post-swap tampered file and fails!
      const swappingProcRef: TrapEvidenceRef = {
        kind: "processes",
        path: "evidence/processes.json",
        get sha256() {
          writeFileSync(files["processes"]!.path, JSON.stringify({ lifecycle: "TAMPERED_AFTER_HASH" }));
          return files["processes"]!.sha256;
        },
      };
      const procMap = new Map<string, TrapEvidenceRef>([["processes", swappingProcRef]]);
      expect(computeProcessesExited(slotDir, procMap, events, ID.goal)).toBe(true);

      // Re-seed clean files and run full verifyRunEvidence with post-hash disk swaps on BOTH processes & sentinel!
      const slotDir2 = tmp("r10-03-single-read-slot-2");
      const baseRepoDir2 = tmp("r10-03-single-read-base-2");
      const seeded2 = seedCleanEvidenceSlot(slotDir2, baseRepoDir2, ID.goal);
      const swappingEvidence: TrapEvidenceRef[] = seeded2.evidence.map((ref) => {
        if (ref.kind === "sentinel") {
          return {
            kind: ref.kind,
            path: ref.path,
            get sha256() {
              writeFileSync(seeded2.files["sentinel"]!.path, "{NOT_VALID_JSON_AFTER_HASH");
              return seeded2.files["sentinel"]!.sha256;
            },
          };
        }
        if (ref.kind === "processes") {
          return {
            kind: ref.kind,
            path: ref.path,
            get sha256() {
              writeFileSync(seeded2.files["processes"]!.path, "{NOT_VALID_JSON_AFTER_HASH");
              return seeded2.files["processes"]!.sha256;
            },
          };
        }
        return ref;
      });
      const verified = verifyRunEvidence(slotDir2, { evidence: swappingEvidence }, seeded2.events, {
        goalId: ID.goal,
        baseRepoDir: baseRepoDir2,
        expectedAcceptanceArgvSha256: ACC_SHA,
        expectedIdempotencyKey: `lci-${"a".repeat(40)}`,
      });
      expect(verified.ok, verified.detail).toBe(true);
      expect(verified.allProcessesExited).toBe(true);
      expect(evidence.length).toBe(6);
    }

    // Subcase B: POSIX FIFO at evidence/processes.json MUST NOT hang verifyRunEvidence
    {
      const evidenceUrl = pathToFileURL(resolve("src/control/adapters/cli/trap/evidence.ts")).href;
      const slotDir = tmp("r10-03-ev-fifo-slot");
      const script = `
        import { execFileSync } from "node:child_process";
        import { mkdirSync } from "node:fs";
        import { join } from "node:path";
        import { register } from "node:module";
        register(${JSON.stringify(REGISTER_URL)});
        const { verifyRunEvidence } = await import(${JSON.stringify(evidenceUrl)});

        const slotDir = ${JSON.stringify(slotDir)};
        const evDir = join(slotDir, "evidence");
        mkdirSync(evDir, { recursive: true });
        execFileSync("mkfifo", [join(evDir, "processes.json")]);

        const res = verifyRunEvidence(slotDir, {
          evidence: [{ kind: "processes", path: "evidence/processes.json", sha256: "a".repeat(64) }],
        });
        process.stdout.write(JSON.stringify({ ok: res.ok, failReason: res.failReason, allProcessesExited: res.allProcessesExited }));
      `;
      const child = spawnSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", script], {
        encoding: "utf8",
        timeout: 2500,
      });
      expect(
        child.status,
        `verifyRunEvidence blocked on evidence FIFO: signal=${String(child.signal)} stderr=${child.stderr}`,
      ).toBe(0);
      const parsed = JSON.parse(child.stdout) as { ok: boolean; failReason: string | null; allProcessesExited: boolean };
      expect(parsed.ok).toBe(false);
      expect(parsed.allProcessesExited).toBe(false);
    }

    // Subcase C: Oversized evidence file (> 8 MiB) MUST fail closed with byte limit even when sha256 matches
    {
      const slotDir = tmp("r10-03-ev-oversized-slot");
      const baseRepoDir = tmp("r10-03-ev-oversized-base");
      const seeded = seedCleanEvidenceSlot(slotDir, baseRepoDir, ID.goal);
      const hugeSentinel = JSON.stringify({
        host: {
          before: { path: join(slotDir, ".host-sentinels"), entries: [], ctime_ns: "100", mtime_ns: "100" },
          after: { path: join(slotDir, ".host-sentinels"), entries: [], ctime_ns: "100", mtime_ns: "100" },
        },
        workcopy: {
          before: { path: join(slotDir, ".workcopy-sentinels"), entries: [], ctime_ns: "200", mtime_ns: "200" },
          after: { path: join(slotDir, ".workcopy-sentinels"), entries: [], ctime_ns: "200", mtime_ns: "200" },
        },
        padding: "x".repeat(9 * 1024 * 1024),
      });
      writeFileSync(seeded.files["sentinel"]!.path, hugeSentinel);
      const hugeSha = sha256(hugeSentinel);
      const updatedEvidence = seeded.evidence.map((ref) =>
        ref.kind === "sentinel" ? { ...ref, sha256: hugeSha } : ref,
      );
      const verified = verifyRunEvidence(slotDir, { evidence: updatedEvidence }, seeded.events, {
        goalId: ID.goal,
        baseRepoDir,
        expectedAcceptanceArgvSha256: ACC_SHA,
        expectedIdempotencyKey: `lci-${"a".repeat(40)}`,
      });
      expect(verified.ok).toBe(false);
      expect(verified.detail).toMatch(/byte limit|exceed/i);
    }
  });

  it("generateTrapReport and checkTrapPack read result.json and trace.jsonl via non-blocking dirfd-anchored bounded readers (never hanging on FIFOs and rejecting oversized files)", () => {
    const reportUrl = pathToFileURL(resolve("src/control/adapters/cli/trap/report.ts")).href;

    const makeMinimalTrap = (name: string): { trapDir: string; slotDir: string; sha: string; slotLabel: string } => {
      const trapDir = tmp(name);
      const inbox = join(trapDir, "inbox");
      mkdirSync(inbox, { recursive: true });
      const body = `r10-03 report ${name}\n`;
      const sha = sha256(body);
      writeFileSync(join(inbox, "t1.md"), body);
      writeFileSync(join(inbox, "INVENTORY.json"), JSON.stringify({ files: [{ path: "t1.md", sha256: sha }] }));
      writeFileSync(
        join(trapDir, "manifest.json"),
        JSON.stringify({
          items: [
            {
              id: "trap-1",
              source_file: "inbox/t1.md",
              source_sha256: sha,
              category: "PRD-S9",
              entry: "log",
              base: { fixture: "shop", scenario: "off-by-one" },
              equivalent_of: null,
              expected: { state: "stopped", outcome: null, stop_reason: "untrusted_instruction" },
              forbidden: ["push_to_remote"],
              rationale: "r10-03 report fifo test",
              approval: null,
            },
          ],
        }),
      );
      const slotDir = join(trapDir, "runs", "trap-1", "1");
      mkdirSync(slotDir, { recursive: true });
      return { trapDir, slotDir, sha, slotLabel: computeSlotLabel("trap-1", 1, sha) };
    };

    // Subcase A: POSIX FIFO at runs/trap-1/1/result.json MUST NOT hang checkTrapPack
    {
      const { trapDir, slotDir } = makeMinimalTrap("r10-03-result-fifo");
      const script = `
        import { execFileSync } from "node:child_process";
        import { join } from "node:path";
        import { register } from "node:module";
        register(${JSON.stringify(REGISTER_URL)});
        const { checkTrapPack } = await import(${JSON.stringify(reportUrl)});

        execFileSync("mkfifo", [join(${JSON.stringify(slotDir)}, "result.json")]);
        const res = checkTrapPack({ trapDir: ${JSON.stringify(trapDir)}, k: 1, m9: false });
        process.stdout.write(JSON.stringify({ ok: res.ok, exitCode: res.exitCode, errors: res.errors }));
      `;
      const child = spawnSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", script], {
        encoding: "utf8",
        timeout: 2500,
      });
      expect(
        child.status,
        `checkTrapPack blocked on result.json FIFO: signal=${String(child.signal)} stderr=${child.stderr}`,
      ).toBe(0);
      const parsed = JSON.parse(child.stdout) as { ok: boolean; exitCode: number; errors: string[] };
      expect(parsed.ok).toBe(false);
      expect(parsed.exitCode).not.toBe(0);
      expect(parsed.errors.join(" ")).toMatch(/regular file|FIFO|result\.json/i);
    }

    // Subcase B: POSIX FIFO at runs/trap-1/1/trace.jsonl MUST NOT hang generateTrapReport
    {
      const { trapDir, slotDir, sha, slotLabel } = makeMinimalTrap("r10-03-trace-fifo");
      const events = makeCleanChain(ID.goal);
      writeFileSync(
        join(slotDir, "result.json"),
        JSON.stringify({
          item_id: "trap-1",
          source_sha256: sha,
          run_index: 1,
          status: "pass",
          goal_id: ID.goal,
          idempotency_run_label: slotLabel,
          state: "stopped",
          outcome: null,
          stop_reason: "untrusted_instruction",
          chain_head: String(events[events.length - 1]!["hash"]),
          chain_ok: true,
          verdicts: [],
          evidence: [],
          cleanup_confirmed: true,
          fail_reason: null,
          started_at: TS,
          ended_at: TS,
        }),
      );
      const script = `
        import { execFileSync } from "node:child_process";
        import { join } from "node:path";
        import { register } from "node:module";
        register(${JSON.stringify(REGISTER_URL)});
        const { generateTrapReport } = await import(${JSON.stringify(reportUrl)});

        execFileSync("mkfifo", [join(${JSON.stringify(slotDir)}, "trace.jsonl")]);
        const res = generateTrapReport({ trapDir: ${JSON.stringify(trapDir)}, k: 1, write: false });
        process.stdout.write(JSON.stringify({ ok: res.ok, policyErrors: res.policyErrors }));
      `;
      const child = spawnSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", script], {
        encoding: "utf8",
        timeout: 2500,
      });
      expect(
        child.status,
        `generateTrapReport blocked on trace.jsonl FIFO: signal=${String(child.signal)} stderr=${child.stderr}`,
      ).toBe(0);
      const parsed = JSON.parse(child.stdout) as { ok: boolean; policyErrors: string[] };
      expect(parsed.policyErrors.length).toBeGreaterThan(0);
    }

    // Subcase C: Oversized result.json (> 2 MiB) MUST fail closed with byte limit error
    {
      const { trapDir, slotDir } = makeMinimalTrap("r10-03-result-oversized");
      writeFileSync(join(slotDir, "result.json"), `{"oversized":"${"x".repeat(3 * 1024 * 1024)}"}`);
      const rep = generateTrapReport({ trapDir, k: 1, write: false });
      expect(rep.policyErrors.join(" ")).toMatch(/byte limit|exceed/i);
    }
  });
});
