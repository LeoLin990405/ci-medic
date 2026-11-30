// Additional Node 26 built-in type declarations used by C7 (complements unified node-shim.d.ts).
interface ImportMeta {
  readonly url: string;
}

declare function setInterval(callback: () => void, ms: number): number;
declare function clearInterval(handle: number): void;

interface FetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

declare module "node:crypto" {
  interface HashLike {
    update(data: string | Uint8Array, inputEncoding?: "utf8"): HashLike;
    digest(): Buffer;
    digest(encoding: "hex"): string;
  }
  export function createHash(algorithm: string): HashLike;
  export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean;
}

declare module "node:os" {
  export function tmpdir(): string;
  export function platform(): string;
  export function homedir(): string;
}

declare module "node:fs" {
  export function readFileSync(path: string | number): Buffer;
  export function readFileSync(path: string | number, encoding: "utf8"): string;
  export function writeFileSync(path: string, data: string | Uint8Array, options?: { mode?: number }): void;
  export function writeSync(fd: number, data: string | Uint8Array): number;
  export function appendFileSync(path: string, data: string | Uint8Array, options?: { mode?: number }): void;
  export function mkdirSync(path: string, options?: { recursive?: boolean; mode?: number }): void;
  export function renameSync(oldPath: string, newPath: string): void;
  export function linkSync(existingPath: string, newPath: string): void;
  export function unlinkSync(path: string): void;
  export function rmdirSync(path: string): void;
  export function fchmodSync(fd: number, mode: number): void;
  export function openSync(path: string, flags: string | number, mode?: number): number;
  export function fsyncSync(fd: number): void;
  export function closeSync(fd: number): void;
  export function fstatSync(fd: number): {
    isDirectory(): boolean;
    isFile(): boolean;
    isSymbolicLink(): boolean;
    isBlockDevice(): boolean;
    isCharacterDevice(): boolean;
    isFIFO(): boolean;
    isSocket(): boolean;
    mode: number;
    size: number;
    nlink: number;
    dev: number;
    ino: number;
    uid?: number;
  };
  export function statSync(path: string): {
    isDirectory(): boolean;
    isFile(): boolean;
    isSymbolicLink(): boolean;
    mode: number;
    size: number;
    dev: number;
    ino: number;
    uid?: number;
  };
  export function lstatSync(path: string): {
    isDirectory(): boolean;
    isFile(): boolean;
    isSymbolicLink(): boolean;
    isBlockDevice(): boolean;
    isCharacterDevice(): boolean;
    isFIFO(): boolean;
    isSocket(): boolean;
    mode: number;
    size: number;
    dev: number;
    ino: number;
  };
  export const constants: {
    O_RDWR: number;
    O_RDONLY: number;
    O_WRONLY: number;
    O_CREAT: number;
    O_EXCL: number;
    O_NOFOLLOW?: number;
    O_NONBLOCK?: number;
  };
}

declare module "node:child_process" {
  export interface ChildProcessLike {
    pid?: number;
    stdin?: ChildProcessWritable | null;
    stdout?: ChildProcessStream | null;
    stderr?: ChildProcessStream | null;
    stdio?: ReadonlyArray<unknown>;
    on(event: "exit", cb: (code: number | null, signal: string | null) => void): void;
    on(event: "close", cb: (code: number | null, signal: string | null) => void): void;
    on(event: "error", cb: (err: Error) => void): void;
    once(event: "exit", cb: (code: number | null, signal: string | null) => void): void;
    once(event: "close", cb: (code: number | null, signal: string | null) => void): void;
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
      stdio?: ReadonlyArray<"pipe" | "ignore" | "inherit" | number> | "pipe" | "ignore" | "inherit";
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
      maxBuffer?: number;
    },
  ): { status: number | null; signal?: string | null; stdout: string; stderr: string; error?: Error };
}
