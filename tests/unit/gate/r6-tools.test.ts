// R7-01: acceptance stays offline, the run scratch is not a candidate mount,
// and a read-only cache must not throw out of scratch creation.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { executeGate } from "../../../gate/driver/execute.mjs";

const trash: string[] = [];
afterEach(() => {
  for (const root of trash.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "c1-r6-tools-"));
  trash.push(root);
  return root;
}

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "c1",
      GIT_AUTHOR_EMAIL: "c1@example.com",
      GIT_COMMITTER_NAME: "c1",
      GIT_COMMITTER_EMAIL: "c1@example.com",
    },
  });
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || "git failed").trim());
  return (result.stdout ?? "").trim();
}

function put(root: string, rel: string, text: string): void {
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, text);
}

function fixture(): { repo: string; sha: string; runner: string } {
  const repo = join(scratch(), "repo");
  mkdirSync(repo);
  git(repo, ["init", "--quiet", "-b", "main"]);
  put(repo, "package.json", `${JSON.stringify({ name: "fixture", private: true, version: "1.0.0" })}\n`);
  put(repo, "package-lock.json", `${JSON.stringify({ name: "fixture", lockfileVersion: 3, packages: { "": { name: "fixture" } } })}\n`);
  put(repo, "tsconfig.json", "{}\n");
  put(repo, "docs/GLOSSARY.md", "# G\n\n## 2. Events\n\n## 3. Stops\n\n## 4. Checks\n\n## 4b. Detectors\n");
  put(repo, "contracts/enums.schema.json", `${JSON.stringify({ $defs: { stop_reason: { enum: [] }, check_id: { enum: [] }, guard_detector: { enum: [] } } })}\n`);
  put(repo, "contracts/events/keep.txt", "keep\n");
  put(repo, "gate/required-suites.json", `${JSON.stringify(["unit"])}\n`);
  put(repo, "tests/acceptance/c1/ok.test.ts", "import { expect, it } from \"vitest\";\nit(\"ok\", () => expect(1).toBe(1));\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "--quiet", "-m", "fixture"]);
  const runner = join(scratch(), "runner");
  mkdirSync(join(runner, "gate/tools/node_modules/.bin"), { recursive: true });
  // A scratch self-check runner, not a clean `main` checkout. The self-check
  // refusal of an intact formal runner is unconditional, so a self-check that
  // inspects container mounts must run against a non-formal directory.
  put(runner, "gate/driver/keep.txt", "runner\n");
  return { repo, sha: git(repo, ["rev-parse", "HEAD"]), runner };
}

function execOf(calls: string[][]) {
  return (argv: string[]) => {
    calls.push([...argv]);
    if (argv[0] === "gitleaks") {
      const reportAt = argv.indexOf("--report-path");
      if (reportAt >= 0 && argv[reportAt + 1]) writeFileSync(argv[reportAt + 1] as string, "[]\n");
      return { status: 0, stdout: "8.30.1\n", stderr: "" };
    }
    if (argv[0] === "docker" && argv[1] === "inspect") return { status: 1, stdout: "", stderr: "Error: No such object" };
    if (argv.includes("vitest")) return { status: 0, stdout: "", stderr: "" };
    if (argv.some((arg) => arg.includes("red-green-run.mjs"))) return { status: 0, stdout: "", stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };
}

function mountsOf(argv: string[] | undefined): string[] {
  const mounts: string[] = [];
  for (let i = 0; argv && i < argv.length - 1; i += 1) if (argv[i] === "-v") mounts.push(argv[i + 1] ?? "");
  return mounts;
}

function identityMounts(argv: string[] | undefined): string[] {
  return mountsOf(argv).filter((mount) => {
    const body = mount.endsWith(":ro") ? mount.slice(0, -3) : mount;
    const cut = body.indexOf(":");
    return cut > 0 && body.slice(0, cut) === body.slice(cut + 1);
  });
}

it("mounts pinned offline tools and only the step output directory", () => {
  const { repo, sha, runner } = fixture();
  const calls: string[][] = [];
  const uncaught: unknown[] = [];
  const onUncaught = (err: unknown) => { uncaught.push(err); };
  process.on("uncaughtException", onUncaught);
  try {
    executeGate(repo, sha, ["--self-check", "--runner", runner, "--test-expose-host-path"], {
      testMode: true,
      exec: execOf(calls),
      stdout: { write() {} },
      stderr: { write() {} },
    });
  } finally {
    process.off("uncaughtException", onUncaught);
  }
  const runs = calls.filter((argv) => argv[0] === "docker" && argv[1] === "run");
  const acceptance = runs.find((argv) => argv.includes("tests/acceptance"));
  const redGreen = runs.find((argv) => argv.some((arg) => arg.includes("red-green-run.mjs")));
  expect(acceptance, "acceptance container missing").toBeTruthy();
  expect(redGreen, "red-green container missing").toBeTruthy();
  for (const argv of [acceptance, redGreen]) {
    expect(argv?.some((arg) => arg.endsWith(":/opt/gate-tools:ro"))).toBe(true);
    expect(argv).toContain("GATE_OFFLINE=1");
    expect(argv?.some((arg) => arg.includes("/var/run/docker.sock"))).toBe(false);
    expect(argv?.some((arg) => arg.includes("broker.sock") || arg.includes("DOCKER_HOST="))).toBe(false);
    expect(argv?.some((arg) => arg.startsWith("/Users:") || arg.startsWith(`${homedir()}:`))).toBe(false);
  }
  expect(identityMounts(acceptance)).toEqual([expect.stringMatching(/\/out\/test-acceptance$/)]);
  expect(identityMounts(redGreen)).toEqual([]);
  expect(uncaught).toEqual([]);
}, 60_000);

it("keeps schema tool installation offline", async () => {
  const schema = await import("../../../gate/driver/schema.mjs") as { allowToolInstall?: (env: Record<string, string>) => boolean };
  expect(schema.allowToolInstall?.({ GATE_OFFLINE: "1" })).toBe(false);
});

it("falls back when an existing cache directory cannot hold a scratch", async () => {
  const gate = await import("../../../gate/driver/execute.mjs") as {
    makeScratch?: (exec: unknown, prefix?: string, cacheRoot?: string) => string;
    receiptScanHit?: (
      exec: (argv: string[]) => { status: number; stdout: string; stderr: string },
      bin: string,
      text: string,
      scratch: string,
    ) => boolean;
    defaultExec?: unknown;
  };
  expect(typeof gate.makeScratch).toBe("function");
  expect(typeof gate.receiptScanHit).toBe("function");
  const cache = join(scratch(), "cache");
  const fallback = join(scratch(), "fallback");
  mkdirSync(cache, { recursive: true });
  mkdirSync(fallback, { recursive: true });
  chmodSync(cache, 0o555);
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = fallback;
  try {
    const made = gate.makeScratch!(gate.defaultExec, "c1-gate-", cache);
    expect(made.startsWith(fallback + sep) || made.startsWith(fallback)).toBe(true);
    expect(made.startsWith(cache)).toBe(false);
    expect(readdirSync(cache)).toEqual([]);
    const calls: string[][] = [];
    const hit = gate.receiptScanHit!((argv) => {
      calls.push([...argv]);
      return { status: 0, stdout: "", stderr: "" };
    }, "gitleaks", "plain", made);
    expect(hit).toBe(false);
    const source = calls.flat().find((arg, index, all) => all[index - 1] === "--source") ?? "";
    expect(source.includes(`${sep}receipt-scan-`)).toBe(true);
    expect(source.startsWith(made)).toBe(true);
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    chmodSync(cache, 0o755);
  }
});

it("serves one fixed ping from a child and refuses a listen failure with no uncaught error", async () => {
  const uncaught: unknown[] = [];
  const onUncaught = (err: unknown) => { uncaught.push(err); };
  process.on("uncaughtException", onUncaught);
  try {
    const helper = await import("../../../gate/driver/acceptance-helper.mjs") as {
      serve?: (socketPath: string) => Promise<
        | {
          ok: true;
          pid: number;
          request: (body: { op: string }) => Promise<{ ok?: boolean; op?: string }>;
          close: () => Promise<void>;
        }
        | { ok: false; error?: string; stderr?: string }
      >;
    };
    expect(typeof helper.serve).toBe("function");
    // Keep the Unix socket under the worker temp root. macOS Seatbelt often
    // refuses listen(2) on paths under a shared /tmp prefix that is not the
    // process TMPDIR, which produces a false EPERM failure for this probe.
    const dir = mkdtempSync(join(tmpdir(), "c1-r6-sock-"));
    trash.push(dir);
    const served = await helper.serve!(join(dir, "helper.sock"));
    expect(served.ok, served.ok ? "" : `${served.error ?? ""} ${served.stderr ?? ""}`).toBe(true);
    if (!served.ok) return;
    expect(served.pid).not.toBe(process.pid);
    expect(await served.request({ op: "ping" })).toEqual({ ok: true, op: "ping" });
    expect(await served.request({ op: "containers/create" })).toEqual({ ok: false });
    await served.close();
    const refused = await helper.serve!(join(dir, "missing-parent", "helper.sock"));
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.error ?? "").toMatch(/^error (ENOENT|EPERM|EACCES)/);
    expect(refused.stderr ?? "").toBe("");
    expect(uncaught).toEqual([]);
  } finally {
    process.off("uncaughtException", onUncaught);
  }
});

it("reports the operating system code when a socket path cannot be bound", async () => {
  const helper = await import("../../../gate/driver/acceptance-helper.mjs") as {
    serve?: (socketPath: string) => Promise<{ ok: true; close: () => Promise<void> } | { ok: false; error?: string; stderr?: string }>;
  };
  const dir = `/tmp/${"n".repeat(250)}`;
  mkdirSync(dir, { recursive: true });
  trash.push(dir);
  const served = await helper.serve!(join(dir, "h.sock"));
  if (served.ok) {
    await served.close();
    return;
  }
  expect(served.error ?? "", served.stderr ?? "").toMatch(/^error (ENAMETOOLONG|EINVAL)/);
  expect(served.error).not.toBe("error exit");
});
