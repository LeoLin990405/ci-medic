// R25-01 Canon TDD (A1 #1 + A2 #1 + A2 #4):
// 1. publishUtf8ViaPinnedCwd MUST reject group/world-writable or foreign-uid parent directories,
//    verify the exclusive staging directory (fd <-> lstat identity, ownership, emptiness) BEFORE
//    fchmod, and publish over an existing output ONLY with a verified hardlink rollback backup:
//    a tmpLeaf swap right before stage-open or right before the final publish step, or a parent
//    path swap at publish time, MUST leave the original output bytes AND (dev, ino) 100% intact
//    with 0 bystander mutations.
// 2. cli-state (savePendingKill / ensurePendingKillDurable / deletePendingKill) MUST operate via
//    kernel-pinned single-segment chdir + dirFd: swapping a writable ancestor to a bystander
//    symlink during initial `kill` AND `kill --resume` MUST create 0 bystander files/dirs,
//    preserve the original record, and send 0 HTTP POSTs.
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const mockState = vi.hoisted(() => ({
  active: false,
  foreignUidParent: null as string | null,
  fired: false,
  matchCount: 0,
  triggerAt: 1,
  writableDir: null as string | null,
  writableOrig: null as string | null,
  bystander: null as string | null,
  bystanderPending: null as string | null,
  bystanderCreates: 0,
  failParentFsync: false,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actualFs = await importOriginal<typeof import("node:fs")>();
  return {
    ...actualFs,
    fstatSync: ((fd: number, ...rest: unknown[]) => {
      const st = actualFs.fstatSync(fd, ...(rest as []));
      if (mockState.active && mockState.foreignUidParent !== null) {
        try {
          const pst = actualFs.lstatSync(mockState.foreignUidParent);
          if (st.dev === pst.dev && st.ino === pst.ino && st.isDirectory()) {
            const clone = Object.assign(Object.create(Object.getPrototypeOf(st) as object), st, {
              uid: st.uid + 1,
            });
            return clone;
          }
        } catch {
          // fall through
        }
      }
      return st;
    }) as typeof actualFs.fstatSync,
    openSync: ((path: Parameters<typeof actualFs.openSync>[0], flags: Parameters<typeof actualFs.openSync>[1], mode?: Parameters<typeof actualFs.openSync>[2]) => {
      const p = String(path);
      if (
        mockState.active &&
        !mockState.fired &&
        mockState.writableDir !== null &&
        (p.endsWith(".json") || p.includes(".json.tmp-"))
      ) {
        mockState.matchCount += 1;
        if (mockState.matchCount === mockState.triggerAt) {
          mockState.fired = true;
          actualFs.renameSync(mockState.writableDir, mockState.writableOrig!);
          actualFs.symlinkSync(mockState.bystander!, mockState.writableDir, "dir");
        }
      }
      const fd = actualFs.openSync(path, flags, mode);
      if (
        mockState.active &&
        mockState.fired &&
        mockState.bystanderPending !== null &&
        typeof flags === "number" &&
        (flags & actualFs.constants.O_CREAT) !== 0
      ) {
        try {
          const parentSt = actualFs.lstatSync(dirname(p));
          const bst = actualFs.lstatSync(mockState.bystanderPending);
          if (parentSt.dev === bst.dev && parentSt.ino === bst.ino) {
            mockState.bystanderCreates += 1;
          }
        } catch {
          // ignore
        }
      }
      return fd;
    }) as typeof actualFs.openSync,
    fsyncSync: ((fd: number, ...rest: unknown[]) => {
      if (mockState.active && mockState.failParentFsync) {
        mockState.failParentFsync = false;
        throw new Error("injected parent fsync failure");
      }
      return actualFs.fsyncSync(fd, ...(rest as []));
    }) as typeof actualFs.fsyncSync,
  };
});

import { publishUtf8ViaPinnedCwd } from "../../../src/intake/application/pinned-cwd-publish.js";
import { ApiClientFactory, EXIT_CODES, listPendingKills, runCli, savePendingKill } from "../../../src/control/index.js";

const G1 = "g_01JD00000000000000000000G1";
const OP_TOKEN = ["tok", "op", "r25", "01"].join("-");

function makeIo() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: (s: string) => {
        stdout += s;
      },
      stderr: (s: string) => {
        stderr += s;
      },
      isTTY: false,
    },
    out: () => stdout,
    err: () => stderr,
  };
}

function countingApi(posts: { n: number }) {
  return ApiClientFactory.create("fake", {
    handler: {
      killGoal: async () => {
        posts.n += 1;
        return { accepted: true, request_id: "r_r2501", kill_id: "kill-0123456789abcdef0123456789abcdef" };
      },
      getGoalEvents: async () => ({
        events: [{ goal_id: G1, goal_seq: 1, type: "goal.stopped", payload: { reason: "kill_switch" } }],
        next_after: null,
        has_more: false,
      }),
    },
  }).port;
}

afterEach(() => {
  mockState.active = false;
  mockState.foreignUidParent = null;
  mockState.fired = false;
  mockState.matchCount = 0;
  mockState.triggerAt = 1;
  mockState.writableDir = null;
  mockState.writableOrig = null;
  mockState.bystander = null;
  mockState.bystanderPending = null;
  mockState.bystanderCreates = 0;
  mockState.failParentFsync = false;
});

describe("R25-01 exclusive-directory publish, hardlink rollback backup, and kernel-pinned cli-state", () => {
  it("A1 #1 / A2 #1: group/world-writable parentDir is refused before any staging mkdir (0 outputs, 0 residue)", () => {
    for (const mode of [0o770, 0o777]) {
      const parent = mkdtempSync(join(tmpdir(), "cimedic-r25-01-gw-"));
      chmodSync(parent, mode);
      const out = join(parent, "out.json");
      expect(
        () => publishUtf8ViaPinnedCwd(parent, out, ".staging-gw", '{"v":1}', 0o600),
        `parent mode ${mode.toString(8)} must be refused`,
      ).toThrow();
      expect(readdirSync(parent).filter((n) => n !== ".DS_Store")).toEqual([]);
      chmodSync(parent, 0o700);
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it("A2 #1: foreign-uid parentDir is refused (fstat uid !== process uid)", () => {
    const parent = mkdtempSync(join(tmpdir(), "cimedic-r25-01-uid-"));
    const out = join(parent, "out.json");
    mockState.active = true;
    mockState.foreignUidParent = parent;
    try {
      expect(() => publishUtf8ViaPinnedCwd(parent, out, ".staging-uid", '{"v":1}', 0o600)).toThrow();
      expect(readdirSync(parent)).toEqual([]);
    } finally {
      mockState.active = false;
      mockState.foreignUidParent = null;
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it("A1 #1 / A2 #4: tmpLeaf swapped right before stage-open is rejected BEFORE fchmod with 0 bystander mutations", () => {
    const parent = mkdtempSync(join(tmpdir(), "cimedic-r25-01-stageopen-"));
    const bystander = mkdtempSync(join(tmpdir(), "cimedic-r25-01-stageopen-bys-"));
    const out = join(parent, "out.json");
    const tmpLeaf = ".staging-stageopen";
    const beforeStageOpenForTest = (): void => {
      // Adversary renames the freshly created staging dir aside and plants a symlink to bystander.
      renameSync(join(parent, tmpLeaf), join(parent, `${tmpLeaf}-moved`));
      symlinkSync(bystander, join(parent, tmpLeaf), "dir");
    };
    expect(() =>
      publishUtf8ViaPinnedCwd(parent, out, tmpLeaf, '{"v":1}', 0o600, { beforeStageOpenForTest }),
    ).toThrow();
    expect(readdirSync(bystander)).toEqual([]);
    expect(readdirSync(parent).some((n) => n === "out.json")).toBe(false);
    rmSync(parent, { recursive: true, force: true });
    rmSync(bystander, { recursive: true, force: true });
  });

  it("A2 #1 / A2 #4: tmpLeaf swapped right before final publish over an EXISTING output restores original bytes & (dev, ino) with 0 bystander mutations", () => {
    const parent = mkdtempSync(join(tmpdir(), "cimedic-r25-01-preswap-"));
    const bystander = mkdtempSync(join(tmpdir(), "cimedic-r25-01-preswap-bys-"));
    const out = join(parent, "out.json");
    const originalBytes = '{"original":"record"}';
    writeFileSync(out, originalBytes, { mode: 0o600 });
    const origSt = lstatSync(out);
    const tmpLeaf = ".staging-preswap";
    const beforePublishForTest = (): void => {
      renameSync(join(parent, tmpLeaf), join(parent, `${tmpLeaf}-moved`));
      symlinkSync(bystander, join(parent, tmpLeaf), "dir");
    };
    expect(() =>
      publishUtf8ViaPinnedCwd(parent, out, tmpLeaf, '{"replacement":"evil"}', 0o600, { beforePublishForTest }),
    ).toThrow();
    expect(readFileSync(out, "utf8")).toBe(originalBytes);
    const afterSt = lstatSync(out);
    expect(afterSt.dev).toBe(origSt.dev);
    expect(afterSt.ino).toBe(origSt.ino);
    expect(readdirSync(bystander)).toEqual([]);
    rmSync(parent, { recursive: true, force: true });
    rmSync(bystander, { recursive: true, force: true });
  });

  it("A2 #1: parent path swapped right before final publish triggers post-rename verification failure and hardlink rollback restoring exact original (dev, ino) & bytes", () => {
    const root = mkdtempSync(join(tmpdir(), "cimedic-r25-01-parentswap-"));
    const parent = join(root, "parent");
    mkdirSync(parent, { mode: 0o700 });
    const bystander = join(root, "bystander");
    mkdirSync(bystander, { mode: 0o700 });
    const parentMoved = join(root, "parent-moved");
    const out = join(parent, "out.json");
    const originalBytes = '{"original":"parent-swap"}';
    writeFileSync(out, originalBytes, { mode: 0o600 });
    const origSt = lstatSync(out);
    const tmpLeaf = ".staging-parentswap";
    const beforePublishForTest = (): void => {
      renameSync(parent, parentMoved);
      symlinkSync(bystander, parent, "dir");
    };
    expect(() =>
      publishUtf8ViaPinnedCwd(parent, out, tmpLeaf, '{"replacement":"evil"}', 0o600, { beforePublishForTest }),
    ).toThrow();
    // The original parent vnode (moved aside) MUST hold the exact original file inode & bytes.
    const restoredOut = join(parentMoved, "out.json");
    expect(readFileSync(restoredOut, "utf8")).toBe(originalBytes);
    const afterSt = lstatSync(restoredOut);
    expect(afterSt.dev).toBe(origSt.dev);
    expect(afterSt.ino).toBe(origSt.ino);
    expect(readdirSync(bystander)).toEqual([]);
    rmSync(root, { recursive: true, force: true });
  });

  it("A1 #1 / A2 #4: initial kill with writable ancestor swapped to bystander symlink during state write creates 0 bystander files and sends 0 POSTs", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r25-01-kill-swap-"));
    const writableDir = join(tmp, "writable");
    mkdirSync(writableDir, { mode: 0o700 });
    const dataDir = join(writableDir, "data");
    const bystander = join(tmp, "bystander");
    const bystanderPending = join(bystander, "data", "cli", "pending-kill");
    mkdirSync(bystanderPending, { recursive: true, mode: 0o700 });

    mockState.active = true;
    mockState.writableDir = writableDir;
    mockState.writableOrig = join(tmp, "writable-orig");
    mockState.bystander = bystander;
    mockState.bystanderPending = bystanderPending;

    const posts = { n: 0 };
    const { io, err } = makeIo();
    try {
      const code = await runCli(["kill", G1], {
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_TOKEN_OPERATOR: OP_TOKEN },
        cwd: tmp,
        io,
        apiClient: countingApi(posts),
        killConfirmTimeoutMs: 100,
        pollIntervalMs: 5,
      });
      expect(code, `stderr=${err()}`).not.toBe(EXIT_CODES.SUCCESS);
      expect(posts.n, "ancestor swap during initial kill must send 0 POSTs").toBe(0);
      expect(mockState.bystanderCreates, "0 bystander file creations").toBe(0);
      expect(readdirSync(bystanderPending), "0 bystander pending records").toEqual([]);
    } finally {
      mockState.active = false;
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("A1 #1 / A2 #4: kill --resume with writable ancestor swapped to bystander symlink preserves the original record, mutates 0 bystander files, and sends 0 POSTs", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r25-01-resume-swap-"));
    const writableDir = join(tmp, "writable");
    const dataDir = join(writableDir, "data");
    const pendingDir = join(dataDir, "cli", "pending-kill");
    mkdirSync(pendingDir, { recursive: true, mode: 0o700 });
    const key = "cli-kill-r25-01-resume";
    savePendingKill(dataDir, {
      idempotency_key: key,
      scope: "goal",
      actor_role: "operator",
      goal_id: G1,
      api_url: "http://127.0.0.1:19961",
      instance_id: "inst-r25-01",
    });
    const originalRecordPath = join(pendingDir, `${key}.json`);
    const originalBytes = readFileSync(originalRecordPath, "utf8");

    const bystander = join(tmp, "bystander");
    const bystanderPending = join(bystander, "data", "cli", "pending-kill");
    mkdirSync(bystanderPending, { recursive: true, mode: 0o700 });
    const decoyPath = join(bystanderPending, `${key}.json`);
    writeFileSync(decoyPath, originalBytes, { mode: 0o600 });

    mockState.active = true;
    mockState.triggerAt = 2;
    mockState.writableDir = writableDir;
    mockState.writableOrig = join(tmp, "writable-orig");
    mockState.bystander = bystander;
    mockState.bystanderPending = bystanderPending;

    const posts = { n: 0 };
    const { io } = makeIo();
    try {
      await runCli(["kill", "--resume"], {
        env: {
          CIMEDIC_DATA_DIR: dataDir,
          CIMEDIC_API_URL: "http://127.0.0.1:19961",
          CIMEDIC_TOKEN_OPERATOR: OP_TOKEN,
        },
        cwd: tmp,
        io,
        apiClient: countingApi(posts),
        killConfirmTimeoutMs: 100,
        pollIntervalMs: 5,
      });
      expect(posts.n, "ancestor swap during resume must send 0 POSTs").toBe(0);
      expect(mockState.bystanderCreates, "0 bystander file creations").toBe(0);
      // Bystander decoy MUST NOT be deleted or overwritten.
      expect(readFileSync(decoyPath, "utf8")).toBe(originalBytes);
      // Original record MUST be preserved in the original (moved-aside) tree.
      const movedRecord = join(tmp, "writable-orig", "data", "cli", "pending-kill", `${key}.json`);
      expect(readFileSync(movedRecord, "utf8")).toBe(originalBytes);
      // Restore the ancestor and verify the pending record is still listed (retained, not deleted).
      rmSync(writableDir, { force: true });
      renameSync(join(tmp, "writable-orig"), writableDir);
      expect(listPendingKills(dataDir).map((r) => r.idempotency_key)).toEqual([key]);
    } finally {
      mockState.active = false;
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("R26-03 (A1 #4): empty same-UID directory swapped in at stage-open is refused BEFORE fchmod with 0 bystander chmod/removal", () => {
    const parent = mkdtempSync(join(tmpdir(), "cimedic-r26-03-emptyswap-"));
    const bystander = mkdtempSync(join(tmpdir(), "cimedic-r26-03-emptyswap-bys-"));
    chmodSync(bystander, 0o755);
    const out = join(parent, "out.json");
    const tmpLeaf = ".staging-emptyswap";
    const bystanderIno = lstatSync(bystander).ino;
    const bystanderMode = lstatSync(bystander).mode;
    // R28-05: staging is now an unpredictable mkdtempSync leaf; the hook receives its actual name.
    let capturedStage = "";
    const beforeStageOpenForTest = (stageLeaf: string): void => {
      capturedStage = stageLeaf;
      renameSync(join(parent, stageLeaf), join(parent, `${stageLeaf}-moved`));
      renameSync(bystander, join(parent, stageLeaf));
    };
    expect(() =>
      publishUtf8ViaPinnedCwd(parent, out, tmpLeaf, '{"v":1}', 0o600, { beforeStageOpenForTest }),
    ).toThrow();
    // The swapped empty bystander dir MUST NOT be chmod'd or removed.
    const swapped = lstatSync(join(parent, capturedStage));
    expect(swapped.ino).toBe(bystanderIno);
    expect(swapped.mode).toBe(bystanderMode);
    expect(readdirSync(join(parent, capturedStage))).toEqual([]);
    // The created staging dir (moved aside) is left intact too.
    expect(lstatSync(join(parent, `${capturedStage}-moved`)).isDirectory()).toBe(true);
    rmSync(parent, { recursive: true, force: true });
  });

  it("R26-03 (A1 #3): injected parent fsync failure on FIRST publish unlinks the newly created link (0 residue)", () => {
    const parent = mkdtempSync(join(tmpdir(), "cimedic-r26-03-fsync-first-"));
    const out = join(parent, "out.json");
    mockState.active = true;
    try {
      expect(() =>
        publishUtf8ViaPinnedCwd(parent, out, ".staging-fsync-first", '{"v":1}', 0o600, {
          beforeParentFsyncForTest: () => {
            mockState.failParentFsync = true;
          },
        }),
      ).toThrow();
      expect(readdirSync(parent).filter((n) => n !== ".DS_Store" && !n.startsWith(".publish-lock-"))).toEqual([]);
    } finally {
      mockState.active = false;
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it("R26-03 (A1 #3): injected parent fsync failure on OVERWRITE rolls back to the exact original inode & bytes", () => {
    const parent = mkdtempSync(join(tmpdir(), "cimedic-r26-03-fsync-ow-"));
    const out = join(parent, "out.json");
    const originalBytes = '{"original":"record"}';
    writeFileSync(out, originalBytes, { mode: 0o600 });
    const origSt = lstatSync(out);
    mockState.active = true;
    try {
      expect(() =>
        publishUtf8ViaPinnedCwd(parent, out, ".staging-fsync-ow", '{"replacement":1}', 0o600, {
          beforeParentFsyncForTest: () => {
            mockState.failParentFsync = true;
          },
        }),
      ).toThrow();
      expect(readFileSync(out, "utf8")).toBe(originalBytes);
      const afterSt = lstatSync(out);
      expect(afterSt.dev).toBe(origSt.dev);
      expect(afterSt.ino).toBe(origSt.ino);
      expect(readdirSync(parent).filter((n) => n !== ".DS_Store" && n !== "out.json" && !n.startsWith(".publish-lock-"))).toEqual([]);
    } finally {
      mockState.active = false;
      rmSync(parent, { recursive: true, force: true });
    }
  });
});
