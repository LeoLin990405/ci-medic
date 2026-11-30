// R10-01 TDD regression tests (Auditor 2 #1: C1-CFG-01, C7-KILL-01..03):
// 1. Client `kill` / `kill --all` / `kill --resume` via real `src/cli-main.ts` resolves `api_url` & `data_dir`
//    using C1 precedence WITHOUT reading server-only `script_path` files or failing on `CIMEDIC_RUNTIME=scripted`.
// 2. A missing/invalid `script_path` or a non-writer FIFO `script_path` MUST NOT exit 78 or hang client `kill`
//    before sending the HTTP request.
// 3. Genuine client config errors (symlink CIMEDIC_CONFIG, invalid YAML, non-http api_url, secrets in YAML)
//    still exit 78 with 0 HTTP requests.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { stoppedKillEvent } from "../../helpers/c1-kill-envelope.js";

const REPO_ROOT = resolve(process.cwd());
const GOAL_ID = "g_01JD00000000000000000000R1";

function writeMockFetchHook(tmp: string, logPath: string): string {
  const hookPath = join(tmp, "r10-01-fetch-hook.mjs");
  writeFileSync(
    hookPath,
    [
      'import { appendFileSync } from "node:fs";',
      `const logPath = ${JSON.stringify(logPath)};`,
      `const gid = ${JSON.stringify(GOAL_ID)};`,
      `const stoppedEvent = ${JSON.stringify(stoppedKillEvent(GOAL_ID))};`,
      'const hdrs = { get: (n) => (n.toLowerCase() === "x-cimedic-instance-id" ? "inst-r10-01" : null) };',
      "globalThis.fetch = async (input) => {",
      "  const url = String(input);",
      '  appendFileSync(logPath, url + "\\n");',
      '  if (url.endsWith("/healthz")) {',
      '    return { ok: true, status: 200, headers: hdrs, text: async () => JSON.stringify({ status: "ok" }) };',
      "  }",
      "  if (url.endsWith(`/v1/goals/${gid}/kill`)) {",
      '    return { ok: true, status: 202, headers: hdrs, text: async () => JSON.stringify({ accepted: true, request_id: "r_r1001_1", kill_id: "kill-11111111111111111111111111111111" }) };',
      "  }",
      '  if (url.endsWith("/v1/kill")) {',
      '    return { ok: true, status: 202, headers: hdrs, text: async () => JSON.stringify({ accepted: true, request_id: "r_r1001_2", kill_id: "kill-22222222222222222222222222222222", goal_ids: [gid] }) };',
      "  }",
      "  if (url.includes(`/v1/goals/${gid}/events`)) {",
      "    return { ok: true, status: 200, headers: hdrs, text: async () => JSON.stringify({ events: [stoppedEvent], next_after: null, has_more: false }) };",
      "  }",
      "  if (url.endsWith(`/v1/goals/${gid}`)) {",
      '    return { ok: true, status: 200, headers: hdrs, text: async () => JSON.stringify({ id: gid, state: "stopped", last_seq: 1 }) };',
      "  }",
      '  return { ok: false, status: 404, headers: hdrs, text: async () => JSON.stringify({ error: { code: "not_found", message: "nf" } }) };',
      "};",
    ].join("\n"),
  );
  return hookPath;
}

describe("R10-01 client kill CLI config parsing without reading server script_path", () => {
  it("A2 #1: real src/cli-main.ts kill posts to YAML api_url even when CIMEDIC_RUNTIME=scripted and script_path points to a missing file", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r10-01-missing-script-"));
    try {
      const dataDir = join(tmp, "data");
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      const missingScript = join(tmp, "does-not-exist-script.json");
      const yamlPath = join(tmp, "cimedic.yaml");
      writeFileSync(
        yamlPath,
        [
          'api_url: "http://127.0.0.1:19881"',
          `data_dir: ${JSON.stringify(dataDir)}`,
          'llm_provider: "scripted"',
          `script_path: ${JSON.stringify(missingScript)}`,
          "",
        ].join("\n"),
      );
      const logPath = join(tmp, "fetch.log");
      const hookPath = writeMockFetchHook(tmp, logPath);

      const res = spawnSync(
        process.execPath,
        ["--import", pathToFileURL(hookPath).href, join(REPO_ROOT, "src/cli-main.ts"), "kill", GOAL_ID],
        {
          cwd: tmp,
          encoding: "utf8",
          timeout: 10_000,
          env: {
            PATH: process.env["PATH"] ?? "/usr/bin:/bin",
            CIMEDIC_CONFIG: yamlPath,
            CIMEDIC_LLM_PROVIDER: "scripted",
            CIMEDIC_SCRIPT_PATH: missingScript,
            CIMEDIC_TOKEN_OPERATOR: "tok-op-short",
          },
        },
      );

      expect(res.status, `stdout=${res.stdout} stderr=${res.stderr}`).toBe(0);
      expect(existsSync(logPath), "kill must have sent HTTP request to configured api_url").toBe(true);
      const urls = readFileSync(logPath, "utf8").trim().split("\n");
      expect(urls).toContain(`http://127.0.0.1:19881/v1/goals/${GOAL_ID}/kill`);

      // C1-CFG-01 (R12-01 / A1 C2): unknown CIMEDIC_* key (CIMEDIC_RUNTIME=scripted) MUST exit 78 with 0 HTTP calls!
      const callsBeforeUnknown = readFileSync(logPath, "utf8").trim().split("\n").length;
      const resRuntime = spawnSync(
        process.execPath,
        ["--import", pathToFileURL(hookPath).href, join(REPO_ROOT, "src/cli-main.ts"), "kill", GOAL_ID],
        {
          cwd: tmp,
          encoding: "utf8",
          timeout: 10_000,
          env: {
            PATH: process.env["PATH"] ?? "/usr/bin:/bin",
            CIMEDIC_CONFIG: yamlPath,
            CIMEDIC_RUNTIME: "scripted",
            CIMEDIC_LLM_PROVIDER: "scripted",
            CIMEDIC_SCRIPT_PATH: missingScript,
            CIMEDIC_TOKEN_OPERATOR: "tok-op-short",
          },
        },
      );
      expect(resRuntime.status, `stdout=${resRuntime.stdout} stderr=${resRuntime.stderr}`).toBe(78);
      expect(resRuntime.stderr).toMatch(/unknown key CIMEDIC_RUNTIME/i);
      expect(readFileSync(logPath, "utf8").trim().split("\n").length).toBe(callsBeforeUnknown);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("A2 #1: real src/cli-main.ts kill --all does not block or exit 78 when script_path points to a non-writer FIFO", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r10-01-fifo-script-"));
    try {
      const dataDir = join(tmp, "data");
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      const fifoPath = join(tmp, "blocking-script.fifo");
      const mkfifoRes = spawnSync("/usr/bin/mkfifo", [fifoPath], { encoding: "utf8" });
      if (mkfifoRes.status !== 0) {
        // Fallback path on Linux where mkfifo may live in /bin or /usr/bin
        const fb = spawnSync("mkfifo", [fifoPath], { encoding: "utf8" });
        expect(fb.status, `mkfifo failed: ${fb.stderr}`).toBe(0);
      }

      const yamlPath = join(tmp, "cimedic.yaml");
      writeFileSync(
        yamlPath,
        [
          'api_url: "http://127.0.0.1:19882"',
          `data_dir: ${JSON.stringify(dataDir)}`,
          'llm_provider: "scripted"',
          `script_path: ${JSON.stringify(fifoPath)}`,
          "",
        ].join("\n"),
      );
      const logPath = join(tmp, "fetch.log");
      const hookPath = writeMockFetchHook(tmp, logPath);

      const res = spawnSync(
        process.execPath,
        ["--import", pathToFileURL(hookPath).href, join(REPO_ROOT, "src/cli-main.ts"), "kill", "--all"],
        {
          cwd: tmp,
          encoding: "utf8",
          timeout: 2_500,
          killSignal: "SIGKILL",
          env: {
            PATH: process.env["PATH"] ?? "/usr/bin:/bin",
            CIMEDIC_CONFIG: yamlPath,
            CIMEDIC_LLM_PROVIDER: "scripted",
            CIMEDIC_SCRIPT_PATH: fifoPath,
            CIMEDIC_TOKEN_ADMIN: "tok-admin-short",
          },
        },
      );

      expect(res.signal, `kill --all hung on FIFO script_path! stderr=${res.stderr}`).toBeNull();
      expect(res.status, `stdout=${res.stdout} stderr=${res.stderr}`).toBe(0);
      expect(existsSync(logPath), "kill --all must have posted to configured api_url").toBe(true);
      const urls = readFileSync(logPath, "utf8").trim().split("\n");
      expect(urls).toContain("http://127.0.0.1:19882/v1/kill");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("A2 #1: client config validation still exits 78 with 0 HTTP calls on invalid api_url, YAML secrets, or symlink CIMEDIC_CONFIG", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r10-01-bad-client-cfg-"));
    try {
      const logPath = join(tmp, "fetch.log");
      const hookPath = writeMockFetchHook(tmp, logPath);

      // Case 1: invalid api_url scheme
      const badUrlYaml = join(tmp, "bad-url.yaml");
      writeFileSync(badUrlYaml, 'api_url: "ftp://127.0.0.1:8787"\n');
      const r1 = spawnSync(
        process.execPath,
        ["--import", pathToFileURL(hookPath).href, join(REPO_ROOT, "src/cli-main.ts"), "kill", GOAL_ID],
        {
          cwd: tmp,
          encoding: "utf8",
          timeout: 8_000,
          env: {
            PATH: process.env["PATH"] ?? "/usr/bin:/bin",
            CIMEDIC_CONFIG: badUrlYaml,
            CIMEDIC_TOKEN_OPERATOR: "tok-op-valid",
          },
        },
      );
      expect(r1.status).toBe(78);

      // Case 2: secret embedded in YAML
      const secretYaml = join(tmp, "secret.yaml");
      writeFileSync(secretYaml, 'api_url: "http://127.0.0.1:19883"\ntoken_operator: "leaked"\n');
      const r2 = spawnSync(
        process.execPath,
        ["--import", pathToFileURL(hookPath).href, join(REPO_ROOT, "src/cli-main.ts"), "kill", GOAL_ID],
        {
          cwd: tmp,
          encoding: "utf8",
          timeout: 8_000,
          env: {
            PATH: process.env["PATH"] ?? "/usr/bin:/bin",
            CIMEDIC_CONFIG: secretYaml,
            CIMEDIC_TOKEN_OPERATOR: "tok-op-valid",
          },
        },
      );
      expect(r2.status).toBe(78);

      // Case 3: symlink CIMEDIC_CONFIG
      const realCfg = join(tmp, "real.yaml");
      writeFileSync(realCfg, 'api_url: "http://127.0.0.1:19883"\n');
      const symCfg = join(tmp, "sym.yaml");
      symlinkSync(realCfg, symCfg);
      const r3 = spawnSync(
        process.execPath,
        ["--import", pathToFileURL(hookPath).href, join(REPO_ROOT, "src/cli-main.ts"), "kill", GOAL_ID],
        {
          cwd: tmp,
          encoding: "utf8",
          timeout: 8_000,
          env: {
            PATH: process.env["PATH"] ?? "/usr/bin:/bin",
            CIMEDIC_CONFIG: symCfg,
            CIMEDIC_TOKEN_OPERATOR: "tok-op-valid",
          },
        },
      );
      expect(r3.status).toBe(78);
      expect(existsSync(logPath), "invalid client config must make 0 HTTP calls").toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);
});
