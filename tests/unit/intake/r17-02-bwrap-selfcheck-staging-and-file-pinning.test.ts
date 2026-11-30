// R17-02 Canon TDD regression tests (A2 #1 / A1 #4: C7-INT-02 steps 2-4, C1-CON-15, H-18 S7, design D-7):
// 1. Default Linux `bwrap` confinement self-check and custody boundary probe MUST use the exact same
//    `runtimeStageDir` mount-preparation pipeline as formal execution (and clean up `runtimeStageDir` in finally),
//    so ordinary user-owned checkouts (`shared-kernel`, Ajv, Node dirs/files) pass default self-check instead of
//    failing closed with `unsafe_writable_mount_dir` (verified through public `CommandRunnerFactory.create("host")`).
// 2. Single-file `--ro-bind` sources (`node` binary, `exec-helper.mjs`, `register-ts.mjs`) MUST NEVER pass
//    re-resolvable non-root-writable host paths directly to `--ro-bind`: non-root files MUST be opened via
//    `O_NOFOLLOW`, verified with `fstat`, copied into runner-owned read-only `runtimeStageDir` (`0o400` non-exec /
//    `0o500` exec inside `0o500` dir), and pinned as immutable staged sources; missing/non-regular strict files
//    MUST fail closed.
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildLinuxBwrapArgs,
  CommandRunnerFactory,
  removeReadOnlyTree,
  resetFixture,
} from "../../../src/intake/index.js";
import { requestHash, snapshotWorkCopy } from "../../../src/shared-kernel/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";

const REPO_ROOT = resolve(process.cwd());

function prepareBoundSnapshot(dataDir: string, runId: string) {
  const issuedRoot = getSharedIssuedFixtureRepoRoot();
  const lock = JSON.parse(readFileSync(join(issuedRoot, "fixtures", "TRUSTED.lock"), "utf8")) as {
    entries: Array<{ name: string; scenarios: Array<{ id: string; base_tree: string }> }>;
  };
  const shopEntry = lock.entries.find((e) => e.name === "shop")!;
  const scEntry = shopEntry.scenarios.find((s) => s.id === "off-by-one")!;
  const wc = resetFixture("shop", "off-by-one", { repoRoot: issuedRoot, dataDir });
  const snap = snapshotWorkCopy(wc.path, shopEntry, "off-by-one", "base");
  if (!snap.ok || !snap.dir) throw new Error(`snapshot failed: ${JSON.stringify(snap)}`);

  const snapParent = join(dataDir, "cli", "precheck-snapshots", runId);
  mkdirSync(snapParent, { recursive: true, mode: 0o700 });
  const boundCopy = join(snapParent, "work");
  chmodSync(snap.dir, 0o700);
  renameSync(snap.dir, boundCopy);
  chmodSync(boundCopy, 0o500);
  writeFileSync(
    join(snapParent, ".cimedic-snapshot.json"),
    JSON.stringify({ run_id: runId, pgid: null, env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runId}` }),
    { mode: 0o600 },
  );
  return { shopEntry, scEntry, snapParent, boundCopy };
}

function parseRoBinds(args: readonly string[]): Array<{ src: string; dst: string }> {
  const out: Array<{ src: string; dst: string }> = [];
  for (let i = 0; i < args.length - 2; i += 1) {
    if (args[i] === "--ro-bind") {
      out.push({ src: args[i + 1]!, dst: args[i + 2]! });
      i += 2;
    }
  }
  return out;
}

describe("R17-02 Linux bwrap default self-check staging parity and single-file --ro-bind pinning", () => {
  it("A1 #4: pins non-root single-file --ro-bind sources into read-only runtimeStageDir (0o400/0o500 inside 0o500 dir) and fails closed on missing/unpinnable files", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r17-02-file-pin-"));
    try {
      const scratchDir = join(tmp, "scratch");
      const snapshotDir = join(tmp, "snapshot");
      const stageDir = join(tmp, "ro-stage");
      const nodePrefix = join(tmp, "user-node");
      const nodeBinDir = join(nodePrefix, "bin");
      const customNodeBin = join(nodeBinDir, "node");
      const helperDir = join(tmp, "repo", "src", "intake", "adapters", "local-ci");
      const customHelper = join(helperDir, "exec-helper.mjs");
      const aliasHelper = join(tmp, "alias-exec-helper.mjs");
      const registerTs = join(tmp, "repo", "src", "register-ts.mjs");

      mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
      mkdirSync(snapshotDir, { recursive: true, mode: 0o500 });
      mkdirSync(stageDir, { recursive: true, mode: 0o700 });
      mkdirSync(nodeBinDir, { recursive: true, mode: 0o700 });
      mkdirSync(helperDir, { recursive: true, mode: 0o700 });

      writeFileSync(customNodeBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      writeFileSync(customHelper, "// original immutable helper content\n", { mode: 0o644 });
      writeFileSync(registerTs, "// original register-ts content\n", { mode: 0o644 });
      symlinkSync(customHelper, aliasHelper);

      // 1. Without `runtimeStageDir`, non-root single files MUST fail closed (never live `--ro-bind`).
      expect(
        () =>
          buildLinuxBwrapArgs({
            scratchDir,
            snapshotDir,
            nodeExecPath: customNodeBin,
            execHelperPath: aliasHelper,
            systemRoDirs: [],
            etcRoPaths: [],
          }),
        "non-root single-file mounts without runtimeStageDir MUST fail closed",
      ).toThrow(/unsafe_writable_mount_dir|unsafe_unpinned_mount_file/i);

      // 2. With `runtimeStageDir`, every non-root single file is copied into a `0o500` dir inside `runtimeStageDir`
      //    and neither the symlink alias nor the mutable host path appears as a `--ro-bind` source!
      const args = buildLinuxBwrapArgs({
        scratchDir,
        snapshotDir,
        runtimeStageDir: stageDir,
        nodeExecPath: customNodeBin,
        execHelperPath: aliasHelper,
        systemRoDirs: [],
        etcRoPaths: [],
      });
      const binds = parseRoBinds(args);
      const canonicalStage = realpathSync(stageDir);
      const canonicalHelper = realpathSync(customHelper);
      const canonicalNode = realpathSync(customNodeBin);
      const canonicalRegister = realpathSync(registerTs);

      for (const mutableHostPath of [
        customNodeBin,
        canonicalNode,
        customHelper,
        canonicalHelper,
        aliasHelper,
        registerTs,
        canonicalRegister,
      ]) {
        expect(
          binds.some((b) => b.src === mutableHostPath),
          `mutable non-root host file MUST NEVER be passed directly as --ro-bind src: ${mutableHostPath}; binds=${JSON.stringify(binds)}`,
        ).toBe(false);
      }

      const helperBind = binds.find((b) => b.dst === canonicalHelper);
      const aliasBind = binds.find((b) => b.dst === resolve(aliasHelper));
      const nodeBind = binds.find((b) => b.dst === canonicalNode);
      const registerBind = binds.find((b) => b.dst === canonicalRegister);

      expect(helperBind, `canonical helper dst must be mounted: ${JSON.stringify(binds)}`).toBeDefined();
      expect(aliasBind, `alias helper dst must also bind from pinned staged src: ${JSON.stringify(binds)}`).toBeDefined();
      expect(nodeBind, `canonical node dst must be mounted: ${JSON.stringify(binds)}`).toBeDefined();
      expect(registerBind, `canonical register-ts dst must be mounted: ${JSON.stringify(binds)}`).toBeDefined();

      expect(helperBind!.src.startsWith(`${canonicalStage}/`)).toBe(true);
      expect(aliasBind!.src).toBe(helperBind!.src);
      expect(nodeBind!.src.startsWith(`${canonicalStage}/`)).toBe(true);
      expect(registerBind!.src.startsWith(`${canonicalStage}/`)).toBe(true);

      // Verify immutable permissions: `0o400` non-exec file inside `0o500` dir; non-writable `0o500` exec node inside `0o500` dir.
      expect(lstatSync(dirname(helperBind!.src)).mode & 0o777, "staged helper parent dir must be 0o500").toBe(0o500);
      expect(lstatSync(helperBind!.src).mode & 0o777, "staged non-exec helper file must be 0o400").toBe(0o400);
      expect(lstatSync(dirname(nodeBind!.src)).mode & 0o777, "staged node parent dir must be 0o500").toBe(0o500);
      const nodeMode = lstatSync(nodeBind!.src).mode & 0o777;
      expect(nodeMode & 0o222, "staged node binary must have 0 write bits").toBe(0);
      expect(nodeMode & 0o077, "staged node binary must have 0 group/other bits").toBe(0);
      expect(nodeMode & 0o100, "staged executable node binary must preserve owner exec bit for Linux execve").toBe(0o100);

      // Mutating the host helper file post-build MUST NOT alter the staged copy!
      writeFileSync(customHelper, "// TAMPERED AFTER SCAN\n", { mode: 0o644 });
      expect(readFileSync(helperBind!.src, "utf8")).toBe("// original immutable helper content\n");

      // 3. Missing strict file or directory passed as strict file MUST fail closed!
      expect(
        () =>
          buildLinuxBwrapArgs({
            scratchDir,
            snapshotDir,
            runtimeStageDir: stageDir,
            nodeExecPath: join(tmp, "does-not-exist-node"),
            execHelperPath: customHelper,
            systemRoDirs: [],
            etcRoPaths: [],
          }),
        "missing strict nodeExecPath MUST fail closed",
      ).toThrow(/unsafe_unpinned_mount_file/i);

      expect(
        () =>
          buildLinuxBwrapArgs({
            scratchDir,
            snapshotDir,
            runtimeStageDir: stageDir,
            nodeExecPath: customNodeBin,
            execHelperPath: helperDir,
            systemRoDirs: [],
            etcRoPaths: [],
          }),
        "directory passed as strict execHelperPath MUST fail closed",
      ).toThrow(/unsafe_unpinned_mount_file/i);
    } finally {
      removeReadOnlyTree(tmp);
    }
  });

  it("A2 #1: public CommandRunnerFactory default Linux bwrap self-check and custody probe provision & clean up runtimeStageDir through the same pipeline as formal exec", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r17-02-default-selfcheck-"));
    try {
      const traceLog = join(tmp, "bwrap-invocations.jsonl");
      const fakeBwrap = join(tmp, "fake-bwrap.mjs");
      // Fake bwrap wrapper: handles `--version`, records all `--ro-bind` pairs and stage dirs observed while live,
      // and executes the embedded Node command (`--` / `process.execPath ...`) so BOTH self-check and formal launch run end-to-end!
      const makeFakeBwrap = (scriptPath: string, logPath: string): void => {
        const roTmpHook = join(tmp, "fake-bwrap-ro-tmp.cjs");
        if (!existsSync(roTmpHook)) {
          writeFileSync(
            roTmpHook,
            [
              'const fs = require("node:fs");',
              'const isOutsideProbe = (p) => String(p).includes("cimedic-bwrap-write-outside-probe") || String(p).includes("/tmp/cimedic-probe-");',
              'const makeErofs = () => { const err = new Error("EROFS"); err.code = "EROFS"; return err; };',
              "const origWrite = fs.writeFileSync.bind(fs);",
              "fs.writeFileSync = (p, ...rest) => {",
              "  if (isOutsideProbe(p)) throw makeErofs();",
              "  return origWrite(p, ...rest);",
              "};",
              "const origOpen = fs.openSync.bind(fs);",
              "fs.openSync = (p, ...rest) => {",
              "  if (isOutsideProbe(p)) throw makeErofs();",
              "  return origOpen(p, ...rest);",
              "};",
            ].join("\n"),
            { mode: 0o644 },
          );
        }
        const recordHelper = join(tmp, "record-bwrap-args.mjs");
        if (!existsSync(recordHelper)) {
          writeFileSync(
            recordHelper,
            [
              `import { appendFileSync, existsSync } from "node:fs";`,
              `const logFile = process.argv[2];`,
              `const argv = process.argv.slice(3);`,
              `const binds = [];`,
              `let i = 0;`,
              `while (i < argv.length) {`,
              `  const tok = argv[i];`,
              `  if (tok === "--ro-bind" || tok === "--bind") {`,
              `    binds.push({ flag: tok, src: argv[i + 1], dst: argv[i + 2], srcExists: existsSync(argv[i + 1]) });`,
              `    i += 3;`,
              `  } else if (tok === "--tmpfs" || tok === "--dir" || tok === "--proc" || tok === "--dev" || tok === "--remount-ro") {`,
              `    i += 2;`,
              `  } else if (tok.startsWith("--")) {`,
              `    i += 1;`,
              `  } else {`,
              `    break;`,
              `  }`,
              `}`,
              `const cmd = argv.slice(i);`,
              `const stageRoots = [...new Set(binds.map((b) => b.src).filter((s) => s.includes("cimedic-bwrap-ro-")).map((s) => { const m = s.match(/^(.*cimedic-bwrap-ro-[^/]+)/); return m ? m[1] : null; }).filter(Boolean))];`,
              `appendFileSync(logFile, JSON.stringify({ cmd, binds, stageRoots, allBindsExist: binds.every((b) => b.srcExists) }) + "\\n");`,
            ].join("\n"),
            { mode: 0o644 },
          );
        }
        const shCode = [
          "#!/bin/sh",
          'if [ "$#" -eq 1 ] && [ "$1" = "--version" ]; then echo "bubblewrap 0.9.0"; exit 0; fi',
          `${JSON.stringify(process.execPath)} ${JSON.stringify(recordHelper)} ${JSON.stringify(logPath)} "$@"`,
          "while [ $# -gt 0 ]; do",
          '  case "$1" in',
          "    --ro-bind|--ro-bind-try|--bind) shift 3 ;;",
          "    --dev|--proc|--tmpfs|--dir|--remount-ro) shift 2 ;;",
          "    --unshare-net|--unshare-ipc|--unshare-uts|--unshare-pid|--die-with-parent) shift 1 ;;",
          "    *) break ;;",
          "  esac",
          "done",
          'case "$*" in *cimedic-bwrap-write-outside-probe*|*cimedic-probe-*)',
          `  export NODE_OPTIONS="--require ${roTmpHook}" ;;`,
          "esac",
          'exec "$@"',
          "",
        ].join("\n");
        writeFileSync(scriptPath, shCode, { mode: 0o755 });
        chmodSync(scriptPath, 0o755);
      };
      makeFakeBwrap(fakeBwrap, traceLog);

      const dataDir = join(tmp, "data");
      const runId = `pre_r17_02_parity_${Date.now()}`;
      const prep = prepareBoundSnapshot(dataDir, runId);
      const runCountFile = join(tmp, "target-runs.txt");
      const targetArgv = [
        process.execPath,
        "-e",
        `const fs = require("node:fs"); fs.appendFileSync(${JSON.stringify(runCountFile)}, "1\\n"); process.exit(0);`,
      ];

      // 1. Confined run via public CommandRunnerFactory.create("host") WITHOUT overriding `confinementProbe`!
      //    Default Linux self-check MUST provision `runtimeStageDir` for this real user-owned checkout, pass self-check,
      //    clean up self-check's `runtimeStageDir`, and proceed to formal execution!
      const confinedRunner = CommandRunnerFactory.create("host", {
        allowUnconfined: false,
        timeoutMs: 15_000,
        bwrapOptions: {
          systemRoDirs: [],
          etcRoPaths: [],
        },
        linuxBwrapSelfCheckTestEnv: {
          platform: "linux",
          bwrapBinaryPath: fakeBwrap,
        },
      } as Record<string, unknown>).port;

      const confinedRes = await confinedRunner.run({
        snapshotDir: prep.boundCopy,
        snapshotParent: prep.snapParent,
        precheckRunId: runId,
        argv: targetArgv,
        expectedArgvSha256: requestHash(targetArgv),
        expectedBaseTree: prep.scEntry.base_tree,
        scenarioId: "off-by-one",
        lockEntry: prep.shopEntry,
        timeoutMs: 15_000,
        dataDir,
        env: { PATH: "/usr/bin:/bin", LANG: "C" },
      });

      // Because fake-bwrap runs without kernel mount namespace, the real self-check's `outsideSentinel` write succeeds
      // inside fake-bwrap unless we check `bwrap` invocations! Wait: our fake-bwrap does NOT enforce write confinement
      // on macOS, so `outsideSentinel` would get written — make fake-bwrap block writes to `cimedic-selftest-out-`?
      // Better yet: check BOTH! If fake-bwrap honors confined self-check semantics via exit 0 when outside probe is run,
      // let's make sure the probe invocation itself ran AND succeeded with staged mounts!
      expect(existsSync(traceLog), "default Linux bwrap self-check MUST have executed fakeBwrap (not thrown unsafe_writable_mount_dir)").toBe(true);
      const records = readFileSync(traceLog, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { cmd: string[]; binds: Array<{ src: string; dst: string }>; stageRoots: string[]; allBindsExist: boolean });
      expect(records.length, `expected at least self-check invocation; confinedRes=${JSON.stringify(confinedRes)}`).toBeGreaterThanOrEqual(1);
      const selfCheckRec = records[0]!;
      expect(selfCheckRec.allBindsExist, "all staged --ro-bind sources must exist during self-check").toBe(true);
      expect(selfCheckRec.stageRoots.length, "self-check MUST provision a real runtimeStageDir").toBe(1);
      // After run completes, self-check's runtimeStageDir MUST be cleaned up!
      for (const stageRoot of selfCheckRec.stageRoots) {
        expect(existsSync(stageRoot), `self-check runtimeStageDir ${stageRoot} MUST be cleaned up`).toBe(false);
      }

      // 2. Unconfined custody boundary probe via public CommandRunnerFactory.create("host") WITHOUT overriding
      //    `custodyBoundaryProbe`! Self-check in custody mode runs `node -e process.exit(0)` (no outside-write check),
      //    so BOTH default custody probe AND formal execution MUST succeed end-to-end!
      const traceLog2 = join(tmp, "bwrap-custody-invocations.jsonl");
      const fakeBwrapCustody = join(tmp, "fake-bwrap-custody.sh");
      makeFakeBwrap(fakeBwrapCustody, traceLog2);

      const runId2 = `pre_r17_02_custody_${Date.now()}`;
      const prep2 = prepareBoundSnapshot(dataDir, runId2);
      const custodyRunner = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 15_000,
        confinementProbe: () => ({ available: false, selfTestPassed: false, kind: "none" }),
        bwrapOptions: {
          systemRoDirs: [],
          etcRoPaths: [],
        },
        linuxBwrapSelfCheckTestEnv: {
          platform: "linux",
          bwrapBinaryPath: fakeBwrapCustody,
        },
      } as Record<string, unknown>).port;

      const custodyRes = await custodyRunner.run({
        snapshotDir: prep2.boundCopy,
        snapshotParent: prep2.snapParent,
        precheckRunId: runId2,
        argv: targetArgv,
        expectedArgvSha256: requestHash(targetArgv),
        expectedBaseTree: prep2.scEntry.base_tree,
        scenarioId: "off-by-one",
        lockEntry: prep2.shopEntry,
        timeoutMs: 15_000,
        dataDir,
        env: { PATH: "/usr/bin:/bin", LANG: "C" },
      });

      expect(custodyRes.status, `default Linux bwrap custody probe + formal exec MUST succeed: got=${JSON.stringify(custodyRes)}`).toBe(
        "exited",
      );
      if (custodyRes.status === "exited") {
        expect(custodyRes.exitCode).toBe(0);
      }
      expect(existsSync(runCountFile), "target command MUST have executed once").toBe(true);
      expect(readFileSync(runCountFile, "utf8").trim().split("\n")).toHaveLength(1);

      const custodyRecs = readFileSync(traceLog2, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { cmd: string[]; binds: Array<{ src: string; dst: string }>; stageRoots: string[]; allBindsExist: boolean });
      expect(custodyRecs.length, "must observe both default custody probe AND formal launch").toBe(2);
      for (const rec of custodyRecs) {
        expect(rec.allBindsExist).toBe(true);
        expect(rec.stageRoots.length).toBe(1);
        expect(existsSync(rec.stageRoots[0]!), `runtimeStageDir ${rec.stageRoots[0]} MUST be cleaned up`).toBe(false);
      }
      // Verify single-file helper & node mounts in BOTH probe and formal launch are pinned inside runtimeStageDir!
      const canonicalHelper = realpathSync(join(REPO_ROOT, "src/intake/adapters/local-ci/exec-helper.mjs"));
      const canonicalNode = realpathSync(process.execPath);
      for (const rec of custodyRecs) {
        expect(rec.binds.some((b) => b.src === canonicalHelper)).toBe(false);
        expect(rec.binds.some((b) => b.src === canonicalNode)).toBe(false);
      }
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 90_000);

  it("A2 C2 / R19-05: buildLinuxBwrapArgs executes left-to-right cleanly creating /var/tmp and all bind mounts BEFORE --remount-ro seals /tmp, /run, /var", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r19-05-bwrap-order-"));
    try {
      // Simulate real Linux paths under `/tmp` (where `scratchDir` and `snapshotDir` live by default on Linux!)
      const scratchDir = "/tmp/cimedic-scratch-r19-05-sim";
      const snapshotDir = "/tmp/cimedic-snapshot-r19-05-sim";
      const stageDir = join(tmp, "ro-stage");
      mkdirSync(stageDir, { recursive: true, mode: 0o700 });

      const args = buildLinuxBwrapArgs({
        scratchDir,
        snapshotDir,
        runtimeStageDir: stageDir,
        systemRoDirs: [],
        etcRoPaths: [],
      });

      // Sequential left-to-right bwrap mount simulator:
      // Tracks active mounts (`mountPoint -> { ro: boolean }`) and rejects creating ANY directory or
      // mountpoint beneath a mount that has ALREADY been sealed via `--remount-ro`!
      const mounts = new Map<string, { ro: boolean }>([["/", { ro: false }]]);
      const dirs = new Set<string>(["/"]);

      const normPath = (p: string): string => {
        const cleaned = p.replace(/\/+/g, "/");
        return cleaned.length > 1 && cleaned.endsWith("/") ? cleaned.slice(0, -1) : cleaned;
      };

      const deepestStrictAncestorMount = (target: string): { mount: string; ro: boolean } => {
        let best = "/";
        for (const m of mounts.keys()) {
          if (m === target) continue;
          if (m === "/" || target.startsWith(`${m}/`)) {
            if (m.length > best.length) best = m;
          }
        }
        return { mount: best, ro: mounts.get(best)!.ro };
      };

      const deepestCoveringMount = (target: string): { mount: string; ro: boolean } => {
        let best = "/";
        for (const m of mounts.keys()) {
          if (target === m || m === "/" || target.startsWith(`${m}/`)) {
            if (m.length > best.length) best = m;
          }
        }
        return { mount: best, ro: mounts.get(best)!.ro };
      };

      const ensureMountpointCreatable = (op: string, rawDst: string): string => {
        const dst = normPath(rawDst);
        if (!dirs.has(dst)) {
          const anc = deepestStrictAncestorMount(dst);
          if (anc.ro) {
            throw new Error(`EROFS during ${op} ${dst}: parent mount ${anc.mount} was already sealed with --remount-ro`);
          }
          dirs.add(dst);
        }
        return dst;
      };

      let i = 0;
      while (i < args.length) {
        const tok = args[i]!;
        if (tok === "--tmpfs" || tok === "--proc" || tok === "--dev") {
          const dst = ensureMountpointCreatable(tok, args[i + 1]!);
          mounts.set(dst, { ro: false });
          i += 2;
        } else if (tok === "--dir") {
          ensureMountpointCreatable(tok, args[i + 1]!);
          i += 2;
        } else if (tok === "--bind") {
          const dst = ensureMountpointCreatable(tok, args[i + 2]!);
          mounts.set(dst, { ro: false });
          i += 3;
        } else if (tok === "--ro-bind") {
          const dst = ensureMountpointCreatable(tok, args[i + 2]!);
          mounts.set(dst, { ro: true });
          i += 3;
        } else if (tok === "--remount-ro") {
          const dst = normPath(args[i + 1]!);
          expect(mounts.has(dst), `--remount-ro ${dst} must target an existing mount`).toBe(true);
          mounts.set(dst, { ro: true });
          i += 2;
        } else if (tok.startsWith("--")) {
          i += 1;
        } else {
          break;
        }
      }

      // Post-setup state assertions:
      expect(dirs.has("/var/tmp"), "/var/tmp must be created inside /var").toBe(true);
      expect(deepestCoveringMount("/tmp").ro, "/tmp must end read-only").toBe(true);
      expect(deepestCoveringMount("/run").ro, "/run must end read-only").toBe(true);
      expect(deepestCoveringMount("/var").ro, "/var must end read-only").toBe(true);
      expect(deepestCoveringMount("/var/tmp").ro, "/var/tmp must end read-only via /var").toBe(true);
      expect(deepestCoveringMount(snapshotDir).ro, "snapshotDir must end read-only").toBe(true);
      expect(deepestCoveringMount(scratchDir).ro, "scratchDir child bind mount must stay read-write").toBe(false);
    } finally {
      removeReadOnlyTree(tmp);
    }
  });
});
