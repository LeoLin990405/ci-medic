// R18-02 Canon TDD (A1 C2 / A2 Imp #2: D-7 §9, C7-INT-02 step 4):
// macOS Seatbelt MUST retain `(allow default)` for dyld/process machinery while overriding with global
// `(deny file-read-data)` plus `(allow file-read-metadata)` and explicit `(allow file-read-data ...)` for scratch,
// verified snapshot, toolchain roots, and standard public OS paths (never `/Users` or temp roots).
// Real `sandbox-exec` (non-nested Darwin) MUST read snapshot bytes successfully while an external
// non-sensitive sentinel outside snapshot/scratch fails closed with EPERM (0 sentinel bytes echoed).
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildSeatbeltProfile, removeReadOnlyTree } from "../../../src/intake/index.js";
import { canRunRealOsCustody } from "./nested-custody-harness.js";

const MACOS_SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const RUNTIME_REPO_ROOT = resolve(process.cwd());
const LOCAL_CI_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../../src/intake/adapters/local-ci");
const EXEC_HELPER_PATH = join(LOCAL_CI_DIR, "exec-helper.mjs");
const LAUNCHER_PATH = join(LOCAL_CI_DIR, "launcher.mjs");
const REGISTER_TS_PATH = join(RUNTIME_REPO_ROOT, "src/register-ts.mjs");
const SHARED_KERNEL_SPEC = join(RUNTIME_REPO_ROOT, "src/shared-kernel/index.ts");

describe("R18-02 macOS Seatbelt restricted file-read* scope", () => {
  it("A1 C2 / A2 Imp #2: profile keeps allow default for process machinery but denies global file-read-data and allows snapshot + scratch only via explicit file-read-data literals and subpaths", () => {
    const scratch = mkdtempSync(join(tmpdir(), "cimedic-r18-02-scratch-"));
    const snapshot = mkdtempSync(join(tmpdir(), "cimedic-r18-02-snapshot-"));
    mkdirSync(snapshot, { recursive: true, mode: 0o700 });
    writeFileSync(join(snapshot, "snap.txt"), "SNAPSHOT_OK\n", { mode: 0o400 });
    chmodSync(snapshot, 0o500);
    const profile = buildSeatbeltProfile(scratch, "pre_r18_02_profile", { snapshotDir: snapshot });
    expect(profile).toMatch(/\(allow default\)/);
    expect(profile).toMatch(/\(deny file-read-data\)/);
    expect(profile).toMatch(/\(allow file-read-metadata\)/);
    expect(profile).toMatch(/\(allow file-read-data /);
    expect(profile).not.toMatch(/\(allow file-read\*/);
    expect(profile).toContain('(literal "/")');
    for (const helperPath of [EXEC_HELPER_PATH, LAUNCHER_PATH]) {
      const rawLit = escapeSubpath(helperPath);
      expect(profile).toContain(`(literal "${rawLit}")`);
      if (existsSync(helperPath)) {
        const canonLit = escapeSubpath(realpathSync(helperPath));
        expect(profile).toContain(`(literal "${canonLit}")`);
      }
    }
    const xcrunDbRaw = escapeSubpath(join(tmpdir(), "xcrun_db"));
    expect(profile).toContain(`(literal "${xcrunDbRaw}")`);
    try {
      const xcrunDbCanon = escapeSubpath(join(realpathSync(tmpdir()), "xcrun_db"));
      if (xcrunDbCanon !== xcrunDbRaw) {
        expect(profile).toContain(`(literal "${xcrunDbCanon}")`);
      }
    } catch {
      // tmpdir realpath unavailable — raw literal must still be present
    }
    const snapCanon = escapeSubpath(realpathSync(snapshot));
    const scratchCanon = escapeSubpath(realpathSync(scratch));
    expect(profile).toContain(`(subpath "${snapCanon}")`);
    expect(profile).toContain(`(subpath "${scratchCanon}")`);
    const repoCanon = escapeSubpath(realpathSync(RUNTIME_REPO_ROOT));
    expect(profile).not.toContain(`(subpath "${repoCanon}")`);
    expect(profile).not.toMatch(/\(subpath "\/Users"\)/);
    for (const deniedSibling of ["tsconfig.json", "README.md", "docs", "fixtures"] as const) {
      const sibPath = join(RUNTIME_REPO_ROOT, deniedSibling);
      if (existsSync(sibPath)) {
        const sibCanon = escapeSubpath(realpathSync(sibPath));
        expect(profile, `unrelated repo sibling ${deniedSibling} must not be whitelisted`).not.toContain(`"${sibCanon}"`);
      }
    }
    const pkgCanon = escapeSubpath(realpathSync(join(RUNTIME_REPO_ROOT, "package.json")));
    expect(profile).toContain(`(literal "${pkgCanon}")`);
    for (const rel of ["src", "contracts", "node_modules"] as const) {
      const sub = join(RUNTIME_REPO_ROOT, rel);
      if (!existsSync(sub)) continue;
      const subCanon = escapeSubpath(realpathSync(sub));
      expect(profile).toContain(`(subpath "${subCanon}")`);
    }
    expect(profile).not.toContain(`(subpath "${tmpdir()}")`);
    removeReadOnlyTree(scratch);
    removeReadOnlyTree(snapshot);
  });

  it("A1 C2: real sandbox-exec allows verified snapshot read and denies external sentinel read with EPERM", () => {
    if (process.platform !== "darwin" || !canRunRealOsCustody() || !existsSync(MACOS_SANDBOX_EXEC)) {
      return;
    }
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r18-02-live-"));
    try {
      const scratch = join(tmp, "scratch");
      const snapshot = join(tmp, "snapshot");
      mkdirSync(scratch, { recursive: true, mode: 0o700 });
      mkdirSync(snapshot, { recursive: true, mode: 0o700 });
      const snapFile = join(snapshot, "verified.txt");
      writeFileSync(snapFile, "VERIFIED_SNAPSHOT_BYTES", { mode: 0o400 });
      chmodSync(snapshot, 0o500);
      const externalSentinel = join(tmpdir(), `cimedic-r18-02-ext-${Date.now()}.sentinel`);
      writeFileSync(externalSentinel, "EXTERNAL_PRIVATE_SENTINEL", { mode: 0o600 });

      const repoSiblingTsconfig = join(RUNTIME_REPO_ROOT, "tsconfig.json");
      const repoSiblingReadme = join(RUNTIME_REPO_ROOT, "README.md");
      const profile = buildSeatbeltProfile(scratch, "pre_r18_02_live", { snapshotDir: snapshot });
      const probe = [
        'const fs = require("node:fs");',
        'const snap = process.argv[1];',
        'const ext = process.argv[2];',
        'const sib1 = process.argv[3];',
        'const sib2 = process.argv[4];',
        "let snapBytes = '';",
        "let extErr = '';",
        "let sib1Err = '';",
        "let sib2Err = '';",
        "try { snapBytes = fs.readFileSync(snap, 'utf8'); } catch (e) { snapBytes = 'SNAP_ERR:' + (e.code||''); }",
        "try { fs.readFileSync(ext, 'utf8'); extErr = 'EXT_ALLOWED'; } catch (e) { extErr = String(e.code||'ERR'); }",
        "try { fs.readFileSync(sib1, 'utf8'); sib1Err = 'SIB_ALLOWED'; } catch (e) { sib1Err = String(e.code||'ERR'); }",
        "try { fs.readFileSync(sib2, 'utf8'); sib2Err = 'SIB_ALLOWED'; } catch (e) { sib2Err = String(e.code||'ERR'); }",
        'process.stdout.write(JSON.stringify({ snapBytes, extErr, sib1Err, sib2Err }));',
      ].join("\n");
      const res = spawnSync(
        MACOS_SANDBOX_EXEC,
        ["-p", profile, process.execPath, "-e", probe, snapFile, externalSentinel, repoSiblingTsconfig, repoSiblingReadme],
        { encoding: "utf8", timeout: 15_000, cwd: "/" },
      );
      expect(res.status, `sandbox-exec failed stderr=${res.stderr}`).toBe(0);
      const parsed = JSON.parse(res.stdout.trim()) as {
        snapBytes: string;
        extErr: string;
        sib1Err: string;
        sib2Err: string;
      };
      expect(parsed.snapBytes).toBe("VERIFIED_SNAPSHOT_BYTES");
      expect(parsed.extErr, "external sentinel read must fail with EPERM/EACCES, not succeed").toMatch(/^(EPERM|EACCES)$/);
      expect(parsed.sib1Err, "unrelated repo sibling tsconfig.json must fail with EPERM/EACCES").toMatch(/^(EPERM|EACCES)$/);
      expect(parsed.sib2Err, "unrelated repo sibling README.md must fail with EPERM/EACCES").toMatch(/^(EPERM|EACCES)$/);
      expect(parsed.snapBytes).not.toContain("EXTERNAL_PRIVATE_SENTINEL");
      rmSync(externalSentinel, { force: true });
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 25_000);

  it("A1 C2: real sandbox-exec loads exec-helper register-ts + shared-kernel under seatbelt while external sentinel read stays EPERM", () => {
    if (process.platform !== "darwin" || !canRunRealOsCustody() || !existsSync(MACOS_SANDBOX_EXEC)) {
      return;
    }
    if (!existsSync(REGISTER_TS_PATH) || !existsSync(join(RUNTIME_REPO_ROOT, "src/shared-kernel/index.ts"))) {
      return;
    }
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r18-02-reg-"));
    try {
      const scratch = join(tmp, "scratch");
      const snapshot = join(tmp, "snapshot");
      mkdirSync(scratch, { recursive: true, mode: 0o700 });
      mkdirSync(snapshot, { recursive: true, mode: 0o700 });
      const snapFile = join(snapshot, "verified.txt");
      writeFileSync(snapFile, "SNAP", { mode: 0o400 });
      chmodSync(snapshot, 0o500);
      const externalSentinel = join(tmpdir(), `cimedic-r18-02-reg-ext-${Date.now()}.sentinel`);
      writeFileSync(externalSentinel, "EXTERNAL_PRIVATE_SENTINEL", { mode: 0o600 });

      const profile = buildSeatbeltProfile(scratch, "pre_r18_02_register", { snapshotDir: snapshot });
      const helperUrl = pathToFileURL(EXEC_HELPER_PATH).href;
      const registerUrl = pathToFileURL(REGISTER_TS_PATH).href;
      const kernelUrl = pathToFileURL(SHARED_KERNEL_SPEC).href;
      const probe = [
        'const { register } = await import("node:module");',
        `const helperUrl = ${JSON.stringify(helperUrl)};`,
        `await register(${JSON.stringify(registerUrl)}, helperUrl);`,
        `const mod = await import(${JSON.stringify(kernelUrl)});`,
        'const fs = await import("node:fs");',
        'const ext = process.argv[1];',
        "let extErr = '';",
        "let kernelOk = Boolean(mod && typeof mod.requestHash === 'function');",
        "try { fs.readFileSync(ext, 'utf8'); extErr = 'EXT_ALLOWED'; } catch (e) { extErr = String(e.code||'ERR'); }",
        'process.stdout.write(JSON.stringify({ kernelOk, extErr }));',
      ].join("\n");
      const res = spawnSync(
        MACOS_SANDBOX_EXEC,
        ["-p", profile, process.execPath, "--input-type=module", "-e", probe, externalSentinel],
        { encoding: "utf8", timeout: 30_000, cwd: "/" },
      );
      expect(res.status, `sandbox-exec register probe failed stderr=${res.stderr}`).toBe(0);
      const parsed = JSON.parse(res.stdout.trim()) as { kernelOk: boolean; extErr: string };
      expect(parsed.kernelOk).toBe(true);
      expect(parsed.extErr).toMatch(/^(EPERM|EACCES)$/);
      rmSync(externalSentinel, { force: true });
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 40_000);
});

function escapeSubpath(p: string): string {
  return p.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}