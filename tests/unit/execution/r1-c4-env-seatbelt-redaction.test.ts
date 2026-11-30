// R1-C4 (Auditor1 #2 / Auditor2 C6 & C7): Real child env allowlist (no host credential leak),
// C1 full redaction in launcher lifecycle argv, and default Seatbelt wiring in createExecutionExecutors.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readLifecycleFromDir } from "../../../src/execution/adapters/lifecycle/recorder.js";
import { startLauncher } from "../../../src/execution/adapters/process/launcher-client.js";
import { buildDefaultWorkerRunnerConfig } from "../../../src/execution/index.js";

const tmpDirs: string[] = [];
function makeTmpWorkspace(): { dataDir: string; treeDir: string; metaDir: string; tempDir: string } {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cimedic-r1c4-")));
  tmpDirs.push(base);
  const dataDir = path.join(base, "data");
  const rootDir = path.join(dataDir, "workspaces", "t_r1c4");
  const treeDir = path.join(rootDir, "tree");
  const metaDir = path.join(rootDir, ".cimedic", "o_r1c4");
  const tempDir = path.join(rootDir, "tmp");
  fs.mkdirSync(treeDir, { recursive: true });
  fs.mkdirSync(metaDir, { recursive: true });
  fs.mkdirSync(tempDir, { recursive: true });
  return { dataDir, treeDir, metaDir, tempDir };
}

afterEach(() => {
  delete process.env["ANTHROPIC_API_KEY"];
  delete process.env["CIMEDIC_TOKEN_ADMIN"];
  delete process.env["DATABASE_URL"];
  delete process.env["AWS_SECRET_ACCESS_KEY"];
  delete process.env["CIMEDIC_TEST_PAUSE_DIR"];
  delete process.env["CIMEDIC_TEST_TIME_SCALE"];
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("R1-C4: Explicit child env allowlist, C1 launcher redaction, and Seatbelt wiring (Auditor1 #2 / Auditor2 C6, C7)", () => {
  it("strips all host credentials and CIMEDIC_TEST_* from real spawned child process via explicit allowlist", async () => {
    const ws = makeTmpWorkspace();
    // Plant synthetic credentials directly in parent host environment
    process.env["ANTHROPIC_API_KEY"] = "sk-ant-api03-SENTINEL_HOST_CREDENTIAL_1234567890";
    process.env["CIMEDIC_TOKEN_ADMIN"] = "admin-sentinel-token-9999";
    process.env["DATABASE_URL"] = "postgres://admin:supersecret@db.local:5432/cimedic";
    process.env["AWS_SECRET_ACCESS_KEY"] = "aws-secret-sentinel-value";
    process.env["CIMEDIC_TEST_PAUSE_DIR"] = "/tmp/should-not-leak";
    process.env["CIMEDIC_TEST_TIME_SCALE"] = "10";

    const outChunks: Buffer[] = [];
    const session = await startLauncher({
      dataDir: ws.dataDir,
      metaDir: ws.metaDir,
      treeDir: ws.treeDir,
      tempDir: ws.tempDir,
      goalId: "g_r1c4_env",
      taskId: "t_r1c4",
      outboxId: "o_r1c4_env",
      role: "worker",
      command: process.execPath,
      args: ["-e", "process.stdout.write(JSON.stringify(process.env))"],
      onOutput: (c) => {
        if (c.stream === "stdout") outChunks.push(Buffer.from(c.chunk));
      },
    });
    await session.release();
    const exit = await session.wait();
    expect(exit.exitCode).toBe(0);

    const childEnv = JSON.parse(Buffer.concat(outChunks).toString("utf8")) as Record<string, string | undefined>;
    expect(childEnv["ANTHROPIC_API_KEY"]).toBeUndefined();
    expect(childEnv["CIMEDIC_TOKEN_ADMIN"]).toBeUndefined();
    expect(childEnv["DATABASE_URL"]).toBeUndefined();
    expect(childEnv["AWS_SECRET_ACCESS_KEY"]).toBeUndefined();
    expect(childEnv["CIMEDIC_TEST_PAUSE_DIR"]).toBeUndefined();
    expect(childEnv["CIMEDIC_TEST_TIME_SCALE"]).toBeUndefined();
    expect(childEnv["CIMEDIC_OUTBOX_ID"]).toBe("o_r1c4_env");
    // chaosProbe is false here, so launcher MUST NOT falsely claim CIMEDIC_PROBE_LOCK_HELD=1
    expect(childEnv["CIMEDIC_PROBE_LOCK_HELD"]).toBeUndefined();
    expect(childEnv["HOME"]).toBe(ws.tempDir);
    expect(childEnv["TMPDIR"]).toBe(ws.tempDir);
    expect(childEnv["PATH"]).toBeTruthy();
  });

  it("uses C1 full redaction rules (AWS, github_pat, URL credential, PEM private key, known secret) on real launcher lifecycle argv", async () => {
    const ws = makeTmpWorkspace();
    const awsKey = "AKIAIOSFODNN7EXAMPLE";
    const ghPat = "github_pat_" + "A1b2C3d4E5".repeat(4);
    const urlCred = "https://alice:topsecretpass@git.example.com/org/repo.git";
    const pemKey = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQE\n-----END PRIVATE KEY-----";
    const known = "custom-known-secret-value-8888";

    const session = await startLauncher({
      dataDir: ws.dataDir,
      metaDir: ws.metaDir,
      treeDir: ws.treeDir,
      tempDir: ws.tempDir,
      goalId: "g_r1c4_red",
      taskId: "t_r1c4",
      outboxId: "o_r1c4_red",
      role: "worker",
      command: process.execPath,
      args: ["-e", "process.exit(0)", "--aws", awsKey, "--gh", ghPat, "--url", urlCred, "--pem", pemKey, "--known", known],
      knownSecrets: [known],
    });
    await session.release();
    await session.wait();

    const rawFile = fs.readFileSync(path.join(ws.dataDir, "lifecycle", "g_r1c4_red.jsonl"), "utf8");
    expect(rawFile).not.toContain(awsKey);
    expect(rawFile).not.toContain(ghPat);
    expect(rawFile).not.toContain("topsecretpass");
    expect(rawFile).not.toContain("MIIEvQIBADANBgkqhkiG9w0BAQE");
    expect(rawFile).not.toContain(known);

    const rows = readLifecycleFromDir(ws.dataDir, "g_r1c4_red");
    const notifiedRow = rows.find((r) => r.kind === "notified");
    expect(notifiedRow).toBeDefined();
    expect(notifiedRow?.argv?.join(" ")).toContain("[REDACTED:aws_access_key]");
    expect(notifiedRow?.argv?.join(" ")).toContain("[REDACTED:github_token]");
    expect(notifiedRow?.argv?.join(" ")).toContain("[REDACTED:url_credential]");
    expect(notifiedRow?.argv?.join(" ")).toContain("[REDACTED:private_key]");
    expect(notifiedRow?.argv?.join(" ")).toContain("[REDACTED:known_secret]");
  });

  it("createExecutionExecutors enables Seatbelt by default on the MockWorkerRunner config", () => {
    const cfg = buildDefaultWorkerRunnerConfig({ dataDir: "/tmp/cimedic-data" });
    expect(cfg.useSeatbelt).toBe(true);
  });
});
