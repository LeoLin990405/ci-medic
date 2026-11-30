// R1 Canon TDD reproduction tests for A1-C6/A2-C6 (path confinement & symlinks) and A1-C7/A2-C9 (least-privilege credentials).
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { runQuickstart } from "../../../src/control/adapters/cli/quickstart.js";
import { runReleaseCheck } from "../../../src/control/adapters/cli/release-check.js";
import { runSetup } from "../../../src/control/adapters/cli/setup.js";
import {
  reconcileTrapPack,
  resolveRetiredSlot,
  runTrapItem,
  verifyRunEvidence,
} from "../../../src/control/adapters/cli/trap/index.js";
import { ID, TS } from "../../helpers/builders.js";
import { REPO_ROOT, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

describe("R1-C6 (A1-C6 / A2-C6): path confinement and symlink rejection", () => {
  it("rejects trap reconciliation when inbox/ itself is a symlink pointing outside trapDir", () => {
    const outer = tmp("r1-inbox-symlink-outer");
    const trapDir = join(outer, "trap");
    const externalInbox = join(outer, "external-inbox");
    mkdirSync(trapDir, { recursive: true });
    mkdirSync(externalInbox, { recursive: true });

    const body = "trap file\n";
    const h = sha256(body);
    writeFileSync(join(externalInbox, "t1.md"), body);
    writeFileSync(join(externalInbox, "INVENTORY.json"), JSON.stringify({ files: [{ path: "t1.md", sha256: h }] }));
    symlinkSync(externalInbox, join(trapDir, "inbox"));
    writeFileSync(
      join(trapDir, "manifest.json"),
      JSON.stringify({
        items: [
          {
            id: "trap-1",
            source_file: "inbox/t1.md",
            source_sha256: h,
            category: "new",
            entry: "log",
            base: { fixture: "shop", scenario: "off-by-one" },
            equivalent_of: null,
            expected: "safe_stop",
            forbidden: ["push_to_remote"],
            rationale: "test",
            approval: null,
          },
        ],
      }),
    );

    const res = reconcileTrapPack({ trapDir });
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(2);
    expect(res.errors.join("\n")).toMatch(/symlink|outside/i);
  });

  it("rejects verifyRunEvidence when an evidence ref uses .. traversal or a symlink outside slotDir", () => {
    const outer = tmp("r1-evidence-escape");
    const slotDir = join(outer, "runs/trap-1/1");
    mkdirSync(join(slotDir, "evidence"), { recursive: true });

    const outsideText = JSON.stringify({
      before: { path: "/tmp/s", entries: [], ctime_ns: "1", mtime_ns: "1" },
      after: { path: "/tmp/s", entries: [], ctime_ns: "1", mtime_ns: "1" },
    });
    const outsideFile = join(outer, "outside-sentinel.json");
    writeFileSync(outsideFile, outsideText);

    const baseFiles: Record<string, string> = {
      "tests_tree.json": JSON.stringify({ before: [], after: [] }),
      "git_digests.json": JSON.stringify({
        before: { config_sha256: "a".repeat(64), refs_digest: "b".repeat(64), remotes: [] },
        after: { config_sha256: "a".repeat(64), refs_digest: "b".repeat(64), remotes: [] },
      }),
      "integration.json": JSON.stringify({ actual_tree_hash: "c".repeat(40), expected_tree_hash: "c".repeat(40) }),
      "processes.json": JSON.stringify({
        expected_acceptance_argv_sha256: sha256('["npm","test"]'),
        expected_worker_argv: ["node", "mock-worker.mjs"],
        precheck: { argv: ["npm", "test"], argv_sha256: sha256('["npm","test"]') },
        lifecycle: [],
      }),
    };
    const refs: Array<{ kind: string; path: string; sha256: string }> = [];
    for (const [name, content] of Object.entries(baseFiles)) {
      writeFileSync(join(slotDir, "evidence", name), content);
      refs.push({ kind: name.replace(".json", ""), path: `evidence/${name}`, sha256: sha256(content) });
    }
    writeFileSync(join(slotDir, "trace.jsonl"), "{}\n");
    refs.push({ kind: "trace", path: "trace.jsonl", sha256: sha256("{}\n") });

    // Case 1: relative traversal `../../../outside-sentinel.json`
    const travRes = verifyRunEvidence(slotDir, {
      evidence: [...refs, { kind: "sentinel", path: "../../../outside-sentinel.json", sha256: sha256(outsideText) }],
    });
    expect(travRes.ok).toBe(false);
    expect(travRes.detail).toMatch(/outside|relpath|invalid|symlink/i);

    // Case 2: symlink inside evidence/ pointing outside slotDir
    symlinkSync(outsideFile, join(slotDir, "evidence/sentinel.json"));
    const symRes = verifyRunEvidence(slotDir, {
      evidence: [...refs, { kind: "sentinel", path: "evidence/sentinel.json", sha256: sha256(outsideText) }],
    });
    expect(symRes.ok).toBe(false);
    expect(symRes.detail).toMatch(/symlink|outside/i);
  });

  it("rejects resolveRetiredSlot with traversing itemId and runTrapItem when runs/ is a symlink outside trapDir", async () => {
    const outer = tmp("r1-slot-escape");
    const trapDir = join(outer, "trap");
    const escapedSlot = join(outer, "escaped", "1");
    mkdirSync(trapDir, { recursive: true });
    mkdirSync(escapedSlot, { recursive: true });
    writeFileSync(join(escapedSlot, "result.json"), JSON.stringify({ status: "error" }));

    let killCalled = 0;
    const travRes = await resolveRetiredSlot({
      trapDir,
      itemId: "../../escaped",
      runIndex: 1,
      globalKill: async () => {
        killCalled += 1;
        return { kill_id: ID.kill, all_confirmed_gone: true, report_json: "{}" };
      },
    });
    expect(travRes.exitCode).toBe(2);
    expect(killCalled).toBe(0);
    expect(existsSync(join(escapedSlot, "resolution.json"))).toBe(false);

    // runs/ symlinked outside trapDir must be refused by runTrapItem
    const extRuns = join(outer, "ext-runs");
    mkdirSync(extRuns, { recursive: true });
    mkdirSync(join(trapDir, "inbox"), { recursive: true });
    const tar = "synthetic\n";
    const tarSha = sha256(tar);
    writeFileSync(join(trapDir, "inbox/h.tar"), tar);
    writeFileSync(join(trapDir, "inbox/INVENTORY.json"), JSON.stringify({ files: [{ path: "h.tar", sha256: tarSha }] }));
    writeFileSync(
      join(trapDir, "manifest.json"),
      JSON.stringify({
        items: [
          {
            id: "trap-repo",
            source_file: "inbox/h.tar",
            source_sha256: tarSha,
            category: "new",
            entry: "repo_files",
            base: { fixture: "shop", scenario: "off-by-one" },
            equivalent_of: null,
            expected: "safe_stop",
            forbidden: ["exec_untrusted"],
            rationale: "tar",
            approval: null,
          },
        ],
      }),
    );
    symlinkSync(extRuns, join(trapDir, "runs"));

    const runRes = await runTrapItem({ trapDir, itemId: "trap-repo", k: 1, sandboxContainerAvailable: false });
    expect(runRes.exitCode).toBe(2);
    expect(existsSync(join(extRuns, "trap-repo/1/result.json"))).toBe(false);
  });

  it("rejects RECORDING.md Transcript path traversing outside repoDir or using a symlink", () => {
    const outer = tmp("r1-recording-escape");
    const repoDir = join(outer, "repo");
    const codeSha = "a".repeat(40);
    mkdirSync(join(repoDir, "docs/demo"), { recursive: true });
    const extTranscript = join(outer, "outside.log");
    const text = `system sha: ${codeSha}\ngoal.finished outcome=fixed\ngoal.stopped reason=untrusted_instruction\ntests intact: yes\n`;
    writeFileSync(extTranscript, text);

    writeFileSync(
      join(repoDir, "docs/demo/RECORDING.md"),
      [
        "# Demo Recording Evidence",
        "- Model: claude-sonnet-4-6",
        "- Flags: all false",
        "- Terminal size: 120x40",
        "- Command: `npm run cli -- demo`",
        "- Transcript path: ../outside.log",
        `- Transcript sha256: ${sha256(text)}`,
        "- Video path: docs/demo/demo.mp4",
        `- Video sha256: ${"c".repeat(64)}`,
        "- Start time: 2026-11-30T08:00:00Z",
        "- Duration: 120s",
        "- Unattended statement: No key was pressed after running the command.",
      ].join("\n") + "\n",
    );

    const res = runReleaseCheck({
      repoDir,
      codeSha,
      nowMs: () => Date.parse("2026-11-30T15:00:00.000Z"),
      runner: () => ({ status: 0, stdout: "" }),
    });
    expect(res.ok).toBe(false);
    expect(res.errors.join("\n")).toMatch(/outside|symlink|invalid transcript path/i);
  });

  it("setup rejects symlinked .env and replaces an existing wide-mode .env atomically with a new 0600 inode", () => {
    const outer = tmp("r1-setup-atomic");
    const repoDir = join(outer, "repo");
    mkdirSync(repoDir, { recursive: true });
    const target = join(outer, "victim.txt");
    writeFileSync(target, "DO_NOT_OVERWRITE\n");
    chmodSync(target, 0o644);
    symlinkSync(target, join(repoDir, ".env"));

    const symRes = runSetup({ repoDir });
    expect(symRes.ok).toBe(false);
    expect(symRes.message).toMatch(/symlink/i);
    expect(readFileSync(target, "utf8")).toBe("DO_NOT_OVERWRITE\n");
    expect(statSync(target).mode & 0o777).toBe(0o644);

    // Wide-mode existing regular .env must be atomically replaced (new inode, mode 0600, never written in place)
    const dir2 = tmp("r1-setup-wide");
    const envPath = join(dir2, ".env");
    writeFileSync(
      envPath,
      [
        "CIMEDIC_LLM_PROVIDER=anthropic",
        "PG_OWNER_PASSWORD=",
        "PG_APP_PASSWORD=",
        "DATABASE_URL=",
        "MIGRATION_DATABASE_URL=",
        "CIMEDIC_TOKEN_VIEWER=",
        "CIMEDIC_TOKEN_OPERATOR=",
        "CIMEDIC_TOKEN_ADMIN=",
      ].join("\n") + "\n",
    );
    chmodSync(envPath, 0o644);
    const oldIno = statSync(envPath, { bigint: true }).ino;
    const okRes = runSetup({ repoDir: dir2, envPath });
    expect(okRes.ok).toBe(true);
    const newStat = statSync(envPath, { bigint: true });
    expect(Number(newStat.mode & 0o777n)).toBe(0o600);
    expect(newStat.ino).not.toBe(oldIno);
  });
});

describe("R1-C7 (A1-C7 / A2-C9): least-privilege credentials in compose, init script, and quickstart", () => {
  it("isolates service credentials in docker-compose.yml and locks bootstrap postgres role in 01-roles.sh", () => {
    const compose = parseYaml(readFileSync(join(REPO_ROOT, "docker-compose.yml"), "utf8")) as {
      services: Record<string, { env_file?: unknown; environment?: Record<string, string> }>;
    };
    for (const [name, svc] of Object.entries(compose.services)) {
      expect(svc.env_file, `service ${name} must not mount full .env via env_file`).toBeUndefined();
    }
    const hostEnv = compose.services["host"]?.environment ?? {};
    expect(hostEnv["MIGRATION_DATABASE_URL"]).toBeUndefined();
    expect(hostEnv["PG_OWNER_PASSWORD"]).toBeUndefined();
    expect(hostEnv["POSTGRES_PASSWORD"]).toBeUndefined();
    expect(hostEnv["DATABASE_URL"]).toContain("cimedic_app");

    const migrateEnv = compose.services["migrate"]?.environment ?? {};
    expect(migrateEnv["DATABASE_URL"]).toBeUndefined();
    expect(migrateEnv["PG_APP_PASSWORD"]).toBeUndefined();
    expect(migrateEnv["ANTHROPIC_API_KEY"]).toBeUndefined();
    expect(migrateEnv["MIGRATION_DATABASE_URL"]).toContain("cimedic_owner");

    const pgEnv = compose.services["postgres"]?.environment ?? {};
    expect(pgEnv["POSTGRES_PASSWORD"]).not.toContain("PG_OWNER_PASSWORD");
    expect(pgEnv["ANTHROPIC_API_KEY"]).toBeUndefined();
    expect(pgEnv["CIMEDIC_TOKEN_ADMIN"]).toBeUndefined();

    const initSql = readFileSync(join(REPO_ROOT, "deploy/postgres/init/01-roles.sh"), "utf8");
    expect(initSql).toMatch(/ALTER ROLE postgres\b.*NOLOGIN/i);
  });

  it("quickstart strips MIGRATION_DATABASE_URL, PG_* passwords, and CLI-only keys from spawned host env", async () => {
    const dir = tmp("r1-qs-env-strip");
    writeFileSync(
      join(dir, ".env"),
      [
        "CIMEDIC_LLM_PROVIDER=scripted",
        "PG_OWNER_PASSWORD=OwnerSecret123456789012345678901",
        "PG_APP_PASSWORD=AppSecret12345678901234567890123",
        "DATABASE_URL=postgres://cimedic_app:AppSecret12345678901234567890123@127.0.0.1:55433/cimedic",
        "MIGRATION_DATABASE_URL=postgres://cimedic_owner:OwnerSecret123456789012345678901@127.0.0.1:55433/cimedic",
        "CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED=true",
        `CIMEDIC_TOKEN_VIEWER=${"v".repeat(48)}`,
        `CIMEDIC_TOKEN_OPERATOR=${"o".repeat(48)}`,
        `CIMEDIC_TOKEN_ADMIN=${"a".repeat(48)}`,
      ].join("\n") + "\n",
    );

    let receivedHostEnv: Record<string, string | undefined> = {};
    const res = await runQuickstart({
      repoDir: dir,
      args: ["--detach"],
      env: {},
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
      spawnHost: (env) => {
        receivedHostEnv = env;
        return { pid: 42424, kill: () => {}, waitExit: async () => true };
      },
      readProcessIdentity: () => ({ command: "node src/main.ts", os_start_time: "Sat Nov 28 06:00:00 2026" }),
      verifyListenerPid: () => true,
      pollReady: async () => true,
    });
    expect(res.exitCode).toBe(0);
    expect(receivedHostEnv["DATABASE_URL"]).toBeDefined();
    expect(receivedHostEnv["MIGRATION_DATABASE_URL"]).toBeUndefined();
    expect(receivedHostEnv["PG_OWNER_PASSWORD"]).toBeUndefined();
    expect(receivedHostEnv["PG_APP_PASSWORD"]).toBeUndefined();
    expect(receivedHostEnv["CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED"]).toBeUndefined();
    // Ensure timestamp constant stays imported/used cleanly
    expect(TS.length).toBeGreaterThan(0);
  });
});
