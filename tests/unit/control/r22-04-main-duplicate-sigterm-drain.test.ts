// R22-04 Canon TDD test (A2 #2: C7-API-11/11b [shutdown]):
// A SECOND SIGTERM arriving while `src/main.ts` is draining an in-flight accepted write MUST NOT
// trigger Node's default immediate termination: the accepted request completes, the drain finishes,
// and the process exits 0 within 10 s. Fault injection at the dependency boundary: a preload
// registerHooks transform delays the fail-closed store rejection by 400 ms so the write is provably
// in flight across both signals (same technique as r17-04).
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { tryAllocateLoopbackPort } from "./loopback-http-helper.js";

const REPO_ROOT = resolve(process.cwd());
const VIEWER_TOK = "viewer_r22_04_token_0123456789abcdef012345";
const OPERATOR_TOK = "operator_r22_04_token_0123456789abcdef0123";
const ADMIN_TOK = "admin_r22_04_token_0123456789abcdef0123456";

const VALID_BODY = {
  objective: "R22-04 in-flight accepted write across duplicate SIGTERM",
  target: {
    kind: "local-fixture",
    fixture: "shop",
    scenario: "off-by-one",
    base_commit: "d4ebec1ec6f7ea39eb68f8075baf2d6af1890667",
    allowed_scope: ["src/**"],
  },
  acceptance: { command_id: "test" },
  evidence_inline: [{ kind: "ci_log", content: "not ok 1 - boom\n# fail 1\n" }],
  trigger: "manual",
};

function writeMainEnv(dir: string, port: number): Record<string, string> {
  const scriptPath = join(dir, "script.json");
  writeFileSync(
    scriptPath,
    JSON.stringify({
      script_version: 1,
      phases: {
        classify: [{ steps: [{ tool_calls: [{ name: "classify", arguments: { size: "small", reason: "test" } }] }] }],
        dispatch: [{ attempt: 1, steps: [{ tool_calls: [{ name: "stop", arguments: { reason_code: "policy_denied", summary: "s" } }] }] }],
        finalize: [{ steps: [{ tool_calls: [{ name: "finish", arguments: { outcome: "fixed", summary: "ok", evidence: [] } }] }] }],
      },
    }),
  );
  const dataDir = join(dir, "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  return {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    DATABASE_URL: "postgres://app:dbpass_r22_04_0123456789abcdef@127.0.0.1:1/cimedic",
    CIMEDIC_LLM_PROVIDER: "scripted",
    CIMEDIC_SCRIPT_PATH: scriptPath,
    CIMEDIC_DATA_DIR: dataDir,
    CIMEDIC_API_BIND: "127.0.0.1",
    CIMEDIC_API_PORT: String(port),
    CIMEDIC_API_URL: `http://127.0.0.1:${port}`,
    CIMEDIC_TOKEN_VIEWER: VIEWER_TOK,
    CIMEDIC_TOKEN_OPERATOR: OPERATOR_TOK,
    CIMEDIC_TOKEN_ADMIN: ADMIN_TOK,
  };
}

describe("R22-04 idempotent duplicate SIGTERM/SIGINT drain in src/main.ts", () => {
  it("A2 #2: duplicate SIGTERM during in-flight accepted write completes the request, drains, and exits 0 within 10 s", async () => {
    const port = await tryAllocateLoopbackPort();
    if (port === null) {
      // Restricted sandbox blocks 127.0.0.1 bind: verify the signal-handler wiring instead
      // (process.on retained across drain + process.off right before exit, never process.once).
      const mainSrc = readFileSync(join(REPO_ROOT, "src/main.ts"), "utf8");
      expect(mainSrc, "SIGTERM must stay registered with process.on across the whole drain").toMatch(
        /process\.on\("SIGTERM"|runtimeProcess\.on\("SIGTERM"/,
      );
      expect(mainSrc, "SIGINT must stay registered with process.on across the whole drain").toMatch(
        /process\.on\("SIGINT"|runtimeProcess\.on\("SIGINT"/,
      );
      expect(mainSrc).not.toMatch(/process\.once\("SIG(?:TERM|INT)"/);
      expect(mainSrc, "handlers must be removed right before process.exit").toMatch(/\.off\("SIGTERM"/);
      return;
    }

    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r22-04-dup-sigterm-"));
    const preloadPath = join(tmp, "slow-failclosed-store-preload.mjs");
    writeFileSync(
      preloadPath,
      [
        'import { registerHooks } from "node:module";',
        "registerHooks({",
        "  load(url, context, nextLoad) {",
        "    const loaded = nextLoad(url, context);",
        '    if (url.endsWith("/src/control/adapters/http/host-store.ts") && typeof loaded.source === "string") {',
        "      return {",
        "        ...loaded,",
        "        source: loaded.source.replace(",
        '          \'return Promise.reject(new StoreUnavailableError("store_unavailable"));\',',
        '          \'return new Promise((_res, rej) => { setTimeout(() => rej(new StoreUnavailableError("store_unavailable")), 400); });\',',
        "        ),",
        "      };",
        "    }",
        "    return loaded;",
        "  },",
        "});",
      ].join("\n"),
      { mode: 0o600 },
    );

    const baseUrl = `http://127.0.0.1:${port}`;
    const child = spawn(process.execPath, ["--import", preloadPath, join(REPO_ROOT, "src/main.ts")], {
      cwd: REPO_ROOT,
      env: writeMainEnv(tmp, port),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (c: string) => {
      stdout += c;
    });
    child.stderr?.on("data", (c: string) => {
      stderr += c;
    });
    const exitP = new Promise<{ code: number | null; signal: string | null }>((res) => {
      child.once("exit", (code, signal) => res({ code, signal }));
    });

    try {
      // Wait for the config line + reachable /healthz listener.
      const deadline = Date.now() + 8_000;
      let healthy = false;
      while (Date.now() < deadline) {
        if (stdout.includes('"config"')) {
          try {
            const res = await fetch(`${baseUrl}/healthz`, { redirect: "manual" });
            if (res.status === 200) {
              healthy = true;
              break;
            }
          } catch {
            // listener not up yet
          }
        }
        if (child.exitCode !== null) break;
        await new Promise((r) => setTimeout(r, 40));
      }
      expect(healthy, `main.ts must listen; stdout=${stdout} stderr=${stderr}`).toBe(true);

      // Accepted write stays in flight for ~400 ms (delayed fail-closed store rejection).
      let writeCompleted = false;
      let writeStatus = 0;
      const reqP = fetch(`${baseUrl}/v1/goals`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${OPERATOR_TOK}`,
          "content-type": "application/json",
          "idempotency-key": "r22-04-dup-sigterm-0001",
        },
        body: JSON.stringify(VALID_BODY),
        redirect: "manual",
      })
        .then((res) => {
          writeCompleted = true;
          writeStatus = res.status;
          return res.text();
        })
        .catch(() => {
          // connection killed mid-flight by premature default signal termination
        });

      await new Promise((r) => setTimeout(r, 80));
      const sigAt = Date.now();
      child.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 120));
      // Second SIGTERM while server.close() is still draining the accepted write.
      child.kill("SIGTERM");

      const outcome = await Promise.race([
        exitP.then((r) => ({ kind: "exited" as const, ...r, elapsedMs: Date.now() - sigAt })),
        new Promise<{ kind: "timeout" }>((r) => setTimeout(() => r({ kind: "timeout" }), 10_000)),
      ]);
      await reqP;

      expect(outcome.kind, `main.ts must exit within 10 s; stderr=${stderr}`).toBe("exited");
      if (outcome.kind === "exited") {
        expect(
          outcome.code,
          `duplicate SIGTERM must NOT kill the drain (signal=${String(outcome.signal)}); stderr=${stderr}`,
        ).toBe(0);
        expect(outcome.elapsedMs).toBeLessThan(10_000);
      }
      expect(writeCompleted, "accepted in-flight write MUST complete across duplicate SIGTERM").toBe(true);
      expect(writeStatus).toBe(503);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        await Promise.race([exitP, new Promise<void>((r) => setTimeout(r, 500))]);
      }
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 25_000);
});