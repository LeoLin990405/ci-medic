// R6-02 Canon TDD tests (A2-4, A1-Imp2: C7-INT-02 steps 4-5, Design D-7):
// 1. macOS KERN_PROCARGS2 scanner, single-PID verifier, and start-time reader MUST invoke
//    `/usr/bin/python3` directly with `-I -S -c`, `cwd: "/"`, and minimal env `{ PATH, LANG, LC_ALL }`.
// 2. Prepending a decoy executable `python3` on `process.env.PATH`, setting `PYTHONPATH` with a
//    shadow `ctypes.py` / `sitecustomize.py`, and injecting `OPENAI_API_KEY` into `process.env`
//    MUST NOT execute the decoy, load `PYTHONPATH`, or leak secrets into the scanner process.
// 3. When the pinned `/usr/bin/python3` binary is missing, scanner fails closed with
//    `{ status: "unverified", reason: "darwin_scanner_unavailable" }`.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as crf from "../../../src/intake/adapters/local-ci/command-runner-factory.js";

describe("R6-02 pinned /usr/bin/python3 -I -S isolation, minimal env, trusted cwd, and fail-closed absence", () => {
  it("A2-4 / A1-Imp2: darwin helpers pin /usr/bin/python3 with -I -S -c, cwd='/', and minimal env without caller secrets", () => {
    const calls: Array<{
      cmd: string;
      args: readonly string[];
      spawnOpts?: { readonly cwd?: string; readonly env?: Readonly<Record<string, string>> };
    }> = [];

    const captureExec = (
      cmd: string,
      args: readonly string[],
      spawnOpts?: { readonly cwd?: string; readonly env?: Readonly<Record<string, string>> },
    ) => {
      calls.push({ cmd, args, ...(spawnOpts ? { spawnOpts } : {}) });
      if (args.some((a) => a.includes("proc_listpids"))) return { status: 0, stdout: "OK:\n" };
      if (args.some((a) => a.includes("MATCH:"))) return { status: 0, stdout: "GONE\n" };
      return { status: 0, stdout: "ALIVE:1700000000.123\n" };
    };

    const scanRes = crf.defaultScanRunIdDescendants("r6-02-pin-test", {
      osPlatform: "darwin",
      execCommand: captureExec as never,
    });
    expect(scanRes).toEqual({ status: "confirmed_empty" });

    const verifyRes = crf.defaultVerifyDescendantIdentity(99999, "r6-02-pin-test", null, {
      osPlatform: "darwin",
      execCommand: captureExec as never,
    });
    expect(verifyRes).toBe("gone");

    const startRes = crf.defaultGetProcessStartTime(99999, {
      osPlatform: "darwin",
      execCommand: captureExec as never,
    });
    expect(startRes).toBe("1700000000.123");

    expect(calls.length).toBe(3);
    for (const c of calls) {
      expect(c.cmd).toBe("/usr/bin/python3");
      expect(c.args.slice(0, 3)).toEqual(["-I", "-S", "-c"]);
      expect(c.spawnOpts?.cwd).toBe("/");
      expect(c.spawnOpts?.env).toEqual({
        PATH: "/usr/bin:/bin",
        LANG: "C",
        LC_ALL: "C",
      });
    }
  });

  it("A2-4 / A1-Imp2: decoy python3 on PATH, PYTHONPATH shadow module, and OPENAI_API_KEY secret in process.env never hijack or enter real darwin scanner", () => {
    if (platform() !== "darwin") return;

    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r6-02-decoy-"));
    const decoyBin = join(tmp, "bin");
    const badPyPath = join(tmp, "pypath");
    const hijackSentinel = join(tmp, "decoy-python-ran.txt");
    const pyPathSentinel = join(tmp, "pypath-loaded.txt");
    const startupScript = join(tmp, "startup.py");
    mkdirSync(decoyBin, { recursive: true });
    mkdirSync(badPyPath, { recursive: true });

    const decoyPy = join(decoyBin, "python3");
    writeFileSync(
      decoyPy,
      `#!/bin/sh\necho HIJACKED > ${JSON.stringify(hijackSentinel)}\necho "OK:"\nexit 0\n`,
    );
    chmodSync(decoyPy, 0o755);

    // Shadow ctypes.py & sitecustomize.py in PYTHONPATH and startup.py in PYTHONSTARTUP
    const shadowCode = `open(${JSON.stringify(pyPathSentinel)}, "w").write("HIJACKED")\n`;
    writeFileSync(join(badPyPath, "ctypes.py"), shadowCode);
    writeFileSync(join(badPyPath, "sitecustomize.py"), shadowCode);
    writeFileSync(startupScript, shadowCode);

    const prevPath = process.env["PATH"];
    const prevPyPath = process.env["PYTHONPATH"];
    const prevPyStartup = process.env["PYTHONSTARTUP"];
    const prevSecret = process.env["OPENAI_API_KEY"];
    const prevCwd = process.cwd();

    process.env["PATH"] = `${decoyBin}:${prevPath ?? "/usr/bin:/bin"}`;
    process.env["PYTHONPATH"] = badPyPath;
    process.env["PYTHONSTARTUP"] = startupScript;
    process.env["OPENAI_API_KEY"] = "sk-r6-02-secret-never-leak-to-scanner";
    process.chdir(badPyPath);

    try {
      const scanRes = crf.defaultScanRunIdDescendants(`r6-02-real-${Date.now()}`);
      expect(scanRes).toEqual({ status: "confirmed_empty" });
      expect(crf.defaultGetProcessStartTime(process.pid)).toMatch(/^\d+\.\d+$/);
      expect(crf.defaultVerifyDescendantIdentity(process.pid, "r6-02-mismatch")).toBe("mismatch");

      expect(existsSync(hijackSentinel), "decoy python3 on PATH must never run").toBe(false);
      expect(existsSync(pyPathSentinel), "PYTHONPATH/cwd/PYTHONSTARTUP modules must never load").toBe(false);
    } finally {
      process.chdir(prevCwd);
      if (prevPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = prevPath;
      if (prevPyPath === undefined) delete process.env["PYTHONPATH"];
      else process.env["PYTHONPATH"] = prevPyPath;
      if (prevPyStartup === undefined) delete process.env["PYTHONSTARTUP"];
      else process.env["PYTHONSTARTUP"] = prevPyStartup;
      if (prevSecret === undefined) delete process.env["OPENAI_API_KEY"];
      else process.env["OPENAI_API_KEY"] = prevSecret;
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("A2-4 / A1-Imp2: missing pinned /usr/bin/python3 fails closed with darwin_scanner_unavailable", () => {
    const res = crf.defaultScanRunIdDescendants("r6-02-missing-bin", {
      osPlatform: "darwin",
      darwinPythonPath: "/nonexistent/cimedic-missing-python3",
    } as crf.DescendantScanOptions);
    expect(res).toEqual({ status: "unverified", reason: "darwin_scanner_unavailable" });
  });
});
