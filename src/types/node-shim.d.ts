declare const process: {
  argv: string[];
  pid: number;
  execPath: string;
  env: Record<string, string | undefined>;
  stdout: {
    write(chunk: string): boolean;
    once(event: "drain", listener: () => void): void;
  };
  stderr: { write(chunk: string): void };
  exit(code: number): never;
  once(signal: "SIGTERM" | "SIGINT", listener: () => void): void;
  removeListener(signal: "SIGTERM" | "SIGINT", listener: () => void): void;
  on(event: string, listener: (argument: unknown) => void): void;
  off(signal: "SIGTERM" | "SIGINT", listener: () => void): void;
  send(message: unknown): boolean;
  disconnect(): void;
  cwd(): string;
  chdir(directory: string): void;
  kill(pid: number, signal?: number | string): boolean;
  getuid?(): number;
  platform: string;
  hrtime: { bigint(): bigint };
};

declare function queueMicrotask(callback: () => void): void;

declare function setTimeout(callback: () => void, ms: number): number;
declare function clearTimeout(handle: number): void;

declare class TextEncoder {
  encode(input?: string): Uint8Array;
}

declare class TextDecoder {
  constructor(label?: string, options?: { fatal?: boolean });
  decode(input?: Uint8Array, options?: { stream?: boolean }): string;
}

declare module "node:async_hooks" {
  export class AsyncLocalStorage<T> {
    run<R>(store: T, callback: () => R): R;
    getStore(): T | undefined;
  }
}

declare module "node:module" {
  export function register(specifier: string, parentURL: string): Promise<void>;
  export function stripTypeScriptTypes(source: string, options?: { mode?: string }): string;
}

declare module "node:url" {
  export function pathToFileURL(path: string): URL;
  export function fileURLToPath(url: string | URL): string;
}

declare module "node:fs" {
  export function readFileSync(path: string): Uint8Array & { toString(encoding?: "utf8" | "hex" | "latin1" | "base64"): string };
  export function fstatSync(fd: number): { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean; mode: number; size: number; nlink: number; dev: number; ino: number; uid?: number };
  export function readSync(fd: number, buffer: Uint8Array, offset: number, length: number, position: number | null): number;
  export function readFileSync(path: string, encoding: "utf8" | "latin1"): string;
  export function readFileSync(fd: number, encoding: "utf8" | "latin1"): string;
  export function openSync(path: string, flags: number): number;
  export function closeSync(fd: number): void;
  export const constants: { O_RDONLY: number; O_NOFOLLOW?: number; O_NONBLOCK?: number };
  export function existsSync(path: string): boolean;
  export function writeFileSync(path: string, data: string): void;
  export function mkdirSync(path: string, options?: { recursive?: boolean; mode?: number }): void;
  export function chmodSync(path: string, mode: number): void;
  export function statSync(path: string): { isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean; mode: number; size: number; nlink: number; dev: number; ino: number };
  export function lstatSync(path: string): { isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean; mode: number; size: number; nlink: number; dev: number; ino: number };
  export function readdirSync(path: string): string[];
  export function openSync(path: string, flags: number, mode?: number): number;
  export function readSync(fd: number, buffer: Uint8Array, offset: number, length: number, position: number | null): number;
  export function writeSync(fd: number, buffer: Uint8Array): number;
  export function fsyncSync(fd: number): void;
  export function read(
    fd: number,
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number,
    callback: (error: Error | null, bytesRead: number, buffer: Uint8Array) => void,
  ): void;
  export function write(
    fd: number,
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number,
    callback: (error: Error | null, written: number, buffer: Uint8Array) => void,
  ): void;
  export function fsync(fd: number, callback: (error: Error | null) => void): void;
  export function lstat(path: string, callback: (error: Error | null, info: FsStat) => void): void;
  export function open(path: string, flags: number, callback: (error: Error | null, fd: number) => void): void;
  export function fstat(fd: number, callback: (error: Error | null, info: FsStat) => void): void;
  export function readdir(path: string, callback: (error: Error | null, names: string[]) => void): void;
  export function mkdir(path: string, options: { mode?: number }, callback: (error: Error | null) => void): void;
  export interface FsStat {
    isDirectory(): boolean;
    isFile(): boolean;
    isSymbolicLink(): boolean;
    readonly mode: number;
    readonly size: number;
    readonly dev: number;
    readonly ino: number;
    readonly uid?: number;
    readonly nlink?: number;
    readonly mtimeMs?: number;
  }
  export function closeSync(fd: number): void;
  export function renameSync(oldPath: string, newPath: string): void;
  export function unlinkSync(path: string): void;
  export const constants: {
    O_RDONLY: number;
    O_WRONLY: number;
    O_CREAT: number;
    O_EXCL: number;
    O_NOFOLLOW: number;
    O_NONBLOCK: number;
    O_DIRECTORY: number;
  };
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
  export function cpSync(src: string, dest: string, options?: { recursive?: boolean; filter?: (source: string) => boolean }): void;
  export function symlinkSync(target: string, path: string, type?: string): void;
  export function realpathSync(path: string): string;
  export function mkdtempSync(prefix: string): string;
  const fs: {
    constants: typeof constants;
    closeSync: typeof closeSync;
    openSync: typeof openSync;
    fstatSync: typeof fstatSync;
    readSync: typeof readSync;
    readFileSync: typeof readFileSync;
    existsSync: typeof existsSync;
    writeFileSync: typeof writeFileSync;
    mkdirSync: typeof mkdirSync;
    chmodSync: typeof chmodSync;
    statSync: typeof statSync;
    lstatSync: typeof lstatSync;
    readdirSync: typeof readdirSync;
    rmSync: typeof rmSync;
    cpSync: typeof cpSync;
    symlinkSync: typeof symlinkSync;
    realpathSync: typeof realpathSync;
    mkdtempSync: typeof mkdtempSync;
  };
  export default fs;
}

declare module "node:path" {
  export function join(...parts: string[]): string;
  export function dirname(path: string): string;
  export function resolve(...parts: string[]): string;
  export function relative(from: string, to: string): string;
  export function basename(path: string): string;
}

declare module "node:os" {
  export function hostname(): string;
  export function tmpdir(): string;
  const os: { hostname: typeof hostname; tmpdir: typeof tmpdir };
  export default os;
}

declare module "node:crypto" {
  export function createHash(algorithm: string): {
    update(data: string | Uint8Array): { digest(encoding: "hex"): string };
  };
  export function createHmac(algorithm: string, key: string | Uint8Array): {
    update(data: string): { digest(encoding: "hex"): string };
  };
  export function randomBytes(size: number): { toString(encoding: "hex"): string };
}

declare module "node:child_process" {
  export function spawnSync(
    command: string,
    args: string[],
    options: { cwd?: string; env?: Record<string, string | undefined>; input: Uint8Array },
  ): { status: number | null; stdout: Uint8Array; stderr: Uint8Array };
  export function spawnSync(
    command: string,
    args: string[],
    options?: { cwd?: string; env?: Record<string, string | undefined>; encoding?: "utf8" | "latin1"; input?: string },
  ): { status: number | null; stdout: string; stderr: string };
  export interface ChildProcess {
    on(event: "close", listener: (code: number | null, signal: string | null) => void): ChildProcess;
    on(event: string, listener: (argument: unknown) => void): ChildProcess;
    send(message: unknown): boolean;
    unref(): void;
    kill(signal?: string): boolean;
    readonly pid: number | undefined;
  }
  export function spawn(
    command: string,
    args: string[],
    options?: { stdio?: Array<"ignore" | "pipe" | "inherit" | "ipc"> },
  ): ChildProcess;
}

declare module "node:sqlite" {
  export class DatabaseSync {
    constructor(path: string, options?: { readOnly?: boolean });
    exec(sql: string): void;
    prepare(sql: string): {
      run(...values: readonly number[]): void;
      all(): Array<Record<string, number>>;
    };
    close(): void;
  }
}

declare module "node:worker_threads" {
  export class Worker {
    constructor(source: string, options?: { eval?: boolean });
    unref(): void;
    on(event: string, listener: (argument: unknown) => void): this;
    postMessage(message: unknown): void;
    terminate(): Promise<number>;
  }
}
