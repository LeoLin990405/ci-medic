// R4-5 TDD tests:
// - A1-#5: shipped fixtures/TRUSTED.lock has expected: {} (0 fabricated all-zero ids_sha256 placeholders),
//   strictly matches contracts/trusted-lock.v1.schema.json, and checkFixturesLock rejects all-zero placeholders.
// - A1-Imp2: cli-runner.ts verify-trace <file> and goal submit --request-file reject FIFOs & symlinks
//   non-blockingly with exit code 2.
// - A1-Imp3: cli-runner.ts aligns default state dir with C1 config precedence (CIMEDIC_DATA_DIR > YAML data_dir > ./data).
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { ApiClientFactory, EXIT_CODES, runCli } from "../../../src/control/index.js";
import { checkFixturesLock, writeStaticFixturesLock } from "../../../src/intake/index.js";

const REPO_ROOT = resolve(process.cwd());
const G1 = "g_01JD00000000000000000000G1";
const ZERO_SHA = "0".repeat(64);

function compileTrustedLockJsonSchema() {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  ajv.addKeyword({ keyword: "x-text", schemaType: "boolean" });
  ajv.addKeyword({ keyword: "x-max-bytes", schemaType: "number" });
  ajv.addSchema(JSON.parse(readFileSync(join(REPO_ROOT, "contracts/common.schema.json"), "utf8")));
  const schema = JSON.parse(readFileSync(join(REPO_ROOT, "contracts/trusted-lock.v1.schema.json"), "utf8"));
  return ajv.compile(schema);
}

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

describe("R4-5 TRUSTED.lock zero-placeholder removal, CLI non-blocking file reads, and C1 data_dir alignment", () => {
  it("A1-#5: shipped fixtures/TRUSTED.lock has non-empty expected entries (no all-zero ids_sha256), passes trusted-lock JSON schema, and --check rejects all-zero placeholder entries", () => {
    const validateJsonSchema = compileTrustedLockJsonSchema();
    const rawLock = JSON.parse(readFileSync(join(REPO_ROOT, "fixtures/TRUSTED.lock"), "utf8")) as {
      entries: Array<{
        name: string;
        manifest_sha256: string;
        scenarios: Array<{
          id: string;
          base_commit: string;
          base_tree: string;
          trusted_trees: string[];
          expected: Record<string, { ids_sha256: string; all_ok: boolean }>;
        }>;
      }>;
    };

    expect(validateJsonSchema(rawLock), JSON.stringify(validateJsonSchema.errors)).toBe(true);
    let scenarioCount = 0;
    for (const entry of rawLock.entries) {
      for (const sc of entry.scenarios) {
        scenarioCount += 1;
        expect(Object.keys(sc.expected).length, `${entry.name}/${sc.id}`).toBeGreaterThan(0);
      }
    }
    expect(scenarioCount).toBe(17);
    expect(JSON.stringify(rawLock)).not.toContain(ZERO_SHA);

    // Check that --check rejects an all-zero ids_sha256 placeholder in a runtime lock copy!
    const repoCopy = mkdtempSync(join(tmpdir(), "cimedic-r4-zero-lock-"));
    try {
      cpSync(join(REPO_ROOT, "fixtures"), join(repoCopy, "fixtures"), { recursive: true });
      cpSync(join(REPO_ROOT, "contracts"), join(repoCopy, "contracts"), { recursive: true });

      const cleanCheck = checkFixturesLock({ repoRoot: repoCopy });
      expect(cleanCheck.ok, cleanCheck.errors.join("; ")).toBe(true);

      // Write candidate lock: must NOT inject all-zero placeholders either
      writeStaticFixturesLock({ repoRoot: repoCopy });
      const candText = readFileSync(join(repoCopy, "fixtures/TRUSTED.lock.candidate"), "utf8");
      expect(candText).not.toContain(ZERO_SHA);

      // Plant an unissued all-zero placeholder into runtime TRUSTED.lock -> --check MUST reject!
      const polluted = structuredClone(rawLock);
      const shop = polluted.entries.find((e) => e.name === "shop")!;
      const offByOne = shop.scenarios.find((s) => s.id === "off-by-one")!;
      offByOne.expected[offByOne.base_tree] = { ids_sha256: ZERO_SHA, all_ok: false };
      for (const t of offByOne.trusted_trees) {
        offByOne.expected[t] = { ids_sha256: ZERO_SHA, all_ok: false };
      }
      writeFileSync(join(repoCopy, "fixtures/TRUSTED.lock"), `${JSON.stringify(polluted, null, 2)}\n`);

      const badCheck = checkFixturesLock({ repoRoot: repoCopy });
      expect(badCheck.ok).toBe(false);
      expect(badCheck.errors.join("\n")).toMatch(/placeholder|all-zero|ids_sha256/i);
    } finally {
      rmSync(repoCopy, { recursive: true, force: true });
    }
  }, 60_000);

  it("A1-Imp2: verify-trace and goal submit --request-file reject FIFOs and symlinks non-blockingly with exit code 2", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r4-cli-fifo-"));
    try {
      const fifoTrace = join(tmp, "trace-fifo.jsonl");
      const fifoReq = join(tmp, "req-fifo.json");
      expect(spawnSync("mkfifo", [fifoTrace]).status).toBe(0);
      expect(spawnSync("mkfifo", [fifoReq]).status).toBe(0);

      // Bounded child probe proves neither verify-trace nor goal submit --request-file blocks on a FIFO!
      const probe = join(tmp, "probe.mjs");
      writeFileSync(
        probe,
        [
          'import { register } from "node:module";',
          'import { pathToFileURL } from "node:url";',
          `await register(${JSON.stringify(join(REPO_ROOT, "src/register-ts.mjs"))}, pathToFileURL(${JSON.stringify(probe)}).href);`,
          `const { runCli, ApiClientFactory } = await import(${JSON.stringify(join(REPO_ROOT, "src/control/index.ts"))});`,
          "const mkIo = () => { let e = ''; return { io: { stdout: () => {}, stderr: (s) => { e += s; }, isTTY: false }, err: () => e }; };",
          "const io1 = mkIo();",
          `const c1 = await runCli(["verify-trace", ${JSON.stringify(fifoTrace)}], { env: {}, cwd: ${JSON.stringify(tmp)}, io: io1.io });`,
          "const io2 = mkIo();",
          `const c2 = await runCli(["goal", "submit", "--request-file", ${JSON.stringify(fifoReq)}], { env: { CIMEDIC_TOKEN_OPERATOR: "op-tok" }, cwd: ${JSON.stringify(tmp)}, io: io2.io, apiClient: ApiClientFactory.create("fake").port });`,
          "console.log(JSON.stringify({ c1, c2, e1: io1.err(), e2: io2.err() }));",
        ].join("\n"),
      );
      const res = spawnSync(process.execPath, [probe], { encoding: "utf8", timeout: 2_500 });
      expect(res.error).toBeUndefined();
      expect(res.status).toBe(0);
      const parsed = JSON.parse(res.stdout.trim()) as { c1: number; c2: number; e1: string; e2: string };
      expect(parsed.c1).toBe(EXIT_CODES.USAGE_OR_INPUT);
      expect(parsed.c2).toBe(EXIT_CODES.USAGE_OR_INPUT);

      // Symlinks MUST also be rejected with exit code 2
      const realReq = join(tmp, "real-req.json");
      writeFileSync(realReq, JSON.stringify({ idempotency_key: "r4-sym-req-0001", body: {} }));
      const symReq = join(tmp, "sym-req.json");
      symlinkSync(realReq, symReq);
      const ioSym = makeIo();
      const symCode = await runCli(["goal", "submit", "--request-file", symReq], {
        env: { CIMEDIC_TOKEN_OPERATOR: "op-tok", CIMEDIC_DATA_DIR: join(tmp, "data") },
        cwd: tmp,
        io: ioSym.io,
        apiClient: ApiClientFactory.create("fake").port,
      });
      expect(symCode).toBe(EXIT_CODES.USAGE_OR_INPUT);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("A1-Imp3: cli-runner resolves dataDir consistently with C1 config precedence (CIMEDIC_DATA_DIR > YAML data_dir > ./data)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r4-datadir-"));
    try {
      const reqFile = join(tmp, "req.json");
      writeFileSync(reqFile, JSON.stringify({ idempotency_key: "r4-datadir-key-01", body: {} }));
      const api = ApiClientFactory.create("fake", {
        handler: {
          submitGoal: async () => ({ created: true, goal: { id: G1, state: "classify" } }),
          getGoal: async (id) => ({ id, state: "classify", size: null, outcome: null, stop_reason: null }),
        },
      }).port;

      // Case 1: YAML data_dir via CIMEDIC_CONFIG (no CIMEDIC_DATA_DIR env)
      const cfgPath = join(tmp, "cimedic.yaml");
      writeFileSync(cfgPath, 'data_dir: "./yaml-data"\n');
      const io1 = makeIo();
      const code1 = await runCli(["goal", "submit", "--request-file", reqFile], {
        env: { CIMEDIC_TOKEN_OPERATOR: "op-tok", CIMEDIC_CONFIG: cfgPath },
        cwd: tmp,
        io: io1.io,
        apiClient: api,
      });
      expect(code1).toBe(EXIT_CODES.SUCCESS);
      expect(existsSync(join(tmp, "yaml-data", "cli", "last-goal"))).toBe(true);
      expect(readFileSync(join(tmp, "yaml-data", "cli", "last-goal"), "utf8").trim()).toBe(G1);

      // Case 2: No CIMEDIC_DATA_DIR and no CIMEDIC_CONFIG -> defaults to C1 ./data (NOT .cimedic-data)
      const cwd2 = join(tmp, "proj2");
      mkdirSync(cwd2, { recursive: true });
      const io2 = makeIo();
      const code2 = await runCli(["goal", "submit", "--request-file", reqFile], {
        env: { CIMEDIC_TOKEN_OPERATOR: "op-tok" },
        cwd: cwd2,
        io: io2.io,
        apiClient: api,
      });
      expect(code2).toBe(EXIT_CODES.SUCCESS);
      expect(existsSync(join(cwd2, "data", "cli", "last-goal"))).toBe(true);
      expect(existsSync(join(cwd2, ".cimedic-data"))).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
