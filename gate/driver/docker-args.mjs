// Docker argv for the gate. Pure data: the executor is injected by execute.mjs.
// Numeric caps are not in design D-3; they are this driver's choice (see the v6 report).

export const NODE_IMAGE =
  "node:26.13.1-trixie@sha256:f8e5d4bb28fa55c74f1345166a082a10b7c68f22304350c1ce0d18358ae94996";
export const POSTGRES_IMAGE =
  "postgres:16.16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d";

export const RESOURCE_FLAGS = ["--memory", "4g", "--memory-swap", "4g", "--cpus", "2", "--pids-limit", "512"];
export const HARDEN_FLAGS = ["--cap-drop", "ALL", "--security-opt", "no-new-privileges:true", "--read-only"];

/**
 * A bind-mounted private directory keeps its host owner. On Linux a root
 * container with every capability dropped cannot write a runner-owned 0700
 * directory, so install containers run as the same uid/gid.
 */
export function containerUser() {
  if (process.platform === "win32") return "";
  if (typeof process.getuid !== "function" || typeof process.getgid !== "function") return "";
  return `${process.getuid()}:${process.getgid()}`;
}

function ownerArgs() {
  const user = containerUser();
  return user ? ["--user", user] : [];
}

export function runLabel(runId) {
  return `cimedic-gate-run=${runId}`;
}

function identity() {
  return ["--tmpfs", "/tmp:rw,nosuid,size=1g", "-e", "HOME=/tmp"];
}

/**
 * Candidate execution container. Non-root, hardened, only the mounts it is given.
 * @param {{ name: string, runId: string, network: string, mounts: string[], command: string[], env?: Record<string, string>, user?: string }} spec
 */
export function candidateRun(spec) {
  const args = [
    "docker", "run", "--name", spec.name, "--pull", "never", "--label", runLabel(spec.runId),
    "--user", spec.user ?? "65534:65534",
    ...RESOURCE_FLAGS,
    ...HARDEN_FLAGS,
    ...identity(),
  ];
  for (const mount of spec.mounts) args.push("-v", mount);
  if (spec.network) args.push("--network", spec.network);
  args.push("-w", "/work");
  for (const [key, value] of Object.entries(spec.env ?? {})) args.push("-e", `${key}=${value}`);
  args.push(NODE_IMAGE, ...spec.command);
  return args;
}

/** npm 26 refuses to load one filesystem path as both the user config and the global config. */
export const NPM_USER_CONFIG = "/etc/gate-npmrc-user";
export const NPM_GLOBAL_CONFIG = "/etc/gate-npmrc-global";

/**
 * Bind two distinct empty host files. `configs` is `{ userHost, globalHost }`.
 * The project `.npmrc` stays masked separately by `/dev/null:/work/.npmrc:ro`.
 */
export function npmConfigArgs(configs) {
  const userHost = configs?.userHost;
  const globalHost = configs?.globalHost;
  if (typeof userHost !== "string" || typeof globalHost !== "string" || userHost === "" || userHost === globalHost) {
    throw new Error("npm user and global config files must be distinct");
  }
  return [
    "-e", `npm_config_userconfig=${NPM_USER_CONFIG}`,
    "-e", `npm_config_globalconfig=${NPM_GLOBAL_CONFIG}`,
    "-v", `${userHost}:${NPM_USER_CONFIG}:ro`,
    "-v", `${globalHost}:${NPM_GLOBAL_CONFIG}:ro`,
  ];
}

function npmCliConfig() {
  return [`--userconfig=${NPM_USER_CONFIG}`, `--globalconfig=${NPM_GLOBAL_CONFIG}`];
}

/** Prepare container: image npm only, registry pinned, npmrc ignored, outbound network. */
export function prepareRun(name, runId, clone, configs) {
  return [
    "docker", "run", "--name", name, "--pull", "never", "--label", runLabel(runId),
    ...ownerArgs(),
    ...RESOURCE_FLAGS,
    ...HARDEN_FLAGS,
    ...identity(),
    ...npmConfigArgs(configs),
    "-v", `${clone}:/work`,
    "-v", "/dev/null:/work/.npmrc:ro",
    "-w", "/work",
    "--network", "bridge",
    NODE_IMAGE,
    "npm", "ci", "--ignore-scripts",
    "--registry=https://registry.npmjs.org/",
    ...npmCliConfig(),
  ];
}

/** `npm audit` in the prepare image. `network` is `bridge`, or `none` for the registry fault. */
export function auditRun(name, runId, clone, network, configs) {
  return [
    "docker", "run", "--name", name, "--pull", "never", "--label", runLabel(runId),
    ...ownerArgs(),
    ...RESOURCE_FLAGS,
    ...HARDEN_FLAGS,
    ...identity(),
    ...npmConfigArgs(configs),
    "-v", `${clone}:/work:ro`,
    "-v", "/dev/null:/work/.npmrc:ro",
    "-w", "/work",
    "--network", network,
    NODE_IMAGE,
    "npm", "audit", "--audit-level=high",
    "--registry=https://registry.npmjs.org/",
    ...npmCliConfig(),
  ];
}

/** Postgres is not forced to uid 65534 and is not read-only; the official image needs its own user. */
export function postgresRun(name, runId, network, password) {
  return [
    "docker", "run", "-d", "--name", name, "--pull", "never", "--label", runLabel(runId),
    "--network", network,
    "-e", `POSTGRES_PASSWORD=${password}`,
    "-e", "POSTGRES_USER=gate",
    "-e", "POSTGRES_DB=gate",
    POSTGRES_IMAGE,
  ];
}

export function networkCreate(name, runId) {
  return ["docker", "network", "create", "--internal", "--label", runLabel(runId), name];
}
