// R6-07: the host is assembled from port factories and stays up until a signal.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { aHostEnv, aScript, someTokens } from "../../helpers/builders.js";
import { importOrFail } from "../../helpers/importOrFail.js";
import { run, runAsync } from "../../helpers/proc.js";
import { REPO_ROOT } from "../../helpers/repo.js";

function hostEnv(): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), "c1-r6-host-"));
  const script = join(dir, "script.json");
  writeFileSync(script, `${JSON.stringify(aScript())}\n`);
  return aHostEnv(script, someTokens("r6host"));
}

it("exits 78 when the host environment is not a valid config", () => {
  const result = run(process.execPath, ["src/main.ts"], {
    cwd: REPO_ROOT,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/tmp/home" },
    timeoutMs: 20_000,
  });
  expect(result.code).toBe(78);
  expect(result.stdout).not.toContain("\"msg\":\"config\"");
});

it("stays up after the config line and exits 0 on SIGTERM", async () => {
  const result = await runAsync(process.execPath, ["src/main.ts"], {
    cwd: REPO_ROOT,
    env: hostEnv(),
    timeoutMs: 20_000,
    until: (stdout) => stdout.includes("\"msg\":\"config\""),
    killSignal: "SIGTERM",
  });
  expect(result.timedOut).toBe(false);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("\"msg\":\"config\"");
  expect(result.stdout).not.toContain(someTokens("r6host").admin);
});

it("does not initialize real flags until start", async () => {
  vi.stubEnv("NODE_ENV", "test");
  try {
    const exported = await importOrFail<
      | {
          Flags: {
            create(kind: string, config: unknown): {
              port: { isEnabled(name: string): boolean; ready?: Promise<void> };
              start?: () => Promise<void>;
              dispose?: () => Promise<void>;
            };
            exampleConfig(kind: string): unknown;
          };
        }
      | (() => {
          Flags: {
            create(kind: string, config: unknown): {
              port: { isEnabled(name: string): boolean; ready?: Promise<void> };
              start?: () => Promise<void>;
              dispose?: () => Promise<void>;
            };
            exampleConfig(kind: string): unknown;
          };
        })
    >("src/infra/index.ts", "c1PortFactories");
    const factories = typeof exported === "function" ? exported() : exported;
    const created = factories.Flags.create("real", factories.Flags.exampleConfig("real"));
    const winner = await Promise.race([
      created.port.ready?.then(() => "ready" as const) ?? Promise.resolve("missing" as const),
      new Promise<"timeout">((resolve) => {
        setTimeout(() => resolve("timeout"), 400);
      }),
    ]);
    expect(winner).toBe("timeout");
    expect(() => created.port.isEnabled("workflow.large")).toThrow(/flags not ready/);
    await created.start?.();
    expect(created.port.isEnabled("workflow.large")).toBe(false);
    await created.dispose?.();
  } finally {
    vi.unstubAllEnvs();
  }
});
