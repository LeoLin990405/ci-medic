// R34-02 (A1 #2 + A2 Imp #2): FD 7 receipt writes must loop over the exact byte count and fsync
// BEFORE any FD 6 confirmation token is published; a short/zero write or a failed fsync must abort.
// Signal/receipt coverage uses a REAL OS SIGTERM, a separate FD 6 pipe vs FD 7 file, and proves the
// actual worker was reaped (never `kill(pid, 0)` on an un-reaped zombie).
import { spawn } from "node:child_process";
import {
  closeSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LINUX_SUBREAPER_PY } from "../../../src/intake/index.js";

const DRIVER = join(import.meta.dirname, "r34-02-receipt-driver.py");

function driverSource(): string {
  const marker = "try:\n    os.setpgid(0, 0)";
  const idx = LINUX_SUBREAPER_PY.indexOf(marker);
  if (idx < 0) throw new Error("the production subreaper main boundary marker is missing");
  return `${LINUX_SUBREAPER_PY.slice(0, idx)}\n${readFileSync(DRIVER, "utf8")}\n`;
}

interface DriverResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly fd6: string;
  readonly receipt: string | null;
}

async function runDriver(mode: string): Promise<DriverResult> {
  const tmp = mkdtempSync(join(tmpdir(), `cimedic-r34-02-${mode}-`));
  const script = join(tmp, "driver.py");
  writeFileSync(script, driverSource(), { mode: 0o600 });
  const receiptPath = join(tmp, `${mode}.reaped`);
  const isFsyncFailure = mode === "finishfail";
  const receiptFd = isFsyncFailure ? null : openSync(receiptPath, "w+", 0o600);
  const stdio: Array<"ignore" | "pipe" | number> = ["ignore", "pipe", "pipe", "pipe", "pipe", "pipe", "pipe"];
  if (receiptFd !== null) stdio[7] = receiptFd;
  try {
    return await new Promise<DriverResult>((resolveFn) => {
      const child = spawn("python3", ["-I", "-S", script, mode], {
        cwd: tmp,
        stdio,
      });
      let stdout = "";
      let stderr = "";
      let fd6 = "";
      child.stdout.on("data", (c: Buffer) => {
        stdout += c.toString("utf8");
      });
      child.stderr.on("data", (c: Buffer) => {
        stderr += c.toString("utf8");
      });
      child.stdio[6]?.on("data", (c: Buffer) => {
        fd6 += c.toString("utf8");
      });
      child.once("close", (code) => {
        let receipt: string | null = null;
        if (receiptFd !== null) {
          try {
            closeSync(receiptFd);
          } catch {
            // already closed
          }
          try {
            receipt = readFileSync(receiptPath, "utf8");
          } catch {
            receipt = null;
          }
        }
        rmSync(tmp, { recursive: true, force: true });
        resolveFn({ code, stdout, stderr, fd6, receipt });
      });
    });
  } catch (err) {
    if (receiptFd !== null) {
      try {
        closeSync(receiptFd);
      } catch {
        // ignore
      }
    }
    rmSync(tmp, { recursive: true, force: true });
    throw err;
  }
}

describe("R34-02 exact FD 7 receipt bytes, fsync ordering, and real signal reaping", () => {
  it("loops over short FD 7 writes until the ENTIRE receipt is on disk", async () => {
    const res = await runDriver("shortwrite");
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).toContain("RESULT True");
    expect(res.receipt).toBe("REAP_CONFIRMED:r34token\n");
  }, 25_000);

  it("aborts on a zero-progress FD 7 short write instead of reporting a confirmed receipt", async () => {
    const res = await runDriver("zerowrite");
    expect(res.code, res.stderr).not.toBe(0);
    expect(res.stdout).toContain("RESULT False");
    expect(res.receipt).not.toBe("REAP_CONFIRMED:r34token\n");
  }, 25_000);

  it("surfaces an FD 7 fsync failure as a failed receipt", async () => {
    const res = await runDriver("fsyncfail");
    expect(res.code, res.stderr).not.toBe(0);
    expect(res.stdout).toContain("RESULT False");
  }, 25_000);

  it("writes the full receipt to a separate FD 7 file and only then publishes REAP_CONFIRMED on FD 6", async () => {
    const res = await runDriver("finishok");
    expect(res.code, res.stderr).toBe(0);
    expect(res.receipt).toBe("REAP_CONFIRMED:r34token\n");
    expect(res.fd6).toBe("REAP_CONFIRMED:r34token\n");
  }, 25_000);

  it("never publishes a REAP_CONFIRMED FD 6 token when the FD 7 receipt cannot be fsynced", async () => {
    const res = await runDriver("finishfail");
    expect(res.code, res.stderr).not.toBe(0);
    expect(res.fd6).toContain("REAP_UNCONFIRMED");
    expect(res.fd6).toContain("reap_receipt_failed");
    expect(res.fd6).not.toContain("REAP_CONFIRMED");
  }, 25_000);

  it("treats a real OS SIGTERM as notification-only, then reaps the actual child and writes the receipt", async () => {
    const res = await runDriver("signal");
    expect(res.code, `${res.stderr}\n${res.stdout}`).toBe(0);
    expect(res.stdout).toContain("SIGNAL HANDLER alive");
    expect(res.stdout).toContain("SIGNAL REAP confirmed_empty reaped");
    expect(res.receipt).toBe("REAP_CONFIRMED:r34token\n");
    expect(res.fd6).toBe("REAP_CONFIRMED:r34token\n");
  }, 30_000);
});
