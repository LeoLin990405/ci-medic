// In-process fakes for CLI cases: the `fake` kinds of C7's two factories (design §5.6), used
// where a scenario prescribes a fake API or a fake acceptance-command runner. Their shape is a
// design assumption (QUESTION Q-A4): a fake is created with `{ handler }` and every method call
// is logged by the wrapper below, so a case can assert 「不发请求、不运行验收命令」 without
// knowing the port's method names.
import { apiClientFactory, commandRunnerFactory } from "./cli.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

export interface FakeCall {
  /** Method name of the port that was called (e.g. `request`, `post`) and its arguments. */
  method: string;
  args: unknown[];
}

export interface FakeResponse {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
}

export interface FakeRun {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface FakePort<T> {
  client: T;
  calls(): FakeCall[];
}

const LIFECYCLE = new Set(["dispose", "start", "then"]);

function logging<T extends object>(target: T): FakePort<T> {
  const calls: FakeCall[] = [];
  const client = new Proxy(target, {
    get(obj, prop) {
      const value = Reflect.get(obj, prop, obj);
      if (typeof value !== "function") return value;
      const name = String(prop);
      if (LIFECYCLE.has(name)) return value.bind(obj);
      return (...args: unknown[]) => {
        calls.push({ method: name, args });
        return value.apply(obj, args);
      };
    },
  });
  return { client: client as T, calls: () => calls.slice() };
}

/** `ApiClientFactory.create("fake", { handler })`: `handler(call, index)` answers each call. */
export async function fakeApi(handler: (call: FakeCall, index: number) => FakeResponse | Promise<FakeResponse>): Promise<FakePort<Any>> {
  const factory = await apiClientFactory();
  return logging(factory.create("fake", { handler }));
}

/** A C1-CON-12 error body for a fake response. */
export const errorBody = (code: string, requestId = "r_01JD0000000000000000000000E1"): unknown => ({
  error: { code, message: `${code} (fake)`, request_id: requestId },
});

/** `CommandRunnerFactory.create("fake", { handler })`: the handler answers each acceptance-command run. */
export async function fakeRunner(handler: (run: { argv: string[]; cwd?: string }, index: number) => FakeRun | Promise<FakeRun>): Promise<FakePort<Any>> {
  const factory = await commandRunnerFactory();
  return logging(factory.create("fake", { handler }));
}

/** A fake runner whose tests fail: combined output `output` and exit code 1. */
export const failingRun = (output: string): FakeRun => ({ exitCode: 1, stdout: output, stderr: "" });

/** Every string value found under a key matching /idempotency/i in a call's arguments. */
export function idempotencyKeys(call: FakeCall): string[] {
  const out: string[] = [];
  const visit = (value: unknown, depth: number): void => {
    if (depth > 6 || value === null || typeof value !== "object") return;
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (/idempotency/i.test(key) && typeof item === "string") out.push(item);
      else visit(item, depth + 1);
    }
  };
  for (const arg of call.args) {
    if (typeof arg === "string" && /^[A-Za-z0-9._:-]{8,128}$/.test(arg) && /^lci-|^kill-/.test(arg)) out.push(arg);
    visit(arg, 0);
  }
  return out;
}
