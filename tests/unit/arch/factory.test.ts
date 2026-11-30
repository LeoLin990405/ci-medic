// D2 unit tests for the factory helper and the five C1 port factories.
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { REPO_ROOT } from "../../helpers/repo.js";
import { run } from "../../helpers/proc.js";
import { join } from "node:path";

const PORTS: Record<string, string[]> = {
  SecretProvider: ["get", "allValues"],
  Clock: ["now"],
  Flags: ["isEnabled"],
  Telemetry: ["startSpan", "counter", "histogram"],
  Logger: ["debug", "info", "warn", "error", "child"],
};

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    const err = error as { code?: string; message?: string };
    return `${err.code ?? ""} ${err.message ?? ""}`;
  }
  return "(no error)";
}

it("createFactory rejects unknown, invalid, duplicate, and production fake", async () => {
  const createFactory = await importOrFail("src/shared-kernel/index.ts", "createFactory");
  const factory = createFactory("TestPort");
  const resources = { open: 0 };
  factory.register("real", {
    validate: (config: { name?: unknown }) => (typeof config?.name === "string" ? [] : [{ path: "/name" }]),
    create: (config: { name: string }) => {
      resources.open += 1;
      let open = true;
      return {
        port: { hello: () => `hi ${config.name}` },
        dispose: () => {
          if (open) {
            open = false;
            resources.open -= 1;
          }
        },
      };
    },
  });
  factory.register("fake", { validate: () => [], create: () => ({ port: { hello: () => "fake" } }) });

  expect(factory.create("real", { name: "x" }).port.hello()).toBe("hi x");
  expect(resources.open).toBe(1);
  const created = factory.create("real", { name: "y" });
  await created.dispose();
  await created.dispose();
  expect(resources.open).toBe(1);

  const invalid = codeOf(() => factory.create("real", { other: "secret-value" }));
  expect(invalid).toContain("factory_invalid_config");
  expect(invalid).toContain("/name");
  expect(invalid).not.toContain("secret-value");
  expect(codeOf(() => factory.create("nope", {}))).toContain("factory_unknown_kind");
  expect(codeOf(() => factory.register("real", { validate: () => [], create: () => ({ port: {} }) }))).toContain("factory_duplicate_kind");

  vi.stubEnv("NODE_ENV", "production");
  try {
    expect(codeOf(() => factory.create("fake", {}))).toContain("factory_fake_in_production");
  } finally {
    vi.unstubAllEnvs();
  }
});

it("five port factories create real and fake ports and the CLI lists them", async () => {
  const exported = await importOrFail("src/infra/index.ts", "c1PortFactories");
  const factories = typeof exported === "function" ? exported() : exported;
  expect(Object.keys(factories).sort()).toEqual(Object.keys(PORTS).sort());
  vi.stubEnv("NODE_ENV", "test");
  try {
    for (const [port, methods] of Object.entries(PORTS)) {
      const factory = factories[port];
      expect(factory.kinds().length).toBeGreaterThan(0);
      for (const kind of factory.kinds()) {
        const created = factory.create(kind, factory.exampleConfig(kind));
        const impl = created && typeof created === "object" && "port" in created ? created.port : created;
        for (const method of methods) expect(typeof impl[method]).toBe("function");
        if (typeof created?.dispose === "function") {
          await created.dispose();
          await created.dispose();
        }
      }
    }
  } finally {
    vi.unstubAllEnvs();
  }

  const cli = join(REPO_ROOT, "src/cli-main.ts");
  const listed = run(process.execPath, [cli, "factories"], { cwd: REPO_ROOT, env: { PATH: process.env.PATH ?? "" } });
  expect(listed.code).toBe(0);
  for (const [port, factory] of Object.entries(factories) as Array<[string, { kinds: () => string[] }]>) {
    for (const kind of factory.kinds()) expect(listed.stdout).toContain(`${port} ${kind}`);
  }
  expect(listed.stdout + listed.stderr).not.toContain("postgres://");
});

it("real SecretProvider from the factory returns only configured secrets", async () => {
  const exported = await importOrFail<
    | Record<string, { create(kind: string, config: unknown): { port: { get(name: string): string | undefined; allValues(): string[] }; dispose?: () => void | Promise<void> } }>
    | (() => Record<string, { create(kind: string, config: unknown): { port: { get(name: string): string | undefined; allValues(): string[] }; dispose?: () => void | Promise<void> } }>)
  >("src/infra/index.ts", "c1PortFactories");
  const factories = typeof exported === "function" ? exported() : exported;
  const token = ["port-factory-admin", "token"].join("-");
  vi.stubEnv("NODE_ENV", "test");
  try {
    const created = factories.SecretProvider?.create("real", {
      env: { HOME: "/x", PATH: "/bin", CIMEDIC_TOKEN_ADMIN: token },
    });
    expect(created?.port.get("HOME")).toBeUndefined();
    expect(created?.port.get("PATH")).toBeUndefined();
    expect(created?.port.get("CIMEDIC_TOKEN_ADMIN")).toBe(token);
    expect(created?.port.allValues()).toEqual([token]);
    await created?.dispose?.();
  } finally {
    vi.unstubAllEnvs();
  }
});
