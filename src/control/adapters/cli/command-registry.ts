// Extensible CLI command registry (design 5.7: new commands register without editing core dispatch).
import type { ApiClient } from "../../ports/api-client.js";
import type { CliStateFsOps } from "./cli-state.js";

export interface CliIo {
  stdout(chunk: string): void;
  stderr(chunk: string): void;
  readonly isTTY: boolean;
}

export interface FactoryLike {
  kinds(): string[];
}

export interface CliContext {
  readonly env: Record<string, string | undefined>;
  readonly cwd: string;
  readonly io: CliIo;
  readonly getApiClient: () => ApiClient;
  readonly apiUrl?: string;
  readonly dataDir: string;
  readonly pollIntervalMs: number;
  readonly killConfirmTimeoutMs: number;
  readonly now: () => number;
  readonly compositionRoots: Record<string, Record<string, FactoryLike>>;
  readonly localCiHandler?: (args: string[], ctx: CliContext) => Promise<number>;
  readonly stateFsOps?: CliStateFsOps;
}

export interface CliCommand {
  readonly name: string;
  readonly summary: string;
  run(args: string[], ctx: CliContext): Promise<number>;
}

export interface CommandRegistry {
  register(command: CliCommand): void;
  get(name: string): CliCommand | undefined;
  list(): CliCommand[];
}

export function createCommandRegistry(): CommandRegistry {
  const map = new Map<string, CliCommand>();
  return {
    register(command: CliCommand): void {
      map.set(command.name, command);
    },
    get(name: string): CliCommand | undefined {
      return map.get(name);
    },
    list(): CliCommand[] {
      return [...map.values()];
    },
  };
}
