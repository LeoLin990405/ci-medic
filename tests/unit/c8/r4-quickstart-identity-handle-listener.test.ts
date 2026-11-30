// R4-5 Canon TDD reproduction tests for A1-C6 / A2-C3 (+ A1-Imp host env allowlist):
// 1. Background/foreground startup MUST obtain verifiable os_start_time BEFORE writing quickstart.pid or reporting ready;
//    when OS identity fails, it terminates via the held child handle and confirms exit BEFORE releasing quickstart.lock.
// 2. Pidfile write failure and readyz failure use the held child handle (never blind numeric killPid) and confirm child exit
//    BEFORE releasing quickstart.lock.
// 3. Listener verification matches BOTH address (e.g. 127.0.0.1) AND port AND PID (rejecting same port on a different IP).
// 4. Quickstart passes only an allowlisted minimal host environment (stripping AWS_SECRET_ACCESS_KEY, GH_TOKEN, PG_*).
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as quickstartMod from "../../../src/control/adapters/cli/quickstart.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

describe("R4-5 (A1-C6 / A2-C3): mandatory OS identity, handle-based cleanup before lock release, address+port listener bind, and allowlist env", () => {
  it("refuses to write quickstart.pid or report ready when os_start_time is unavailable, kills via child handle and confirms exit BEFORE releasing lock", async () => {
    const dir = tmp("r4-5-no-os-start");
    const events: string[] = [];
    let bareKillCalls = 0;
    let alive = true;

    const res = await quickstartMod.runQuickstart({
      repoDir: dir,
      args: ["--detach"],
      env: {},
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:18901" }),
      spawnHost: () =>
        ({
          pid: 81001,
          kill: () => {
            events.push(`handle-kill:lock=${String(existsSync(join(dir, "data/quickstart.op.lock")))}`);
            setTimeout(() => {
              alive = false;
              events.push(`child-exited:lock=${String(existsSync(join(dir, "data/quickstart.op.lock")))}`);
            }, 30);
          },
          waitExit: async () => {
            await new Promise<void>((r) => setTimeout(r, 60));
            return !alive;
          },
        }) as unknown as number,
      readProcessIdentity: () => null, // OS identity read fails!
      pollReady: async () => true,
      killPid: () => {
        bareKillCalls += 1;
      },
      isPidAlive: () => alive,
      stopTimeoutMs: 500,
    });

    expect(res.exitCode).not.toBe(0);
    expect(existsSync(join(dir, "data/quickstart.pid"))).toBe(false);
    expect(bareKillCalls).toBe(0);
    expect(events).toEqual(["handle-kill:lock=true", "child-exited:lock=true"]);
    expect(existsSync(join(dir, "data/quickstart.op.lock"))).toBe(false);
    expect(existsSync(join(dir, "data/quickstart.lock"))).toBe(false);
  });

  it("on pidfile write failure, terminates via held child handle and confirms exit BEFORE releasing quickstart.lock (never blind killPid)", async () => {
    const dir = tmp("r4-5-pid-write-fail");
    const events: string[] = [];
    let bareKillCalls = 0;
    let alive = true;

    const res = await quickstartMod.runQuickstart({
      repoDir: dir,
      args: ["--detach"],
      env: {},
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:18902" }),
      spawnHost: () => {
        // Obstruct quickstart.meta.json AFTER pre-spawn checks pass so pid/meta publish fails right after spawn!
        mkdirSync(join(dir, "data/quickstart.meta.json"), { recursive: true });
        return {
          pid: 81002,
          kill: () => {
            events.push(`handle-kill:lock=${String(existsSync(join(dir, "data/quickstart.op.lock")))}`);
            setTimeout(() => {
              alive = false;
              events.push(`child-exited:lock=${String(existsSync(join(dir, "data/quickstart.op.lock")))}`);
            }, 30);
          },
          waitExit: async () => {
            await new Promise<void>((r) => setTimeout(r, 60));
            return !alive;
          },
        } as unknown as number;
      },
      readProcessIdentity: () => ({
        command: "node --experimental-strip-types src/main.ts",
        os_start_time: "ticks:123456",
      }),
      pollReady: async () => true,
      killPid: () => {
        bareKillCalls += 1;
      },
      isPidAlive: () => alive,
      stopTimeoutMs: 500,
    });

    expect(res.exitCode).not.toBe(0);
    expect(bareKillCalls).toBe(0);
    expect(events).toEqual(["handle-kill:lock=true", "child-exited:lock=true"]);
    expect(existsSync(join(dir, "data/quickstart.op.lock"))).toBe(false);
    expect(existsSync(join(dir, "data/quickstart.lock"))).toBe(false);
  });

  it("matchesListenerOutput binds BOTH host address and port to expected PID (rejecting same port on another IP)", () => {
    const matcher = (quickstartMod as unknown as {
      matchesListenerOutput?: (
        output: string,
        tool: "lsof" | "ss",
        expectedHost: string,
        expectedPort: number,
        expectedPid: number,
      ) => boolean;
    }).matchesListenerOutput;
    expect(typeof matcher).toBe("function");

    // lsof -F pn output: PID 4242 listening on DIFFERENT address 127.0.0.2:8787 -> MUST reject for 127.0.0.1:8787!
    const lsofWrongAddr = "p4242\nn127.0.0.2:8787\n";
    expect(matcher!(lsofWrongAddr, "lsof", "127.0.0.1", 8787, 4242)).toBe(false);

    // lsof -F pn output: PID 4242 listening on IPv6 [::1]:8787 -> MUST reject when apiUrl explicitly targets IPv4 127.0.0.1!
    const lsofIpv6Only = "p4242\nn[::1]:8787\n";
    expect(matcher!(lsofIpv6Only, "lsof", "127.0.0.1", 8787, 4242)).toBe(false);

    // lsof -F pn output: PID 4242 listening on 127.0.0.1:8787 -> MUST accept!
    const lsofExact = "p4242\nn127.0.0.1:8787\n";
    expect(matcher!(lsofExact, "lsof", "127.0.0.1", 8787, 4242)).toBe(true);
    expect(matcher!(lsofExact, "lsof", "127.0.0.1", 8787, 9999)).toBe(false);

    // lsof wildcard *:8787 -> binds 127.0.0.1:8787
    expect(matcher!("p4242\nn*:8787\n", "lsof", "127.0.0.1", 8787, 4242)).toBe(true);

    // ss -tlnp output: reject 127.0.0.2:8787, accept 127.0.0.1:8787 and 0.0.0.0:8787
    const ssWrong = 'LISTEN 0 511 127.0.0.2:8787 0.0.0.0:* users:(("node",pid=4242,fd=18))\n';
    const ssRight = 'LISTEN 0 511 127.0.0.1:8787 0.0.0.0:* users:(("node",pid=4242,fd=18))\n';
    expect(matcher!(ssWrong, "ss", "127.0.0.1", 8787, 4242)).toBe(false);
    expect(matcher!(ssRight, "ss", "127.0.0.1", 8787, 4242)).toBe(true);
  });

  it("minimizes host child credentials via strict allowlist (stripping unrelated AWS/GH/PG secrets from .env and caller env)", async () => {
    const dir = tmp("r4-5-env-allowlist");
    writeFileSync(
      join(dir, ".env"),
      [
        "DATABASE_URL=postgres://app:pw@127.0.0.1:5432/cimedic",
        "ANTHROPIC_API_KEY=sk-ant-valid",
        "PG_OWNER_PASSWORD=owner-secret",
        "AWS_SECRET_ACCESS_KEY=aws-unrelated-secret",
        "GH_TOKEN=ghp_unrelated_secret",
      ].join("\n") + "\n",
    );

    let receivedEnv: Record<string, string | undefined> = {};
    const res = await quickstartMod.runQuickstart({
      repoDir: dir,
      args: ["--detach"],
      env: {
        AWS_SESSION_TOKEN: "aws-session-secret",
        GITHUB_TOKEN: "gh-caller-secret",
        CIMEDIC_API_URL: "http://127.0.0.1:18903",
      },
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:18903" }),
      spawnHost: (merged) => {
        receivedEnv = merged;
        return 81003;
      },
      readProcessIdentity: () => ({
        command: "node --experimental-strip-types src/main.ts",
        os_start_time: "ticks:999",
      }),
      pollReady: async () => true,
      isPidAlive: () => true,
    });

    expect(res.exitCode).toBe(0);
    expect(receivedEnv["DATABASE_URL"]).toBe("postgres://app:pw@127.0.0.1:5432/cimedic");
    expect(receivedEnv["ANTHROPIC_API_KEY"]).toBe("sk-ant-valid");
    expect(receivedEnv["CIMEDIC_API_URL"]).toBe("http://127.0.0.1:18903");
    expect(receivedEnv["PG_OWNER_PASSWORD"]).toBeUndefined();
    expect(receivedEnv["AWS_SECRET_ACCESS_KEY"]).toBeUndefined();
    expect(receivedEnv["AWS_SESSION_TOKEN"]).toBeUndefined();
    expect(receivedEnv["GH_TOKEN"]).toBeUndefined();
    expect(receivedEnv["GITHUB_TOKEN"]).toBeUndefined();
  });
});
