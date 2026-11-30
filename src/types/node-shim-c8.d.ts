// Additional Node.js ambient declarations used by C8 modules (additive to C1's node-shim.d.ts).
// Global URL / Buffer / AbortSignal / AbortController / fetch come from @types/node (pulled in
// through the pi-ai -> undici-types chain); declaring minimal copies here shadowed the real ones.
interface ImportMeta {
  url: string;
}

declare module "node:fs" {
  export interface BigIntStatsLike {
    isDirectory(): boolean;
    isFile(): boolean;
    isSymbolicLink(): boolean;
    mode: bigint;
    size: bigint;
    ino: bigint;
    dev: bigint;
    uid: bigint;
    nlink: bigint;
    ctimeNs: bigint;
    mtimeNs: bigint;
  }
  export function fstatSync(fd: number, options: { bigint: true }): BigIntStatsLike;
  export function readFileSync(path: string): Uint8Array;
  export function writeFileSync(
    path: string,
    data: string | Uint8Array,
    options?: "utf8" | { encoding?: "utf8"; mode?: number; flag?: string },
  ): void;
  export function renameSync(oldPath: string, newPath: string): void;
  export function copyFileSync(src: string, dest: string): void;
  export function chmodSync(path: string, mode: number): void;
  export function linkSync(existingPath: string, newPath: string): void;
  export function unlinkSync(path: string): void;
  export const constants: {
    O_RDONLY: number;
    O_WRONLY: number;
    O_CREAT: number;
    O_APPEND: number;
    O_EXCL: number;
    O_NOFOLLOW: number;
    O_NONBLOCK?: number;
    O_DIRECTORY?: number;
    W_OK: number;
    X_OK: number;
  };
  export function accessSync(path: string, mode?: number): void;
  export function openSync(path: string, flags: string | number, mode?: number): number;
  export function readSync(
    fd: number,
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number | null,
  ): number;
  export function writeSync(fd: number, data: string): number;
  export function fsyncSync(fd: number): void;
  export function closeSync(fd: number): void;
  export function appendFileSync(path: string, data: string, encoding?: "utf8"): void;
  export function statSync(path: string, options: { bigint: true }): BigIntStatsLike;
  export function lstatSync(path: string, options: { bigint: true }): BigIntStatsLike;
  export function mkdirSync(path: string, options?: { recursive?: boolean; mode?: number }): void;
  export function readlinkSync(path: string): string;
}

declare module "node:os" {
  export function tmpdir(): string;
}

declare module "node:sqlite" {
  export class DatabaseSync {
    constructor(location: string);
    exec(sql: string): void;
    close(): void;
  }
}

declare module "node:crypto" {
  export function randomInt(min: number, max?: number): number;
  export function createHash(algorithm: string): {
    update(data: string | Uint8Array): { digest(encoding: "hex"): string };
  };
}

declare module "node:child_process" {
  export interface ChildProcessLike {
    pid?: number;
    stdin?: ChildProcessWritable | null;
    stdout?: ChildProcessStream | null;
    stderr?: ChildProcessStream | null;
    on(event: "exit", listener: (code: number | null, signal: string | null) => void): void;
    on(event: "close", listener: (code: number | null, signal: string | null) => void): void;
    on(event: "error", listener: (err: Error) => void): void;
    once(event: "exit", listener: (code: number | null, signal: string | null) => void): void;
    once(event: "close", listener: (code: number | null, signal: string | null) => void): void;
    unref(): void;
    kill(signal?: string | number): boolean;
  }
  export function spawn(
    command: string,
    args: readonly string[],
    options?: {
      cwd?: string;
      env?: Record<string, string | undefined>;
      detached?: boolean;
      stdio?: "ignore" | "pipe" | "inherit" | readonly ("ignore" | "pipe" | "inherit")[];
    },
  ): ChildProcessLike;
  export function spawnSync(
    command: string,
    args: readonly string[],
    options?: {
      cwd?: string;
      env?: Record<string, string | undefined>;
      encoding?: "utf8";
      input?: string;
      timeout?: number;
    },
  ): { status: number | null; stdout: string; stderr: string; error?: Error; signal?: string | null };
}

declare module "node:perf_hooks" {
  export const performance: {
    now(): number;
  };
}
