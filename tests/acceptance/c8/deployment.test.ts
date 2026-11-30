import { cpSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { REPO_ROOT, useTmpDirs } from "../../helpers/repo.js";
import { run } from "../../helpers/proc.js";
import { yamlLib } from "../../helpers/openapi.js";
import { cli, hostDist, hostEnv, npmScript, npmScriptIn, requireCli, requireRepoFile, requireScript } from "../../helpers/c8/entry.js";
import { compose, docker, get, npmIn, prepareExternalRepo } from "../../helpers/c8/external.js";

const tmp = useTmpDirs();
const home = () => join(tmp("home"), "home");
const text = (r: { stdout: string; stderr: string }) => `${r.stdout}\n${r.stderr}`;

type ComposePort = string | { host_ip?: string };
type ComposeService = {
  image?: string;
  profiles?: string[];
  volumes?: unknown[];
  ports?: ComposePort[];
  depends_on?: Record<string, { condition?: string }>;
};
type ComposeDocument = { services: Record<string, ComposeService> };

function scratchRepo(script: string): string {
  requireScript(script);
  requireCli();
  const target = join(tmp(`repo-${script}`), "repo");
  cpSync(REPO_ROOT, target, { recursive: true, filter: (source) => !/(?:^|\/)(?:\.git|node_modules|\.vitest)(?:\/|$)/.test(source) });
  return target;
}

function envText(path: string): Record<string, string> {
  return Object.fromEntries(readFileSync(path, "utf8").split("\n").filter((line) => /^[A-Z][A-Z0-9_]*=/.test(line)).map((line) => {
    const at = line.indexOf("=");
    return [line.slice(0, at), line.slice(at + 1)];
  }));
}

it("Scenario: C8-CMP-01a services, pins and exposure are statically correct", async () => {
  const composeText = readFileSync(requireRepoFile("docker-compose.yml"), "utf8");
  const dockerfile = readFileSync(requireRepoFile("Dockerfile"), "utf8");
  const yaml = await yamlLib();
  const doc = yaml.parse(composeText) as ComposeDocument;
  const services = Object.keys(doc.services ?? {});
  expect(services.sort()).toEqual(["host", "migrate", "postgres", "postgres-test"]);
  expect(doc.services["postgres-test"].profiles).toEqual(["test"]);
  for (const name of ["postgres", "postgres-test"]) {
    expect(doc.services[name].image).toBe("postgres:16.16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d");
  }
  for (const name of services) {
    const service = doc.services[name];
    if (service.image) expect(service.image).toMatch(/^[^@\s]+:[^@\s]+@sha256:[0-9a-f]{64}$/);
    expect(service.image ?? "").not.toContain("latest");
    expect(JSON.stringify(service.volumes ?? [])).not.toContain("/var/run/docker.sock");
    for (const port of service.ports ?? []) {
      if (typeof port === "string") expect(port).toMatch(/^127\.0\.0\.1:/);
      else expect(port.host_ip ?? "127.0.0.1").toBe("127.0.0.1");
    }
  }
  expect(doc.services.host.depends_on.migrate.condition).toBe("service_completed_successfully");
  expect(doc.services.migrate.depends_on.postgres.condition).toBe("service_healthy");
  const froms = dockerfile.split("\n").filter((line) => /^\s*FROM\s/.test(line));
  expect(froms.length).toBeGreaterThan(0);
  for (const from of froms) expect(from).toMatch(/^[^@\s]+:[^@\s]+@sha256:[0-9a-f]{64}|FROM\s+[^@\s]+:[^@\s]+@sha256:[0-9a-f]{64}/);
  expect(dockerfile).not.toContain("latest");
});

it("Scenario: C8-CMP-02a default stack runs PRD-S1 end to end", async () => {
  const repo = prepareExternalRepo(tmp("cmp-02a"));
  const env = { ...process.env, COMPOSE_PROJECT_NAME: `c8-${Date.now()}` };
  expect(npmIn(repo, ["ci"], env, 300_000).code).toBe(0);
  expect(npmIn(repo, ["run", "setup"], env).code).toBe(0);
  writeFileSync(join(repo, ".env"), `${readFileSync(join(repo, ".env"), "utf8").replace(/^CIMEDIC_LLM_PROVIDER=.*$/m, "CIMEDIC_LLM_PROVIDER=scripted")}\n`);
  expect(compose(repo, ["up", "-d"], env, 180_000).code).toBe(0);
  let ready = 0;
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline && ready !== 200) ready = (await get("http://127.0.0.1:8787/readyz").catch(() => ({ status: 0, body: "" }))).status;
  expect(ready).toBe(200);
  const migrate = docker(["inspect", `${env.COMPOSE_PROJECT_NAME}-migrate-1`], env);
  const host = docker(["inspect", `${env.COMPOSE_PROJECT_NAME}-host-1`], env);
  expect(migrate.code, text(migrate)).toBe(0);
  expect(host.code, text(host)).toBe(0);
  expect(JSON.parse(migrate.stdout)[0].State.ExitCode).toBe(0);
  expect(JSON.parse(migrate.stdout)[0].State.FinishedAt < JSON.parse(host.stdout)[0].State.StartedAt).toBe(true);
  const goal = npmIn(repo, ["run", "cli", "--", "goal", "submit", "--fixture", "shop", "--scenario", "off-by-one", "--wait"], env, 90_000);
  expect(goal.code, text(goal)).toBe(0);
  expect(text(goal)).toMatch(/finished\(fixed\)|goal\.finished[^\n]*fixed/);
  expect(compose(repo, ["down", "-v"], env).code).toBe(0);
}, 600_000);

it("Scenario: C8-CMP-02b database loss keeps the host not ready", async () => {
  const repo = prepareExternalRepo(tmp("cmp-02b"));
  const env = { ...process.env, COMPOSE_PROJECT_NAME: `c8-${Date.now()}` };
  expect(compose(repo, ["up", "-d"], env, 180_000).code).toBe(0);
  expect(compose(repo, ["stop", "postgres"], env).code).toBe(0);
  const notReady = await get("http://127.0.0.1:8787/readyz");
  expect(notReady.status).toBe(503);
  expect(notReady.body).toContain("db");
  const post = await fetch("http://127.0.0.1:8787/v1/goals", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  expect(post.status).toBe(503);
  expect(await post.text()).toContain("not_ready");
  expect(compose(repo, ["start", "postgres"], env).code).toBe(0);
  let ready = 0;
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline && ready !== 200) ready = (await get("http://127.0.0.1:8787/readyz").catch(() => ({ status: 0, body: "" }))).status;
  expect(ready).toBe(200);
  expect(compose(repo, ["down", "-v"], env).code).toBe(0);
}, 600_000);

it("Scenario: C8-CMP-03a non-loopback access refused", async () => {
  const repo = prepareExternalRepo(tmp("cmp-03a"));
  const env = { ...process.env, COMPOSE_PROJECT_NAME: `c8-${Date.now()}` };
  expect(compose(repo, ["up", "-d"], env, 180_000).code).toBe(0);
  const address = Object.values(networkInterfaces()).flat().find((item) => item && item.family === "IPv4" && !item.internal)?.address;
  expect(address).toBeDefined();
  await expect(get(`http://${address}:8787/readyz`, 3_000)).rejects.toThrow();
  const pg = run(process.execPath, ["-e", `const n=require('net').connect({host:${JSON.stringify(address)},port:55433});n.setTimeout(3000);n.on('connect',()=>process.exit(1));n.on('error',()=>process.exit(0));n.on('timeout',()=>process.exit(0));`], { timeoutMs: 5_000 });
  expect(pg.code).toBe(0);
  expect(compose(repo, ["down", "-v"], env).code).toBe(0);
}, 300_000);

for (const row of ["container", "real-worker"] as const) {
  it(`Scenario: C8-CMP-04a container flags fail start-up [${row}]`, () => {
    const flags = row === "container" ? { CIMEDIC_FLAG_SANDBOX_CONTAINER: "true" } : { CIMEDIC_FLAG_WORKER_REAL: "true", CIMEDIC_FLAG_SANDBOX_CONTAINER: "true" };
    const result = hostDist(hostEnv(tmp(`flags-${row}`), flags), home(), 15_000);
    expect(result.code, text(result)).toBe(78);
    expect(result.stderr).toContain("requires c6b");
    expect(result.signal).toBeNull();
  }, 30_000);
}

it("Scenario: C8-IMG-01a Dockerfile is pinned and reproducible", () => {
  const dockerfile = readFileSync(requireRepoFile("Dockerfile"), "utf8");
  const lines = dockerfile.split("\n");
  const froms = lines.filter((line) => /^\s*FROM\s/.test(line));
  expect(froms.length).toBeGreaterThan(0);
  for (const from of froms) expect(from).toMatch(/node:26\.13\.1-[^\s@]+@sha256:[0-9a-f]{64}/);
  const installs = lines.filter((line) => /RUN\s+npm\s+(?:ci|install)/.test(line));
  expect(installs).toHaveLength(1);
  expect(installs[0]).toContain("npm ci --omit=dev --ignore-scripts");
  expect(dockerfile).not.toContain("npm install");
  expect(lines).toContain("USER 10001");
  expect(dockerfile).toMatch(/(?:chown[^\n]*10001|10001:10001)[^\n]*\/app\/data\/blobs/);
  expect(dockerfile).toMatch(/chmod\s+(?:0?700)[^\n]*\/app\/data\/blobs/);
});

for (const row of ["fresh", "wide"] as const) {
  it(`Scenario: C8-IMG-01b running image has the expected owner and modes [${row}]`, () => {
    const repo = prepareExternalRepo(tmp(`img-${row}`));
    const volume = `c8-img-${process.pid}-${row}`;
    const image = `c8-host-${process.pid}:test`;
    expect(docker(["build", "-t", image, repo], process.env, 600_000).code).toBe(0);
    if (row === "wide") expect(docker(["run", "--rm", "-v", `${volume}:/app/data`, image, "sh", "-c", "chmod 0777 /app/data/blobs"], process.env).code).toBe(0);
    const inspect = docker(["run", "--rm", "-v", `${volume}:/app/data`, image, "sh", "-c", 'id -u; stat -c "%u %a" /app/data/blobs'], process.env);
    expect(inspect.code, text(inspect)).toBe(0);
    expect(inspect.stdout).toContain("10001");
    if (row === "fresh") expect(inspect.stdout).toContain("10001 700");
    const host = docker(["run", "--rm", "-v", `${volume}:/app/data`, image], process.env, 30_000);
    expect(host.code, text(host)).toBe(row === "fresh" ? 0 : 78);
    if (row === "wide") expect(host.stderr).toContain("blobs directory permissions too wide");
    docker(["volume", "rm", volume], process.env);
  }, 900_000);
}

it("Scenario: C8-QS-01a quickstart ready and stoppable", () => {
  const repo = prepareExternalRepo(tmp("qs-01a"));
  const env = { ...process.env, COMPOSE_PROJECT_NAME: `c8-${Date.now()}` };
  expect(npmIn(repo, ["ci"], env, 300_000).code).toBe(0);
  expect(npmIn(repo, ["run", "setup"], env).code).toBe(0);
  expect(compose(repo, ["up", "-d", "postgres", "migrate"], env, 180_000).code).toBe(0);
  const started = npmIn(repo, ["run", "quickstart", "--", "--detach"], env, 60_000);
  expect(started.code, text(started)).toBe(0);
  expect(started.stdout).toContain("next: npm run cli -- goal submit --fixture shop --scenario off-by-one --wait");
  const goal = npmIn(repo, ["run", "cli", "--", "goal", "submit", "--fixture", "shop", "--scenario", "off-by-one", "--wait"], env, 90_000);
  expect(goal.code, text(goal)).toBe(0);
  expect(text(goal)).toMatch(/finished\(fixed\)|goal\.finished[^\n]*fixed/);
  const pid = Number(readFileSync(join(repo, "data", "quickstart.pid"), "utf8"));
  expect(npmIn(repo, ["run", "quickstart", "--", "--stop"], env).code).toBe(0);
  expect(() => process.kill(pid, 0)).toThrow();
  expect(compose(repo, ["down", "-v"], env).code).toBe(0);
}, 600_000);

it("Scenario: C8-QS-01b quickstart with the default provider but no key fails fast", () => {
  const repo = scratchRepo("quickstart");
  const env = hostEnv(tmp("qs-01b-env"), { CIMEDIC_LLM_PROVIDER: "anthropic" });
  delete env.ANTHROPIC_API_KEY;
  writeFileSync(join(repo, ".env"), "CIMEDIC_LLM_PROVIDER=anthropic\nANTHROPIC_API_KEY=\n");
  const result = npmScriptIn(repo, "quickstart", ["--detach"], env, home(), 15_000);
  expect(result.code, text(result)).toBe(78);
  expect(result.stderr).toContain("ANTHROPIC_API_KEY");
  expect(result.stderr).toContain(".env.example");
  expect(result.stderr).not.toMatch(/sk-ant-|synthetic/i);
  expect(existsSync(join(repo, "data", "quickstart.pid"))).toBe(false);
}, 30_000);

for (const row of ["fresh", "partial"] as const) {
  it(`Scenario: C8-QS-02a setup generates, never prints, never overwrites [${row}]`, () => {
    const repo = scratchRepo("setup");
    const envPath = join(repo, ".env");
    const preservedA = "A".repeat(48);
    const preservedUrl = "postgres://synthetic:pw@127.0.0.1:55433/custom";
    if (row === "partial") writeFileSync(envPath, `CIMEDIC_TOKEN_ADMIN=${preservedA}\nDATABASE_URL=${preservedUrl}\n`);
    const env = hostEnv(tmp(`setup-${row}-env`));
    const first = npmScriptIn(repo, "setup", [], env, home(), 30_000);
    expect(first.code, text(first)).toBe(0);
    const firstText = readFileSync(envPath, "utf8");
    const firstValues = envText(envPath);
    const generated = ["CIMEDIC_TOKEN_ADMIN", "CIMEDIC_TOKEN_OPERATOR", "CIMEDIC_TOKEN_VIEWER", "PG_OWNER_PASSWORD", "PG_APP_PASSWORD"].map((key) => firstValues[key]);
    for (const value of generated) {
      expect(value).toBeDefined();
      expect(text(first)).not.toContain(value);
    }
    for (const key of ["CIMEDIC_TOKEN_ADMIN", "CIMEDIC_TOKEN_OPERATOR", "CIMEDIC_TOKEN_VIEWER"]) expect(firstValues[key]).toMatch(/^[A-Za-z0-9]{48}$/);
    expect(new Set(generated.slice(0, 3)).size).toBe(3);
    for (const key of ["PG_OWNER_PASSWORD", "PG_APP_PASSWORD"]) expect(firstValues[key]).toMatch(/^[A-Za-z0-9]{32}$/);
    expect(firstValues.DATABASE_URL).toBe(row === "partial" ? preservedUrl : `postgres://cimedic_app:${firstValues.PG_APP_PASSWORD}@127.0.0.1:55433/cimedic`);
    expect(firstValues.MIGRATION_DATABASE_URL).toBe(`postgres://cimedic_owner:${firstValues.PG_OWNER_PASSWORD}@127.0.0.1:55433/cimedic`);
    if (row === "partial") expect(firstValues.CIMEDIC_TOKEN_ADMIN).toBe(preservedA);
    expect(statSync(envPath).mode & 0o777).toBe(0o600);
    const second = npmScriptIn(repo, "setup", [], env, home(), 30_000);
    expect(second.code, text(second)).toBe(0);
    expect(readFileSync(envPath, "utf8")).toBe(firstText);
    for (const value of generated) expect(text(second)).not.toContain(value);
  }, 90_000);
}
