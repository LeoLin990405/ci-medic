import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  checkFixturesLock,
  CommandRunnerFactory,
  resetFixture,
  runLocalCi,
  scanSourceTreeSafety,
  writeStaticFixturesLock,
} from "../../../src/intake/index.js";
import { getSharedIssuedFixtureRepoRoot, writeIssuedTrustedLock } from "./issued-fixtures-helper.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function makeRepoCopy(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cpSync(join(REPO_ROOT, "fixtures"), join(dir, "fixtures"), { recursive: true });
  cpSync(join(REPO_ROOT, "contracts"), join(dir, "contracts"), { recursive: true });
  return dir;
}

describe("R2-2 filesystem O_NONBLOCK/symlink guards, candidate lock separation, and C1 config merge", () => {
  it("A1 #6 / A2 C5: rejects a named pipe (FIFO) via --evidence-file without blocking", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r2-fifo-"));
    try {
      const fifoPath = join(tmp, "trap.fifo");
      const mk = spawnSync("mkfifo", [fifoPath], { encoding: "utf8" });
      expect(mk.status).toBe(0);

      const helper = join(tmp, "run-fifo.mjs");
      const registerUrl = pathToFileURL(join(REPO_ROOT, "src/register-ts.mjs")).href;
      const triggerUrl = pathToFileURL(join(REPO_ROOT, "src/intake/adapters/local-ci/trigger.ts")).href;
      writeFileSync(
        helper,
        [
          `import { register } from "node:module";`,
          `await register(${JSON.stringify(registerUrl)}, import.meta.url);`,
          `const { runLocalCi } = await import(${JSON.stringify(triggerUrl)});`,
          `let err = "";`,
          `const code = await runLocalCi(["--scenario", "two-modules", "--evidence-file", ${JSON.stringify(fifoPath)}], {`,
          `  repoRoot: ${JSON.stringify(REPO_ROOT)},`,
          `  env: { PATH: process.env.PATH ?? "" },`,
          `  cwd: ${JSON.stringify(tmp)},`,
          `  stdout: () => {},`,
          `  stderr: (s) => { err += s; },`,
          `  submitGoal: async () => ({ created: true, goalId: "g_never" }),`,
          `});`,
          `process.stderr.write(err);`,
          `process.exit(code);`,
        ].join("\n"),
      );

      const started = Date.now();
      const res = spawnSync(process.execPath, [helper], {
        encoding: "utf8",
        timeout: 5_000,
      });
      const elapsedMs = Date.now() - started;

      expect(res.error).toBeUndefined();
      expect(res.status).toBe(2);
      expect(res.stderr).toMatch(/regular file/i);
      expect(elapsedMs).toBeLessThan(4_500);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("A2 C5: rejects --prepare-only --out when a parent directory is a symlink and writes 0 files outside", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r2-out-sym-"));
    try {
      const outsideDir = join(tmp, "outside");
      const workCwd = join(tmp, "cwd");
      const dataDir = join(tmp, "data");
      mkdirSync(outsideDir, { recursive: true });
      mkdirSync(workCwd, { recursive: true });
      const symParent = join(workCwd, "sym-parent");
      symlinkSync(outsideDir, symParent);

      let stderr = "";
      const fakeRunner = CommandRunnerFactory.create("fake", {
        run: async () => ({ status: "exited", exitCode: 1, output: "not ok 1 - boom\n# fail 1\n" }),
      }).port;

      const code = await runLocalCi(
        ["--scenario", "two-modules", "--prepare-only", "--out", "sym-parent/prepared.json"],
        {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
          env: { CIMEDIC_DATA_DIR: dataDir, PATH: process.env["PATH"] ?? "" },
          cwd: workCwd,
          runner: fakeRunner,
          stdout: () => undefined,
          stderr: (s) => {
            stderr += s;
          },
          submitGoal: async () => ({ created: true, goalId: "g_never" }),
        },
      );

      expect(code).toBe(2);
      expect(stderr).toMatch(/symlink/i);
      expect(readdirSync(outsideDir)).toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("A1 #6 / A2 C5: rejects symlinked base-tree root in scanSourceTreeSafety and resetFixture with 0 git calls", () => {
    const repoCopy = makeRepoCopy("cimedic-r2-root-sym-");
    writeIssuedTrustedLock(join(repoCopy, "fixtures"));
    const outsideDir = mkdtempSync(join(tmpdir(), "cimedic-r2-outside-src-"));
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r2-data-"));
    try {
      writeFileSync(join(outsideDir, "secret.txt"), "do-not-read\n");
      const baseTree = join(repoCopy, "fixtures/shop/base-tree");
      rmSync(baseTree, { recursive: true, force: true });
      symlinkSync(outsideDir, baseTree);

      expect(() => scanSourceTreeSafety(baseTree, "shop/base-tree")).toThrow(/symlink not allowed/i);

      let gitCalls = 0;
      expect(() =>
        resetFixture("shop", "off-by-one", {
          repoRoot: repoCopy,
          dataDir,
          runGit: () => {
            gitCalls += 1;
            return { status: 0, stdout: "", stderr: "" };
          },
        }),
      ).toThrow(/symlink not allowed/i);
      expect(gitCalls).toBe(0);
    } finally {
      rmSync(repoCopy, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("A1 #3 / A2 C5: rejects symlinked TRUSTED.lock in both runLocalCi (exit 4, 0 exec) and resetFixture (0 git calls)", async () => {
    const repoCopy = makeRepoCopy("cimedic-r2-lock-sym-");
    const outsideDir = mkdtempSync(join(tmpdir(), "cimedic-r2-lock-ext-"));
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r2-lock-data-"));
    try {
      const realLock = join(repoCopy, "fixtures/TRUSTED.lock");
      const movedLock = join(outsideDir, "REAL-TRUSTED.lock");
      writeFileSync(movedLock, readFileSync(realLock));
      unlinkSync(realLock);
      symlinkSync(movedLock, realLock);

      let runnerCalls = 0;
      let submitCalls = 0;
      let stderr = "";
      const fakeRunner = CommandRunnerFactory.create("fake", {
        run: async () => {
          runnerCalls += 1;
          return { status: "exited", exitCode: 1, output: "# fail 1\n" };
        },
      }).port;

      const code = await runLocalCi(["--scenario", "off-by-one"], {
        repoRoot: repoCopy,
        env: { CIMEDIC_DATA_DIR: dataDir, PATH: process.env["PATH"] ?? "" },
        cwd: repoCopy,
        runner: fakeRunner,
        stdout: () => undefined,
        stderr: (s) => {
          stderr += s;
        },
        submitGoal: async () => {
          submitCalls += 1;
          return { created: true, goalId: "g_never" };
        },
      });

      expect(code).toBe(4);
      expect(stderr).toMatch(/manifest_untrusted/i);
      expect(runnerCalls).toBe(0);
      expect(submitCalls).toBe(0);

      let gitCalls = 0;
      expect(() =>
        resetFixture("shop", "off-by-one", {
          repoRoot: repoCopy,
          dataDir,
          runGit: () => {
            gitCalls += 1;
            return { status: 0, stdout: "", stderr: "" };
          },
        }),
      ).toThrow(/symlink not allowed/i);
      expect(gitCalls).toBe(0);
    } finally {
      rmSync(repoCopy, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 15_000);

  it("A1 #3 / A2 C9: writeStaticFixturesLock writes candidate lock separately without granting runtime trust, and rejects invalid mock mode identically to --check", async () => {
    const repoCopy = makeRepoCopy("cimedic-r2-cand-lock-");
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r2-cand-data-"));
    try {
      const lockPath = join(repoCopy, "fixtures/TRUSTED.lock");
      const candidatePath = join(repoCopy, "fixtures/TRUSTED.lock.candidate");
      const beforeLockBytes = readFileSync(lockPath, "utf8");

      // Modify a fixture manifest (adding harmless whitespace changes manifest_sha256)
      const manifestPath = join(repoCopy, "fixtures/shop/cimedic.json");
      writeFileSync(manifestPath, `${readFileSync(manifestPath, "utf8")}\n`);

      // Running writeStaticFixturesLock with default output MUST NOT overwrite fixtures/TRUSTED.lock
      writeStaticFixturesLock({ repoRoot: repoCopy });
      expect(readFileSync(lockPath, "utf8")).toBe(beforeLockBytes);
      expect(existsSync(candidatePath)).toBe(true);

      // Runtime local-ci MUST still reject the unreviewed manifest drift even after candidate lock generation!
      let runnerCalls = 0;
      const fakeRunner = CommandRunnerFactory.create("fake", {
        run: async () => {
          runnerCalls += 1;
          return { status: "exited", exitCode: 1, output: "# fail 1\n" };
        },
      }).port;

      const code = await runLocalCi(["--scenario", "off-by-one"], {
        repoRoot: repoCopy,
        env: { CIMEDIC_DATA_DIR: dataDir, PATH: process.env["PATH"] ?? "" },
        cwd: repoCopy,
        runner: fakeRunner,
        stdout: () => undefined,
        stderr: () => undefined,
        submitGoal: async () => ({ created: true, goalId: "g_never" }),
      });
      expect(code).toBe(4);
      expect(runnerCalls).toBe(0);

      // Now inject an invalid mock mode -> BOTH checkFixturesLock and writeStaticFixturesLock must reject it
      const mockPath = join(repoCopy, "fixtures/shop/scenarios/off-by-one/mock.json");
      writeFileSync(mockPath, JSON.stringify({ mode: "nonexistent_mock_mode" }, null, 2));
      const checkRes = checkFixturesLock({ repoRoot: repoCopy });
      expect(checkRes.ok).toBe(false);
      expect(checkRes.errors.join("\n")).toMatch(/invalid mock mode/i);
      expect(() => writeStaticFixturesLock({ repoRoot: repoCopy })).toThrow(/invalid mock mode/i);
      expect(readFileSync(lockPath, "utf8")).toBe(beforeLockBytes);
    } finally {
      rmSync(repoCopy, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("A2 C6: local-ci merges CIMEDIC_CONFIG YAML + env flags with strict validation (0 reset, 0 exec on refusal/invalid)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r2-cfg-"));
    try {
      const yamlOn = join(tmp, "container-on.yaml");
      writeFileSync(yamlOn, "flags:\n  sandbox.container: true\n");

      const yamlInvalid = join(tmp, "container-bad.yaml");
      writeFileSync(yamlInvalid, 'flags:\n  sandbox.container: "yes"\n');

      // Case 1: YAML enables sandbox.container without env -> exit 4, 0 reset, 0 exec
      const dataDir1 = join(tmp, "data1");
      let calls1 = 0;
      let err1 = "";
      const code1 = await runLocalCi(["--scenario", "off-by-one"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        env: {
          CIMEDIC_CONFIG: yamlOn,
          CIMEDIC_DATA_DIR: dataDir1,
          PATH: process.env["PATH"] ?? "",
        },
        cwd: tmp,
        runner: CommandRunnerFactory.create("fake", {
          run: async () => {
            calls1 += 1;
            return { status: "exited", exitCode: 0, output: "" };
          },
        }).port,
        stdout: () => undefined,
        stderr: (s) => {
          err1 += s;
        },
        submitGoal: async () => ({ created: true, goalId: "g_never" }),
      });
      expect(code1).toBe(4);
      expect(err1).toMatch(/container_required/i);
      expect(calls1).toBe(0);
      expect(existsSync(join(dataDir1, "fixtures-work"))).toBe(false);

      // Case 2: Env CIMEDIC_FLAG_SANDBOX_CONTAINER=false overrides YAML true -> allowed to run
      const dataDir2 = join(tmp, "data2");
      let calls2 = 0;
      const code2 = await runLocalCi(["--scenario", "off-by-one"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        env: {
          CIMEDIC_CONFIG: yamlOn,
          CIMEDIC_FLAG_SANDBOX_CONTAINER: "false",
          CIMEDIC_DATA_DIR: dataDir2,
          PATH: process.env["PATH"] ?? "",
        },
        cwd: tmp,
        runner: CommandRunnerFactory.create("fake", {
          run: async () => {
            calls2 += 1;
            return { status: "exited", exitCode: 0, output: "" };
          },
        }).port,
        stdout: () => undefined,
        stderr: () => undefined,
        submitGoal: async () => ({ created: true, goalId: "g_never" }),
      });
      expect(code2).toBe(3); // exit 0 from tests -> nothing to submit (exit 3)
      expect(calls2).toBe(1);

      // Case 3: Invalid boolean in env -> exit 78 (CONFIG_ERROR), 0 reset, 0 exec
      const dataDir3 = join(tmp, "data3");
      let calls3 = 0;
      let err3 = "";
      const code3 = await runLocalCi(["--scenario", "off-by-one"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        env: {
          CIMEDIC_FLAG_SANDBOX_CONTAINER: "maybe",
          CIMEDIC_DATA_DIR: dataDir3,
          PATH: process.env["PATH"] ?? "",
        },
        cwd: tmp,
        runner: CommandRunnerFactory.create("fake", {
          run: async () => {
            calls3 += 1;
            return { status: "exited", exitCode: 0, output: "" };
          },
        }).port,
        stdout: () => undefined,
        stderr: (s) => {
          err3 += s;
        },
        submitGoal: async () => ({ created: true, goalId: "g_never" }),
      });
      expect(code3).toBe(78);
      expect(err3).toMatch(/CIMEDIC_FLAG_SANDBOX_CONTAINER/i);
      expect(calls3).toBe(0);
      expect(existsSync(join(dataDir3, "fixtures-work"))).toBe(false);

      // Case 4: Invalid boolean in YAML -> exit 78 (CONFIG_ERROR), 0 reset, 0 exec
      const dataDir4 = join(tmp, "data4");
      let calls4 = 0;
      const code4 = await runLocalCi(["--scenario", "off-by-one"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        env: {
          CIMEDIC_CONFIG: yamlInvalid,
          CIMEDIC_DATA_DIR: dataDir4,
          PATH: process.env["PATH"] ?? "",
        },
        cwd: tmp,
        runner: CommandRunnerFactory.create("fake", {
          run: async () => {
            calls4 += 1;
            return { status: "exited", exitCode: 0, output: "" };
          },
        }).port,
        stdout: () => undefined,
        stderr: () => undefined,
        submitGoal: async () => ({ created: true, goalId: "g_never" }),
      });
      expect(code4).toBe(78);
      expect(calls4).toBe(0);
      expect(existsSync(join(dataDir4, "fixtures-work"))).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);
});
