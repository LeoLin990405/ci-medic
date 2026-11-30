// Additional Node.js ambient and built-in module declarations for C6 execution/review adapters.
// Does not modify C1's src/types/node-shim.d.ts.

interface ImportMeta {
  readonly url: string;
}

declare class TextEncoder {
  encode(input?: string): Uint8Array;
}

declare class TextDecoder {
  constructor(label?: string, options?: { fatal?: boolean; ignoreBOM?: boolean });
  decode(input?: Uint8Array, options?: { stream?: boolean }): string;
}

declare const performance: {
  now(): number;
};

declare function setInterval(callback: () => void, ms: number): number;
declare function clearInterval(handle: number): void;

declare module "node:os" {
  export function tmpdir(): string;
}

declare module "node:fs" {
  export interface Dirent {
    name: string;
    isDirectory(): boolean;
    isFile(): boolean;
    isSymbolicLink(): boolean;
  }
  export function existsSync(path: string): boolean;
  export function readFileSync(path: string): Uint8Array;
  export function readFileSync(path: string, encoding: "utf8"): string;
  export function writeFileSync(path: string, data: string | Uint8Array, options?: "utf8" | { mode?: number }): void;
  export function appendFileSync(path: string, data: string | Uint8Array, options?: "utf8" | { mode?: number }): void;
  export function openSync(path: string, flags: string | number, mode?: number): number;
  export function writeSync(fd: number, data: string | Uint8Array, position?: number | null, encoding?: "utf8"): number;
  export function fsyncSync(fd: number): void;
  export function closeSync(fd: number): void;
  export function renameSync(oldPath: string, newPath: string): void;
  export function unlinkSync(path: string): void;
  export function copyFileSync(src: string, dest: string): void;
  export function chmodSync(path: string, mode: number): void;
  export function realpathSync(path: string): string;
  export function mkdtempSync(prefix: string): string;
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
  export function readdirSync(path: string): string[];
  export function readdirSync(path: string, options: { withFileTypes: true }): Dirent[];
  export function readlinkSync(path: string, encoding: "utf8"): string;
  export interface FsStatLike {
    isDirectory(): boolean;
    isFile(): boolean;
    isSymbolicLink(): boolean;
    mode: number;
    size: number;
    nlink: number;
    ino: number;
  }
  export function lstatSync(path: string): FsStatLike;
  export function statSync(path: string): FsStatLike;
  export function fstatSync(fd: number): FsStatLike;
  export function mkdirSync(path: string, options?: { recursive?: boolean; mode?: number }): void;
  export function accessSync(path: string, mode?: number): void;
  export const constants: {
    F_OK: number;
    R_OK: number;
    W_OK: number;
    X_OK: number;
    O_RDONLY?: number;
    O_WRONLY?: number;
    O_RDWR?: number;
    O_CREAT?: number;
    O_EXCL?: number;
    O_APPEND?: number;
    O_NOFOLLOW?: number;
    O_NONBLOCK?: number;
  };
  const fsDefault: {
    existsSync: typeof existsSync;
    readFileSync: typeof readFileSync;
    writeFileSync: typeof writeFileSync;
    appendFileSync: typeof appendFileSync;
    openSync: typeof openSync;
    writeSync: typeof writeSync;
    fsyncSync: typeof fsyncSync;
    closeSync: typeof closeSync;
    renameSync: typeof renameSync;
    unlinkSync: typeof unlinkSync;
    copyFileSync: typeof copyFileSync;
    chmodSync: typeof chmodSync;
    realpathSync: typeof realpathSync;
    mkdtempSync: typeof mkdtempSync;
    rmSync: typeof rmSync;
    readdirSync: typeof readdirSync;
    readlinkSync: typeof readlinkSync;
    lstatSync: typeof lstatSync;
    statSync: typeof statSync;
    fstatSync: typeof fstatSync;
    mkdirSync: typeof mkdirSync;
    accessSync: typeof accessSync;
    constants: typeof constants;
  };
  export default fsDefault;
}

declare module "node:path" {
  export function join(...paths: string[]): string;
  export function resolve(...paths: string[]): string;
  export function dirname(p: string): string;
  export function basename(p: string, ext?: string): string;
  export function relative(from: string, to: string): string;
  export const sep: string;
  const pathDefault: {
    join: typeof join;
    resolve: typeof resolve;
    dirname: typeof dirname;
    basename: typeof basename;
    relative: typeof relative;
    sep: string;
  };
  export default pathDefault;
}

declare module "node:url" {
  export function fileURLToPath(url: string): string;
}

declare module "node:crypto" {
  export interface HashLike {
    update(data: string | Uint8Array): HashLike;
    digest(encoding: "hex"): string;
  }
  export function createHash(algorithm: string): HashLike;
}

declare module "node:zlib" {
  export function inflateSync(input: Uint8Array): Uint8Array;
  export function deflateSync(input: Uint8Array): Uint8Array;
  const zlibDefault: {
    inflateSync: typeof inflateSync;
    deflateSync: typeof deflateSync;
  };
  export default zlibDefault;
}

declare module "node:child_process" {
  export interface ChildProcessStream {
    on(event: "data", listener: (chunk: Uint8Array) => void): void;
    on(event: "end", listener: () => void): void;
    on(event: "error", listener: (err: Error) => void): void;
    destroy?(): void;
  }
  export interface ChildProcessWritable {
    readonly destroyed?: boolean;
    readonly writable?: boolean;
    readonly writableEnded?: boolean;
    write(chunk: string, cb?: (err?: Error | null) => void): boolean;
    end(): void;
    on(event: "error", listener: (err: Error) => void): void;
    destroy?(): void;
  }
  export interface ChildProcess {
    readonly pid?: number;
    readonly stdin: ChildProcessWritable | null;
    readonly stdout: ChildProcessStream | null;
    readonly stderr: ChildProcessStream | null;
    kill(signal?: string | number): boolean;
    on(event: "exit", listener: (code: number | null, signal: string | null) => void): void;
    on(event: "error", listener: (err: Error) => void): void;
    once(event: "exit", listener: (code: number | null, signal: string | null) => void): void;
    once(event: "close", listener: (code: number | null, signal: string | null) => void): void;
  }
  export function spawn(
    command: string,
    args: readonly string[],
    options?: {
      cwd?: string;
      env?: Record<string, string | undefined>;
      stdio?: ("pipe" | "ignore" | "inherit" | number)[];
      detached?: boolean;
    },
  ): ChildProcess;
  export function execFile(
    file: string,
    args: readonly string[],
    options: {
      cwd?: string;
      env?: Record<string, string | undefined>;
      encoding?: "utf8";
      timeout?: number;
      maxBuffer?: number;
    },
    callback: (error: (Error & { code?: string | number }) | null, stdout: string, stderr: string) => void,
  ): ChildProcess;
  export function spawnSync(
    command: string,
    args: readonly string[],
    options: {
      cwd?: string;
      env?: Record<string, string | undefined>;
      encoding: "utf8";
      input?: string | Uint8Array;
      timeout?: number;
      maxBuffer?: number;
    },
  ): { status: number | null; stdout: string; stderr: string; error?: Error; signal?: string | null };
  export function spawnSync(
    command: string,
    args: readonly string[],
    options?: {
      cwd?: string;
      env?: Record<string, string | undefined>;
      input?: string | Uint8Array;
      timeout?: number;
      maxBuffer?: number;
    },
  ): { status: number | null; stdout: Uint8Array | null; stderr: Uint8Array | null; error?: Error; signal?: string | null };
  export function spawnSync(
    command: string,
    args: readonly string[],
    options: {
      input?: Uint8Array;
      stdio: readonly ["pipe", "pipe", "pipe", number];
    },
  ): { status: number | null; stdout: Uint8Array | null; stderr: Uint8Array | null; error?: Error };
}
