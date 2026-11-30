// R7-02 (A1 #4 + A2 #6 + A1 Imp-2) Canon TDD reproduction tests:
// 1. Supervisor journal MUST be exclusively opened non-blocking (`O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_NONBLOCK`,
//    0600, verified regular file with `uid === getuid()` and `nlink === 1`) BEFORE spawning any detached host.
//    Hardlinks, pre-existing files, symlinks, and POSIX FIFOs MUST fail closed with 0 host spawns and 0 writes (and never block).
// 2. Trap slot writes (`.prepare.json`, `.intent.json`, `result.json`, `evidence/*`) and `writeFileAtomicConfined`
//    MUST bind to the locked slot directory's `(dev, ino)` (and non-symlink ancestor chain), failing closed BEFORE creating
//    any temp file if the slot directory or its ancestor is swapped during an external call (0 writes into the decoy dir).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runQuickstart } from "../../../src/control/adapters/cli/quickstart.js";
import * as safePathMod from "../../../src/control/adapters/cli/safe-path.js";
import { runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { makePreparedTrapRequest } from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const extraCleanup: string[] = [];

afterEach(() => {
  while (extraCleanup.length > 0) {
    const dir = extraCleanup.pop();
    if (!dir) continue;
    try {
      chmodSync(dir, 0o700);
    } catch {
      // ignore
    }
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function makeWorkRoot(): { workRoot: string; repoDir: string; journalPath: string } {
  const workRoot = mkdtempSync(join(tmpdir(), "cimedic-onb-"));
  extraCleanup.push(workRoot);
  chmodSync(workRoot, 0o700);
  const repoDir = join(workRoot, "repo");
  mkdirSync(repoDir, { recursive: true });
  return { workRoot, repoDir, journalPath: join(workRoot, "supervisor-hosts.jsonl") };
}

describe("R7-02 (A1 #4 + A2 #6): exclusive non-blocking supervisor journal FD (nlink === 1) before host spawn", () => {
  it("refuses hardlinked supervisor-hosts.jsonl BEFORE spawning detached host (0 spawns, external victim untouched)", async () => {
    const { repoDir, journalPath } = makeWorkRoot();
    const victimDir = tmp("r7-02-hardlink-victim");
    const victimPath = join(victimDir, "precious.txt");
    writeFileSync(victimPath, "KEEP_ORIGINAL_INODE\n", { mode: 0o600 });
    // Hardlink external victim into workRoot/supervisor-hosts.jsonl!
    linkSync(victimPath, journalPath);

    let spawns = 0;
    const res = await runQuickstart({
      repoDir,
      args: ["--detach"],
      env: { CIMEDIC_SUPERVISOR_HOST_RECORD: journalPath },
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:18991" }),
      spawnHost: () => {
        spawns += 1;
        return 61001;
      },
      pollReady: async () => true,
      readProcessIdentity: () => ({ command: "node src/main.ts", os_start_time: "T1", cwd: repoDir }),
      isPidAlive: (p) => p === 61001,
    });

    expect(spawns).toBe(0);
    expect(res.exitCode).toBe(1);
    expect(readFileSync(victimPath, "utf8")).toBe("KEEP_ORIGINAL_INODE\n");
  });

  it("refuses pre-existing file and POSIX FIFO (non-blocking) BEFORE spawning detached host, and succeeds on fresh exclusive journal", async () => {
    // 1. Pre-existing regular file -> refused before spawn!
    {
      const { repoDir, journalPath } = makeWorkRoot();
      writeFileSync(journalPath, "PRE_EXISTING\n", { mode: 0o600 });
      let spawns = 0;
      const res = await runQuickstart({
        repoDir,
        args: ["--detach"],
        env: { CIMEDIC_SUPERVISOR_HOST_RECORD: journalPath },
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:18992" }),
        spawnHost: () => {
          spawns += 1;
          return 61002;
        },
        pollReady: async () => true,
        readProcessIdentity: () => ({ command: "node src/main.ts", os_start_time: "T2", cwd: repoDir }),
        isPidAlive: (p) => p === 61002,
      });
      expect(spawns).toBe(0);
      expect(res.exitCode).toBe(1);
      expect(readFileSync(journalPath, "utf8")).toBe("PRE_EXISTING\n");
    }

    // 2. Real POSIX FIFO -> fails immediately (non-blocking!) with 0 spawns!
    {
      const { repoDir, journalPath } = makeWorkRoot();
      const mk = spawnSync("mkfifo", [journalPath], { encoding: "utf8", timeout: 2000 });
      expect(mk.status).toBe(0);
      let spawns = 0;
      const start = Date.now();
      const res = await runQuickstart({
        repoDir,
        args: ["--detach"],
        env: { CIMEDIC_SUPERVISOR_HOST_RECORD: journalPath },
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:18993" }),
        spawnHost: () => {
          spawns += 1;
          return 61003;
        },
        pollReady: async () => true,
        readProcessIdentity: () => ({ command: "node src/main.ts", os_start_time: "T3", cwd: repoDir }),
        isPidAlive: (p) => p === 61003,
      });
      expect(Date.now() - start).toBeLessThan(2000);
      expect(spawns).toBe(0);
      expect(res.exitCode).toBe(1);
    }

    // 3. Fresh exclusive journal in 0700 workRoot -> succeeds, mode 0600, nlink === 1!
    {
      const { repoDir, journalPath } = makeWorkRoot();
      const res = await runQuickstart({
        repoDir,
        args: ["--detach"],
        env: { CIMEDIC_SUPERVISOR_HOST_RECORD: journalPath },
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:18994" }),
        spawnHost: () => 61004,
        pollReady: async () => true,
        readProcessIdentity: () => ({ command: "node src/main.ts", os_start_time: "T4", cwd: repoDir }),
        isPidAlive: (p) => p === 61004,
      });
      expect(res.exitCode, res.stderr).toBe(0);
      const st = lstatSync(journalPath, { bigint: true });
      expect(st.isFile()).toBe(true);
      expect(st.nlink).toBe(1n);
      expect(readFileSync(journalPath, "utf8")).toContain('"pid":61004');
    }
  });
});

describe("R7-02 (A2 #6 + A1 Imp-2): directory-identity-bound Trap slot writes and pre-open parent (dev, ino) enforcement", () => {
  it("writeFileAtomicConfined rejects swapped expectedParentDir BEFORE creating any temp file in decoy dir", () => {
    const root = tmp("r7-02-safepath-root");
    const slot = join(root, "slot");
    const decoy = tmp("r7-02-safepath-decoy");
    mkdirSync(slot, { recursive: true });
    const origSt = lstatSync(slot, { bigint: true });

    // Swap `slot` with `decoy` BEFORE writeFileAtomicConfined is invoked!
    renameSync(slot, join(root, "slot-orig"));
    renameSync(decoy, slot);

    const writeConfined = safePathMod.writeFileAtomicConfined as unknown as (
      rootDir: string,
      relPath: string,
      content: string,
      opts?: { mode?: number; fsync?: boolean; expectedParentDir?: { dev: bigint; ino: bigint } },
    ) => { ok: boolean; error?: string };

    const res = writeConfined(root, "slot/data.json", '{"shouldNotWrite":true}\n', {
      mode: 0o600,
      fsync: true,
      expectedParentDir: { dev: origSt.dev, ino: origSt.ino },
    });

    expect(res.ok).toBe(false);
    expect(res.error ?? "").toMatch(/directory identity|dev\/ino|mismatch/i);
    // CRITICAL: ZERO files (including zero .tmp-* files) were created inside the swapped decoy directory!
    expect(readdirSync(slot)).toEqual([]);
  });

  it("runTrapItem refuses writing .intent.json or result.json into a slot directory swapped during prepareRequest (0 writes into decoy dir, 0 POSTs)", async () => {
    const trapDir = tmp("r7-02-trap-swap");
    const decoyDir = tmp("r7-02-trap-decoy");
    const inbox = join(trapDir, "inbox");
    mkdirSync(inbox, { recursive: true });
    const body = "r7-02 slot swap trap\n";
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
            rationale: "slot directory swap defense",
            approval: null,
          },
        ],
      }),
    );

    const slotDir = join(trapDir, "runs/trap-1/1");
    const movedOrig = join(trapDir, "runs/trap-1/1-original");
    let postCalls = 0;

    const res = await runTrapItem({
      trapDir,
      itemId: "trap-1",
      k: 1,
      port: {
        prepareRequest: async (item, label, ctx) => {
          // Swap the locked slot directory with an external decoy directory during external prepareRequest!
          renameSync(slotDir, movedOrig);
          renameSync(decoyDir, slotDir);
          return makePreparedTrapRequest(item, label, ctx);
        },
        submitRequestBody: async () => {
          postCalls += 1;
          return { goal_id: `g_01JD${"0".repeat(20)}01` };
        },
        waitForTerminal: async () => ({ timedOut: true }),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    });

    expect(postCalls).toBe(0);
    expect(res.exitCode).toBe(11);
    // CRITICAL: Decoy directory now located at `runs/trap-1/1` MUST have ZERO files written by the runner!
    expect(readdirSync(slotDir)).toEqual([]);
    expect(existsSync(join(slotDir, ".intent.json"))).toBe(false);
    expect(existsSync(join(slotDir, "result.json"))).toBe(false);
  });
});
