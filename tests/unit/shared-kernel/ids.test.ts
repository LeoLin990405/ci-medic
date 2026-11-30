// D3: ID value objects must match C1-CON-01 (INV-C1-1).
import { expect, it } from "vitest";
import { CROCKFORD } from "../../helpers/builders.js";
import { importOrFail } from "../../helpers/importOrFail.js";

const PREFIX: Record<string, string> = {
  goal_id: "g_",
  task_id: "t_",
  event_id: "e_",
  outbox_id: "o_",
  request_id: "r_",
  turn_id: "turn_",
};
const KINDS = Object.keys(PREFIX);
const EXPORTS: Record<string, string> = {
  goal_id: "GoalId",
  task_id: "TaskId",
  event_id: "EventId",
  outbox_id: "OutboxId",
  request_id: "RequestId",
  turn_id: "TurnId",
  kill_id: "KillId",
};

const COMBINED = /^(g|t|e|o|r|turn)_[0-9A-HJKMNP-TV-Z]{26}$/;
const KILL = /^kill-[0-9a-f]{32}$/;

type IdParser = { parse(input: unknown): { toString(): string } };

function randomBody(seed: number): string {
  let s = seed;
  let out = "";
  for (let i = 0; i < 26; i++) {
    s = (s * 48271) % 2147483647;
    out += CROCKFORD[s % 32];
  }
  return out;
}

async function parser(kind: string): Promise<IdParser> {
  return importOrFail<IdParser>("src/shared-kernel/index.ts", EXPORTS[kind] ?? kind);
}

function errorText(error: unknown): string {
  const err = error as { name?: string; code?: string; reason?: string; message?: string };
  return `${err.name ?? ""} ${err.code ?? ""} ${err.reason ?? ""} ${err.message ?? ""}`;
}

async function accept(kind: string, value: string): Promise<string> {
  const id = (await parser(kind)).parse(value);
  return String(id);
}

async function reject(kind: string, value: unknown): Promise<string> {
  try {
    (await parser(kind)).parse(value);
    return "(no error)";
  } catch (error) {
    return errorText(error);
  }
}

it("accepts the C1-CON-01 valid bodies for every prefix and kill_id", async () => {
  for (const kind of KINDS) {
    const p = PREFIX[kind] ?? "";
    for (const value of [`${p}${"0".repeat(26)}`, `${p}${"Z".repeat(26)}`, `${p}${randomBody(kind.length * 7919)}`]) {
      expect(await accept(kind, value), value).toBe(value);
    }
  }
  const kill = `kill-${"0123456789abcdef".repeat(2)}`;
  expect(await accept("kill_id", kill)).toBe(kill);
});

it("rejects a lowercase Crockford body and uppercase kill hex", async () => {
  for (const kind of KINDS) {
    const value = `${PREFIX[kind] ?? ""}${randomBody(11).toLowerCase()}`;
    expect(await reject(kind, value), value).toContain("InvalidValue");
  }
  expect(await reject("kill_id", `kill-${"ABCDEF0123456789".repeat(2)}`)).toContain("InvalidValue");
});

it("rejects bodies of length 25 and 27", async () => {
  for (const kind of KINDS) {
    const p = PREFIX[kind] ?? "";
    expect(await reject(kind, `${p}${"0".repeat(25)}`)).toContain("InvalidValue");
    expect(await reject(kind, `${p}${"0".repeat(27)}`)).toContain("InvalidValue");
  }
  expect(await reject("kill_id", `kill-${"a".repeat(31)}`)).toContain("InvalidValue");
  expect(await reject("kill_id", `kill-${"a".repeat(33)}`)).toContain("InvalidValue");
});

it("rejects Crockford letters I, L, O and U", async () => {
  for (const kind of KINDS) {
    for (const ch of ["I", "L", "O", "U"]) {
      expect(await reject(kind, `${PREFIX[kind] ?? ""}${"0".repeat(25)}${ch}`)).toContain("InvalidValue");
    }
  }
});

it("rejects a value whose prefix belongs to another kind", async () => {
  const body = "0".repeat(26);
  expect(await reject("task_id", `g_${body}`)).toContain("InvalidValue");
  for (const kind of KINDS) {
    const others = Object.entries(PREFIX).filter(([name]) => name !== kind).map(([, p]) => `${p}${body}`);
    for (const value of others) expect(await reject(kind, value), `${kind} ${value}`).toContain("InvalidValue");
  }
});

it("rejects empty, blank, null and non-strings", async () => {
  for (const kind of [...KINDS, "kill_id"]) {
    for (const value of ["", "  ", null, 1]) {
      expect(await reject(kind, value), `${kind} ${JSON.stringify(value)}`).toContain("InvalidValue");
    }
  }
});

it("INV-C1-1: every accepted id string matches C1-CON-01", async () => {
  for (const kind of KINDS) {
    const p = PREFIX[kind] ?? "";
    for (const value of [`${p}${"0".repeat(26)}`, `${p}${"Z".repeat(26)}`, `${p}${randomBody(3)}`]) {
      const text = await accept(kind, value);
      expect(text).toBe(value);
      expect(COMBINED.test(text), text).toBe(true);
      expect(KILL.test(text)).toBe(false);
    }
  }
  const kill = `kill-${"ab".repeat(16)}`;
  const text = await accept("kill_id", kill);
  expect(text).toBe(kill);
  expect(KILL.test(text)).toBe(true);
  expect(COMBINED.test(text)).toBe(false);
});
