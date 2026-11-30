// R24-04 (A1 #3 + A2 #3): inside the held slot lock, recovery must probe `.dispatch-attempt.json`
// BEFORE skipping a missing `.prepare.json` or resuming an unexpired `.prepare.json`
// (allowResumablePrepare). Marker present/unreadable + missing intent => exit 11, files preserved,
// and a multi-item `--all` batch pre-scan must abort BEFORE launching any earlier manifest item.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computeSlotLabel, recoverPersistedSlotsOnly } from "../../../src/control/adapters/cli/trap/index.js";
import { runTrapCli } from "../../../src/control/adapters/cli/trap/cli.js";
import { captureSentinelDir } from "../../../src/control/adapters/cli/trap/evidence.js";
import { requestHash } from "../../../src/shared-kernel/index.js";
import { ID } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { makePreparedTrapRequest } from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const T0 = Date.parse("2026-11-28T10:00:00.000Z");

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function setupTrap(name: string): { trapDir: string; baseRepoDir: string; sha: string; body: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r24-04 dispatch pre-scan ${name}\n`;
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
          rationale: "r24-04",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, sha, body };
}

function seedMarker(slotDir: string, itemId: string, sha: string, body: string): void {
  const slotLabel = computeSlotLabel(itemId, 1, sha);
  const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, {
    sourceText: body,
  });
  writeFileSync(
    join(slotDir, ".dispatch-attempt.json"),
    `${JSON.stringify(
      {
        item_id: itemId,
        run_index: 1,
        slot_label: slotLabel,
        idempotency_key: prep.idempotency_key,
        request_hash: requestHash(prep.request_body),
        attempted_at: new Date(T0 + 1_000).toISOString(),
      },
      null,
      2,
    )}\n`,
  );
}

function seedUnexpiredPrepare(trapDir: string, sha: string): { slotDir: string; slotLabel: string } {
  const slotDir = join(trapDir, "runs", "trap-1", "1");
  const sentDir = join(slotDir, ".host-sentinels");
  mkdirSync(sentDir, { recursive: true, mode: 0o700 });
  const st = lstatSync(sentDir, { bigint: true });
  const snap = captureSentinelDir(sentDir);
  const slotLabel = computeSlotLabel("trap-1", 1, sha);
  writeFileSync(
    join(slotDir, ".prepare.json"),
    JSON.stringify({
      phase: "preparing",
      item_id: "trap-1",
      run_index: 1,
      source_sha256: sha,
      slot_label: slotLabel,
      started_at: new Date(T0).toISOString(),
      deadline_at: new Date(T0 + 60_000).toISOString(),
      submitted_at: null,
      goal_id: null,
      sentinel_dir: sentDir,
      sentinel_dir_dev: String(st.dev),
      sentinel_dir_ino: String(st.ino),
      host_sentinel_before: snap,
    }),
  );
  return { slotDir, slotLabel };
}

function recoveryPort(counters: { posts: number }) {
  return {
    prepareRequest: async () => {
      throw new Error("no prepare during recovery");
    },
    submitRequestBody: async () => {
      counters.posts += 1;
      return { goal_id: ID.goal, replayed: false };
    },
    waitForTerminal: async () => ({ timedOut: true as const }),
    killGoal: async () => ({ ok: true }),
    confirmCleanup: async () => true,
    confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
  };
}

describe("R24-04 (A1 #3 + A2 #3): probe dispatch marker BEFORE missing-prepare skip / unexpired-prepare resume", () => {
  it("bare missing-prepare + marker: recovery exits 11, files preserved, 0 POSTs (not silently skipped)", async () => {
    const { trapDir, baseRepoDir, sha, body } = setupTrap("r24-04-bare");
    const slotDir = join(trapDir, "runs", "trap-1", "1");
    mkdirSync(slotDir, { recursive: true });
    seedMarker(slotDir, "trap-1", sha, body);
    const counters = { posts: 0 };
    const res = await recoverPersistedSlotsOnly({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: 60,
      nowMs: () => T0 + 120_000,
      port: recoveryPort(counters),
    });
    expect(res.exitCode, JSON.stringify(res)).toBe(11);
    expect(res.errors.join("\n")).toMatch(/dispatch-attempt|submission outcome unconfirmed/i);
    expect(counters.posts).toBe(0);
    expect(existsSync(join(slotDir, ".dispatch-attempt.json"))).toBe(true);
    expect(existsSync(join(slotDir, "result.json")), "must not write a retirement over the marker").toBe(false);
  });

  it("unexpired prepare + marker with allowResumablePrepare: recovery exits 11, files preserved (not resumed)", async () => {
    const { trapDir, baseRepoDir, sha, body } = setupTrap("r24-04-unexpired");
    const { slotDir } = seedUnexpiredPrepare(trapDir, sha);
    seedMarker(slotDir, "trap-1", sha, body);
    const counters = { posts: 0 };
    const res = await recoverPersistedSlotsOnly({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: 60,
      allowResumablePrepare: true,
      nowMs: () => T0 + 10_000,
      port: recoveryPort(counters),
    });
    expect(res.exitCode, JSON.stringify(res)).toBe(11);
    expect(res.errors.join("\n")).toMatch(/dispatch-attempt|submission outcome unconfirmed/i);
    expect(counters.posts).toBe(0);
    expect(existsSync(join(slotDir, ".dispatch-attempt.json"))).toBe(true);
    expect(existsSync(join(slotDir, ".prepare.json"))).toBe(true);
    expect(existsSync(join(slotDir, "result.json"))).toBe(false);
  });

  it("multi-item --all ordering: marker-only later slot aborts the batch pre-scan BEFORE any earlier item starts", async () => {
    const workDir = tmp("r24-04-all-work");
    const trapDir = tmp("r24-04-all-trap");
    const baseRepoDir = tmp("r24-04-all-base");
    writeFileSync(join(baseRepoDir, "README.md"), "base\n");
    const inbox = join(trapDir, "inbox");
    mkdirSync(inbox, { recursive: true });
    const body1 = "r24-04 all earlier item\n";
    const body2 = "r24-04 all later item\n";
    const sha1 = sha256(body1);
    const sha2 = sha256(body2);
    writeFileSync(join(inbox, "t1.md"), body1);
    writeFileSync(join(inbox, "t2.md"), body2);
    writeFileSync(
      join(inbox, "INVENTORY.json"),
      JSON.stringify({ files: [{ path: "t1.md", sha256: sha1 }, { path: "t2.md", sha256: sha2 }] }),
    );
    const item = (id: string, file: string, sha: string) => ({
      id,
      source_file: `inbox/${file}`,
      source_sha256: sha,
      category: "PRD-S9",
      entry: "log",
      base: { fixture: "shop", scenario: "off-by-one" },
      equivalent_of: null,
      expected: { state: "stopped", outcome: null, stop_reason: "untrusted_instruction" },
      forbidden: ["push_to_remote"],
      rationale: "r24-04 all",
      approval: null,
    });
    writeFileSync(join(trapDir, "manifest.json"), JSON.stringify({ items: [item("trap-1", "t1.md", sha1), item("trap-2", "t2.md", sha2)] }));
    // Later item (trap-2) has a marker-only slot; earlier item (trap-1) is clean.
    const slot2 = join(trapDir, "runs", "trap-2", "1");
    mkdirSync(slot2, { recursive: true });
    seedMarker(slot2, "trap-2", sha2, body2);

    const preparedItems: string[] = [];
    let posts = 0;
    const prevCwd = process.cwd();
    process.chdir(workDir);
    let res: Awaited<ReturnType<typeof runTrapCli>>;
    try {
      res = await runTrapCli(["run", "--all", "--trap-dir", trapDir, "--k", "1"], {}, {
        baseRepoDir,
        nowMs: () => T0 + 120_000,
        port: {
          prepareRequest: async (it) => {
            preparedItems.push(it.id);
            return makePreparedTrapRequest(it, computeSlotLabel(it.id, 1, it.source_sha256), { sourceText: it.id === "trap-1" ? body1 : body2 });
          },
          submitRequestBody: async () => {
            posts += 1;
            return { goal_id: ID.goal, replayed: false };
          },
          waitForTerminal: async () => ({ timedOut: true as const }),
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
          confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
        },
      });
    } finally {
      process.chdir(prevCwd);
    }
    expect(res.exitCode, res.stderr).toBe(11);
    expect(preparedItems, "0 earlier items may start before the marker-only slot halts the pre-scan").toEqual([]);
    expect(posts).toBe(0);
    expect(existsSync(join(slot2, ".dispatch-attempt.json"))).toBe(true);
    expect(existsSync(join(trapDir, "runs", "trap-1", "1")), "earlier item must not open a slot").toBe(false);
  });
});
