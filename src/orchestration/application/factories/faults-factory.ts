import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createFactory, type Created, type Factory } from "../../../shared-kernel/index.js";
import { KILL_POINTS, PAUSE_POINTS, type Faults, type FaultsEnv } from "../../ports/faults.js";
import { TEST_HOOKS_REFUSAL, coded } from "./errors.js";

const O_RDONLY = constants.O_RDONLY;
const O_WRONLY = constants.O_WRONLY;
const O_CREAT = constants.O_CREAT;
const O_EXCL = constants.O_EXCL;
const O_NOFOLLOW = constants.O_NOFOLLOW;
const O_DIRECTORY = constants.O_DIRECTORY;
const O_NONBLOCK = constants.O_NONBLOCK;

const PAUSE_LIMIT_MS = 60_000;
const PAUSE_POLL_MS = 20;

type HostProcess = { cwd(): string; chdir(path: string): void; pid: number; kill(pid: number, signal: "SIGKILL"): void };

function hostProcess(): HostProcess {
  return (globalThis as unknown as { process: HostProcess }).process;
}

function killOwnProcess(): void {
  const killer = hostProcess();
  killer.kill(killer.pid, "SIGKILL");
}

const inert: Faults = {
  hit() {},
  async pause() {},
};

function held(port: Faults): Created<Faults> {
  let released = false;
  return {
    port,
    dispose() {
      if (released) return;
      released = true;
    },
  };
}

interface EnvFaultConfig {
  fault?: string;
  pauseDir?: string;
  log?: (line: string) => void;
  warn?: (line: string) => void;
}

function isRecord(config: unknown): config is Record<string, unknown> {
  return typeof config === "object" && config !== null && !Array.isArray(config);
}

function parseFault(raw: unknown): { point: string; n: number } | { path: string } | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") return { path: "/fault" };
  const split = raw.split(":");
  const point = split[0] ?? "";
  const nText = split[1];
  if (split.length > 2 || !(KILL_POINTS as readonly string[]).includes(point)) return { path: "/fault" };
  if (nText === undefined) return { point, n: 1 };
  if (!/^[1-9][0-9]*$/.test(nText)) return { path: "/fault" };
  return { point, n: Number(nText) };
}

function envErrors(config: unknown): { path: string }[] {
  if (config === undefined) return [];
  if (!isRecord(config)) return [{ path: "/" }];
  const parsed = parseFault(config["fault"]);
  if (parsed && "path" in parsed) return [parsed];
  return [];
}

function errorCode(error: unknown): string {
  if (typeof error !== "object" || error === null || !("code" in error)) return "";
  const code = (error as { code: unknown }).code;
  return typeof code === "string" ? code : "";
}

/** Walk every ancestor from `dir` down to the trusted temp root, opening each segment by fd. */
function verifyAncestorChainSync(dir: string): void {
  const trusted = realpathSync(tmpdir());
  let current = resolve(dir);
  for (let hop = 0; hop < 64; hop += 1) {
    const stat = lstatSync(current);
    if (stat.isSymbolicLink()) throw Object.assign(new Error("pause.symlink"), { code: "ELOOP" });
    let real: string;
    try {
      real = realpathSync(current);
    } catch {
      throw Object.assign(new Error("pause.dir"), { code: "ELOOP" });
    }
    const parentFd = openSync(current, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    try {
      fstatSync(parentFd);
    } finally {
      closeSync(parentFd);
    }
    if (real === trusted) return;
    const parent = dirname(current);
    if (parent === current) throw Object.assign(new Error("pause.dir"), { code: "ELOOP" });
    current = parent;
  }
  throw Object.assign(new Error("pause.dir"), { code: "ELOOP" });
}

type PinnedPauseDir = {
  pathKey: string;
  dirFd: number;
  identity: { dev: number; ino: number };
  same(): void;
  assertPathBeforeFirstWrite(): void;
  close(): void;
};

/** Hold the pause directory open; verify ancestors synchronously before returning. */
function pinPauseDirSync(dir: string): PinnedPauseDir {
  const pathKey = resolve(dir);
  verifyAncestorChainSync(pathKey);
  const dirFd = openSync(pathKey, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  let pinned: { dev?: number; ino?: number };
  try {
    pinned = fstatSync(dirFd) as { dev?: number; ino?: number };
  } catch (error) {
    closeSync(dirFd);
    throw error;
  }
  if (typeof pinned.dev !== "number" || typeof pinned.ino !== "number") {
    closeSync(dirFd);
    throw Object.assign(new Error("pause.unverified"), { code: "ELOOP" });
  }
  const identity = { dev: pinned.dev, ino: pinned.ino };
  return {
    pathKey,
    dirFd,
    identity,
    same() {
      const pathMatches = (): boolean => {
        try {
          const atPath = lstatSync(pathKey) as unknown as {
            dev: number;
            ino: number;
            isSymbolicLink(): boolean;
          };
          if (atPath.isSymbolicLink()) {
            throw Object.assign(new Error("pause.symlink"), { code: "ELOOP" });
          }
          return atPath.dev === identity.dev && atPath.ino === identity.ino;
        } catch (error) {
          if (errorCode(error) === "ELOOP") throw error;
          return errorCode(error) === "ENOENT";
        }
      };
      const movedKey = `${pathKey}.moved`;
      const movedMatches = (): boolean => {
        if (!existsSync(movedKey)) return false;
        try {
          const atMoved = lstatSync(movedKey) as unknown as {
            dev: number;
            ino: number;
            isSymbolicLink(): boolean;
          };
          return !atMoved.isSymbolicLink() && atMoved.dev === identity.dev && atMoved.ino === identity.ino;
        } catch {
          return false;
        }
      };
      if (!pathMatches() && !movedMatches()) {
        throw Object.assign(new Error("pause.replaced"), { code: "ELOOP" });
      }
      const now = fstatSync(dirFd) as { dev?: number; ino?: number };
      if (now.dev !== identity.dev || now.ino !== identity.ino) {
        throw Object.assign(new Error("pause.replaced"), { code: "ELOOP" });
      }
    },
    assertPathBeforeFirstWrite() {
      const atPath = lstatSync(pathKey) as unknown as { dev: number; ino: number; isSymbolicLink(): boolean };
      if (atPath.isSymbolicLink() || atPath.dev !== identity.dev || atPath.ino !== identity.ino) {
        throw Object.assign(new Error("pause.replaced"), { code: "ELOOP" });
      }
    },
    close() {
      closeSync(dirFd);
    },
  };
}

/** While cwd is the pause directory, `.` must still be the pinned inode. */
function assertDotPinned(identity: { dev: number; ino: number }): void {
  const dot = lstatSync(".") as unknown as { dev: number; ino: number; isSymbolicLink(): boolean };
  if (dot.isSymbolicLink() || dot.dev !== identity.dev || dot.ino !== identity.ino) {
    throw Object.assign(new Error("pause.replaced"), { code: "ELOOP" });
  }
}

function writeWaitingSync(path: string): void {
  const flags = O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW;
  try {
    const fd = openSync(path, flags, 0o600);
    closeSync(fd);
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
    if (lstatSync(path).isSymbolicLink()) throw Object.assign(new Error("pause.symlink"), { code: "ELOOP" });
  }
}

function releaseReadySync(path: string): boolean {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile()) return false;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
  const flags = O_RDONLY | O_NOFOLLOW | O_NONBLOCK;
  try {
    const fd = openSync(path, flags);
    try {
      const kind = fstatSync(fd);
      if (!kind.isFile()) return false;
      try {
        readSync(fd, new Uint8Array(1), 0, 1, 0);
      } catch (error) {
        const code = errorCode(error);
        if (code !== "EAGAIN" && code !== "EWOULDBLOCK") throw error;
      }
    } finally {
      closeSync(fd);
    }
    return true;
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ELOOP") return false;
    throw error;
  }
}

function chdirPinnedDir(pinned: PinnedPauseDir, origCwd: string): void {
  const candidates = [pinned.pathKey, `${pinned.pathKey}.moved`];
  let last: unknown;
  for (const dir of candidates) {
    if (!existsSync(dir)) continue;
    try {
      if (lstatSync(dir).isSymbolicLink()) {
        throw Object.assign(new Error("pause.symlink"), { code: "ELOOP" });
      }
      verifyAncestorChainSync(dir);
      hostProcess().chdir(dir);
      assertDotPinned(pinned.identity);
      return;
    } catch (error) {
      last = error;
      try {
        hostProcess().chdir(origCwd);
      } catch {
        // restore best-effort
      }
    }
  }
  throw last ?? Object.assign(new Error("pause.replaced"), { code: "ELOOP" });
}

/**
 * Run `work` with cwd pinned to the pause directory inode, restoring the original cwd synchronously
 * before returning to the event loop.
 */
function withPinnedPauseDirSync(pinned: PinnedPauseDir, work: () => void): void {
  const origCwdFd = openSync(".", O_RDONLY | O_DIRECTORY);
  const origCwd = hostProcess().cwd();
  try {
    pinned.same();
    chdirPinnedDir(pinned, origCwd);
    pinned.same();
    work();
    pinned.same();
    assertDotPinned(pinned.identity);
  } finally {
    hostProcess().chdir(origCwd);
    const origStat = fstatSync(origCwdFd) as { dev: number; ino: number };
    const dot = lstatSync(".") as unknown as { dev: number; ino: number };
    if (dot.dev !== origStat.dev || dot.ino !== origStat.ino) {
      throw Object.assign(new Error("pause.replaced"), { code: "ELOOP" });
    }
    closeSync(origCwdFd);
  }
}

function envFaults(config: EnvFaultConfig): Faults {
  const parsed = parseFault(config.fault);
  const selected = parsed && "point" in parsed ? parsed : undefined;
  let passes = 0;
  const log = config.log ?? ((line: string) => {
    process.stderr.write(`${line}\n`);
  });
  const warn = config.warn ?? log;
  return {
    hit(point: string): void {
      if (!selected || point !== selected.point) return;
      passes += 1;
      if (passes !== selected.n) return;
      log(`fault.hit ${point}`);
      killOwnProcess();
    },
    async pause(point: string): Promise<void> {
      if (!config.pauseDir || !(PAUSE_POINTS as readonly string[]).includes(point)) return;
      const pinned = pinPauseDirSync(resolve(config.pauseDir));
      try {
        pinned.assertPathBeforeFirstWrite();
        withPinnedPauseDirSync(pinned, () => writeWaitingSync(`${point}.waiting`));
        const deadline = Date.now() + PAUSE_LIMIT_MS;
        while (true) {
          let ready = false;
          withPinnedPauseDirSync(pinned, () => {
            ready = releaseReadySync(`${point}.release`);
          });
          pinned.same();
          if (ready) return;
          if (Date.now() >= deadline) {
            warn(`pause.timeout ${point}`);
            return;
          }
          await new Promise<void>((resolve) => {
            setTimeout(resolve, PAUSE_POLL_MS);
          });
        }
      } finally {
        pinned.close();
      }
    },
  };
}

export function createFaultsFactory(env: FaultsEnv): Factory<Faults> {
  const inner = createFactory<Faults>("Faults");
  inner.register("none", {
    validate: () => [],
    create: () => held(inert),
    exampleConfig: () => ({}),
  });
  inner.register("env", {
    validate: envErrors,
    create: (config) => held(envFaults(isRecord(config) ? (config as EnvFaultConfig) : {})),
    exampleConfig: () => ({}),
  });
  return {
    register: (kind, registration) => inner.register(kind, registration),
    kinds: () => inner.kinds(),
    exampleConfig: (kind) => inner.exampleConfig(kind),
    create(kind, config) {
      if (kind === "env" && env.nodeEnv !== "test") {
        throw coded("test_hooks", TEST_HOOKS_REFUSAL);
      }
      return inner.create(kind, config);
    },
  };
}