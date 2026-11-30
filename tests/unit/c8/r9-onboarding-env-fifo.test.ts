// R9-02 (A1 #2) + R10-04 (A1 Imp #2 / A2 Imp #4) Canon TDD reproduction test:
// `onboarding-check.ts` MUST read `.env` in the clone using the dirfd-anchored non-blocking bounded
// regular-file reader so a malicious POSIX FIFO at `<clone>/.env` NEVER blocks failure redaction,
// active host stop, or Compose teardown, while retaining existing knownSecrets (`keyEnvValue`) for redaction.
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../helpers/repo.js";

describe("R9-02 (A1 #2): non-blocking bounded .env read in onboarding-check", () => {
  it("never blocks on a POSIX FIFO at <clone>/.env during failure redaction, retaining keyEnvValue and running host stop + Compose teardown", () => {
    const onbUrl = pathToFileURL(resolve("src/control/adapters/cli/onboarding-check.ts")).href;
    const registerUrl = pathToFileURL(resolve("src/register-ts.mjs")).href;
    const secretVal = "sk-ant-r9-02-fifo-secret-value-99999";

    const script = `
      import { execFileSync, spawn } from "node:child_process";
      import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      import { register } from "node:module";
      register(${JSON.stringify(registerUrl)});
      const { runOnboardingCheck } = await import(${JSON.stringify(onbUrl)});

      const hostChild = spawn(process.execPath, ["-e", "process.stdout.write('READY\\\\n'); setInterval(() => {}, 60000);"], {
        stdio: ["ignore", "pipe", "ignore"],
      });
      await new Promise((res, rej) => {
        const t = setTimeout(() => rej(new Error("host child timeout")), 1500);
        hostChild.stdout.on("data", (d) => {
          if (d.toString("utf8").includes("READY")) {
            clearTimeout(t);
            res();
          }
        });
      });

      const hostPid = hostChild.pid;
      const instanceId = "inst-r9-02-fifo-active-host";
      const startTime = "Sat Nov 28 13:12:00 2026";
      let capturedClone = "";
      let composeCalled = false;
      let composeStatus = -1;

      try {
        const res = await runOnboardingCheck({
          repoDir: ${JSON.stringify(REPO_ROOT)},
          offline: false,
          keyEnvName: "ANTHROPIC_API_KEY",
          keyEnvValue: ${JSON.stringify(secretVal)},
          cloneRepo: (_src, dst) => {
            mkdirSync(join(dst, "data"), { recursive: true });
            capturedClone = realpathSync(dst);
            execFileSync("mkfifo", [join(dst, ".env")]);
            writeFileSync(join(dst, "data", "quickstart.pid"), String(hostPid) + "\\n");
            writeFileSync(
              join(dst, "data", "quickstart.meta.json"),
              JSON.stringify({
                schema_version: 2,
                pid: hostPid,
                instance_id: instanceId,
                os_start_time: startTime,
                cwd: capturedClone,
              }),
            );
          },
          readProcessIdentity: (pid) =>
            pid === hostPid
              ? {
                  command: "node --experimental-strip-types scripts/quickstart-host-gate.mjs --instance-id " + instanceId + " -- src/main.ts",
                  os_start_time: startTime,
                  cwd: capturedClone,
                  instance_id: instanceId,
                }
              : null,
          execScript: async () => ({
            exitCode: 1,
            stdout: "",
            stderr: "failed with leaked key " + ${JSON.stringify(secretVal)} + "\\n",
            timedOut: false,
            sigint: false,
            groupExited: true,
          }),
          cleanupCompose: () => {
            composeCalled = true;
            composeStatus = 0;
            return { status: 0, stderr: "" };
          },
          runOrphanScanCmd: () => ({ status: 1, stdout: "", stderr: "" }),
        });

        let hostAliveAfter = true;
        try {
          process.kill(hostPid, 0);
        } catch (err) {
          hostAliveAfter = err && err.code === "EPERM";
        }
        process.stdout.write(
          JSON.stringify({
            exitCode: res.exitCode,
            stderr: res.stderr,
            composeCalled,
            composeStatus,
            hostAliveAfter,
          }),
        );
      } finally {
        try {
          process.kill(hostPid, "SIGKILL");
        } catch {
          // already exited
        }
      }
    `;

    const child = spawnSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", script], {
      encoding: "utf8",
      timeout: 3000,
    });
    expect(
      child.status,
      `onboarding-check blocked on .env FIFO: signal=${String(child.signal)} stderr=${child.stderr}`,
    ).toBe(0);
    const parsed = JSON.parse(child.stdout) as {
      exitCode: number;
      stderr: string;
      composeCalled: boolean;
      composeStatus: number;
      hostAliveAfter: boolean;
    };
    expect(parsed.exitCode).toBe(1);
    expect(parsed.hostAliveAfter).toBe(false);
    expect(parsed.composeCalled).toBe(true);
    expect(parsed.composeStatus).toBe(0);
    expect(parsed.stderr).not.toContain(secretVal);
    expect(parsed.stderr).toContain("[REDACTED");
  });
});
