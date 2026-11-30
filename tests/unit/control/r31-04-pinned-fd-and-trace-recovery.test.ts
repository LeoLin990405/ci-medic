// R31-04: directory identity stays bound to an opened fd across chmod and rename, and a
// crashed 3-file trace export can be recovered without an empty lock wedging the retry.
import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ApiClientFactory, EXIT_CODES, runCli } from "../../../src/control/index.js";
import { dirfdMkdir, dirfdRenameToParent } from "../../../src/control/adapters/cli/dirfd-ops.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";

const HELPER = join(import.meta.dirname, "../../../src/control/adapters/cli/dirfd-helper.mjs");
const GOAL = "g_01JD0000000000000000R3104A";
const VIEWER_TOK = "viewer_r31_04_token_0123456789abcdef012345";
const NODE_BIN = (process as unknown as { execPath: string }).execPath;

function buildChain() {
  const events: Array<Record<string, unknown>> = [];
  let prev = genesisHash(GOAL);
  for (let seq = 1; seq <= 2; seq += 1) {
    const payload = seq === 1 ? { objective: `Fix ${GOAL}` } : { outcome: "fixed", summary: "ok" };
    const ev: Record<string, unknown> = {
      tenant_id: "default",
      goal_id: GOAL,
      goal_seq: seq,
      id: `e_01JD000000000000000000${String(seq).padStart(4, "0")}`,
      ts: `2026-11-29T09:00:0${seq}.000Z`,
      task_id: null,
      causation_id: null,
      type: seq === 1 ? "goal.received" : "goal.finished",
      v: 1,
      actor: seq === 1 ? "operator:operator" : "host",
      payload,
      payload_sha256: payloadSha256(payload),
      idem_key: `k:${GOAL}:${seq}`,
      prev_hash: prev,
    };
    ev["hash"] = eventHash(ev);
    prev = String(ev["hash"]);
    events.push(ev);
  }
  return events;
}

function traceApi() {
  const chain = buildChain();
  const head = String(chain[chain.length - 1]!["hash"]);
  return ApiClientFactory.create("fake", {
    handler: {
      getTrace: async () => ({
        goal_id: GOAL,
        generated_at: "2026-11-29T09:05:00.000Z",
        chain: {
          ok: true,
          length: chain.length,
          head,
          head_seq: chain.length,
          first_bad_seq: null,
          reason: null,
          expected_head: null,
        },
        events: chain,
      }),
    },
  }).port;
}

describe("R31-04 pinned fd staging and recoverable trace export", () => {
  it("a directory swapped inside the helper between create and bind is rejected and the secret stays untouched", () => {
    const root = mkdtempSync(join(tmpdir(), "cimedic-r31-04-mkdir-"));
    const parent = join(root, "parent");
    const secret = join(root, "secret");
    mkdirSync(parent, { mode: 0o700 });
    mkdirSync(secret, { mode: 0o700 });
    writeFileSync(join(secret, "secret.txt"), "TOP-SECRET", { mode: 0o600 });
    const st = lstatSync(parent);
    const cwd = process.cwd();
    try {
      process.chdir(parent);
      expect(() =>
        dirfdMkdir({ dev: st.dev, ino: st.ino }, "stage", {
          swapAt: "after-mkdir",
          swapWith: secret,
        }),
      ).toThrow(/ESTALE|identity|mismatch/i);
      expect(readFileSync(join(secret, "secret.txt"), "utf8")).toBe("TOP-SECRET");
    } finally {
      process.chdir(cwd);
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  it("a directory swapped inside the helper between the parent check and rename is rejected", () => {
    const root = mkdtempSync(join(tmpdir(), "cimedic-r31-04-ren-"));
    const parent = join(root, "parent");
    const stage = join(parent, "stage");
    const outsider = join(root, "outsider");
    mkdirSync(stage, { recursive: true, mode: 0o700 });
    mkdirSync(outsider, { mode: 0o700 });
    writeFileSync(join(outsider, "secret.txt"), "TOP-SECRET", { mode: 0o600 });
    writeFileSync(join(stage, "payload"), "staged", { mode: 0o600 });
    const parentSt = lstatSync(parent);
    const stageSt = lstatSync(stage);
    const cwd = process.cwd();
    try {
      process.chdir(stage);
      expect(() =>
        dirfdRenameToParent(
          { dev: stageSt.dev, ino: stageSt.ino },
          { dev: parentSt.dev, ino: parentSt.ino },
          "payload",
          "payload",
          { swapAt: "after-parent-check", swapWith: outsider },
        ),
      ).toThrow(/ESTALE|identity|mismatch/i);
      expect(readFileSync(join(outsider, "secret.txt"), "utf8")).toBe("TOP-SECRET");
      expect(readFileSync(join(stage, "payload"), "utf8")).toBe("staged");
    } finally {
      process.chdir(cwd);
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  it("a dropped helper reply after a successful rename is reconciled from disk", () => {
    const root = mkdtempSync(join(tmpdir(), "cimedic-r31-04-drop-"));
    const parent = join(root, "parent");
    const stage = join(parent, "stage");
    mkdirSync(stage, { recursive: true, mode: 0o700 });
    writeFileSync(join(stage, "payload"), "staged", { mode: 0o600 });
    const parentSt = lstatSync(parent);
    const stageSt = lstatSync(stage);
    const cwd = process.cwd();
    try {
      process.chdir(stage);
      const direct = spawnSync(NODE_BIN, [HELPER], {
        input: JSON.stringify({
          op: "renameToParent",
          expect: { dev: stageSt.dev, ino: stageSt.ino },
          parent: { dev: parentSt.dev, ino: parentSt.ino },
          name: "payload",
          destName: "installed",
          dropReply: true,
        }),
        encoding: "utf8",
        cwd: stage,
      });
      expect(direct.stdout, direct.stderr).toBe("");
      expect(readFileSync(join(parent, "installed"), "utf8")).toBe("staged");
    } finally {
      process.chdir(cwd);
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  it("an empty export lock and a crash after file 2 recover to an intact snapshot on retry", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r31-04-crash-"));
    const outDir = join(tmp, "out");
    mkdirSync(outDir, { mode: 0o700 });
    const old = {
      "trace.jsonl": '{"old":"events"}\n',
      "trace.head.json": '{"old":"head"}\n',
      "trace.md": "# old\n",
    };
    writeFileSync(join(outDir, "trace.jsonl"), "CRASHGEN-jsonl\n", { mode: 0o644 });
    writeFileSync(join(outDir, "trace.head.json"), "CRASHGEN-head\n", { mode: 0o644 });
    writeFileSync(join(outDir, "trace.md"), old["trace.md"], { mode: 0o644 });
    writeFileSync(join(outDir, ".bak.aabbccdd.trace.jsonl"), old["trace.jsonl"], { mode: 0o644 });
    writeFileSync(join(outDir, ".bak.aabbccdd.trace.head.json"), old["trace.head.json"], { mode: 0o644 });
    writeFileSync(join(outDir, ".trace-export.lock"), "", { mode: 0o600 });
    writeFileSync(
      join(outDir, ".trace-export.journal"),
      `${JSON.stringify({
        v: 1,
        phase: "installing",
        runId: "aabbccdd",
        files: ["trace.jsonl", "trace.head.json", "trace.md"],
        backups: [
          { leaf: "trace.jsonl", bak: ".bak.aabbccdd.trace.jsonl" },
          { leaf: "trace.head.json", bak: ".bak.aabbccdd.trace.head.json" },
        ],
        installed: ["trace.jsonl", "trace.head.json"],
        intended: [
          {
            leaf: "trace.jsonl",
            sourceDev: lstatSync(join(outDir, "trace.jsonl")).dev,
            sourceIno: lstatSync(join(outDir, "trace.jsonl")).ino,
          },
          {
            leaf: "trace.head.json",
            sourceDev: lstatSync(join(outDir, "trace.head.json")).dev,
            sourceIno: lstatSync(join(outDir, "trace.head.json")).ino,
          },
        ],
      })}\n`,
      { mode: 0o600 },
    );
    try {
      let stderr = "";
      const code = await runCli(["trace", GOAL, "--out", "out"], {
        env: { CIMEDIC_TOKEN_VIEWER: VIEWER_TOK },
        cwd: tmp,
        io: {
          stdout: () => undefined,
          stderr: (line) => {
            stderr += line;
          },
          isTTY: false,
        },
        apiClient: traceApi(),
      });
      expect(code, `retry must not stay blocked by the empty lock; stderr=${stderr}`).toBe(EXIT_CODES.SUCCESS);
      const files = ["trace.jsonl", "trace.head.json", "trace.md"].map((leaf) => readFileSync(join(outDir, leaf), "utf8"));
      expect(files.some((body) => body.includes("CRASHGEN"))).toBe(false);
      expect(files.every((body) => body.includes("old"))).toBe(false);
      expect(files[0]).toContain(GOAL);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);

  it("a rollback failure names the recoverable backup", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r31-04-rb-"));
    const outDir = join(tmp, "out");
    mkdirSync(outDir, { mode: 0o700 });
    for (const [leaf, body] of [
      ["trace.jsonl", '{"old":1}\n'],
      ["trace.head.json", '{"old":2}\n'],
      ["trace.md", "# old\n"],
    ] as const) {
      writeFileSync(join(outDir, leaf), body, { mode: 0o644 });
    }
    try {
      let stderr = "";
      const code = await runCli(["trace", GOAL, "--out", "out"], {
        env: { CIMEDIC_TOKEN_VIEWER: VIEWER_TOK },
        cwd: tmp,
        io: {
          stdout: () => undefined,
          stderr: (line) => {
            stderr += line;
          },
          isTTY: false,
        },
        apiClient: traceApi(),
        stateFsOps: {
          onTraceInstallRenameForTest: (index) => {
            if (index !== 1) return;
            const baks = readdirSync(outDir).filter((name) => name.startsWith(".bak."));
            for (const bak of baks) {
              rmSync(join(outDir, bak), { force: true });
              symlinkSync("missing-restore-target", join(outDir, bak));
            }
            throw new Error("injected install failure");
          },
        },
      });
      expect(code).not.toBe(EXIT_CODES.SUCCESS);
      expect(stderr).toMatch(/\.bak\./);
      expect(stderr).toMatch(/recoverable/i);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);
});
