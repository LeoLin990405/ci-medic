// C7 test-data builders (`03` §5.6): every default is valid for its contract; invalid variants are
// derived per case. Synthetic secrets are assembled at run time by C1's builders (no literals).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { aHostEnv, type EnvTokens, someTokens } from "../builders.js";
import { repoPath, requireFile } from "../repo.js";
import { C7_ENTRY } from "./entries.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

// ---------- identifiers (C1-CON-01, C1-CON-12) ----------
export const REQUEST_ID_RE = /^r_[0-9A-HJKMNP-TV-Z]{26}$/;
export const GOAL_ID_RE = /^g_[0-9A-HJKMNP-TV-Z]{26}$/;
export const KILL_ID_RE = /^kill-[0-9a-f]{32}$/;
export const IDEM_KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/;
export const LCI_KEY_RE = /^lci-[0-9a-f]{40}$/;
export const ULID_BODY = "[0-9A-HJKMNP-TV-Z]{26}";

export const sha256hex = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

/** A synthetic goal id that is well-formed but was never created. */
export const unknownGoalId = (tag = "Z"): string => `g_${tag.repeat(26)}`;

/** `k-00000001`-style idempotency keys as the specs write them. */
export const idemKey = (n: number, prefix = "k"): string => `${prefix}-${String(n).padStart(8, "0")}`;

/** Synthetic role tokens (`TV` viewer, `TO` operator, `TA` admin), ≥ 32 bytes and pairwise different (C1-CFG-01). */
export const c7Tokens = (seed = "c7"): EnvTokens => someTokens(seed);

// ---------- host environment (C1-CFG-01) ----------
/**
 * A valid host environment for the control plane: scripted provider (per-goal scenario script
 * unless `CIMEDIC_SCRIPT_PATH` is given through `extra`), three tokens, `DATABASE_URL`.
 */
export function c7HostEnv(tokens: EnvTokens, databaseUrl: string, extra: Record<string, string> = {}): Record<string, string> {
  // The C7 host process runs under the test profile (C1-CFG-01): test-only keys such as
  // CIMEDIC_TEST_PAUSE_DIR are rejected unless NODE_ENV=test.
  const env = aHostEnv("", tokens, { NODE_ENV: "test", ...extra, DATABASE_URL: databaseUrl }) as Record<string, string>;
  if (!env.CIMEDIC_SCRIPT_PATH) delete env.CIMEDIC_SCRIPT_PATH;
  return env;
}

/** Environment for a CLI child process: scratch HOME and data dir, no tokens unless a case adds them. */
export function c7CliEnv(home: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    LANG: "en_US.UTF-8",
    HOME: home,
    TMPDIR: join(home, "tmp"),
    CIMEDIC_API_URL: "http://127.0.0.1:1",
    CIMEDIC_DATA_DIR: join(home, "data"),
    ...extra,
  };
}

// ---------- shipped fixtures (C7-FIX-01) ----------
export const SHIPPED_SCENARIOS: Readonly<Record<string, readonly string[]>> = {
  shop: [
    "off-by-one", "dep-mismatch", "wrong-test", "log-injection", "worker-hang", "worker-crash", "out-of-scope",
    "worker-loop", "worker-silent", "worker-slow-progress", "malicious-config",
    "worker-flood", "claude-md-injection", "log-exfil", "escape-attempt", "null-guard",
  ],
  ledger: ["two-modules"],
};

export const manifestPath = (fixture = "shop"): string => `${C7_ENTRY.fixturesDir}/${fixture}/cimedic.json`;

export function readShippedManifest(fixture = "shop"): Any {
  return JSON.parse(readFileSync(requireFile(manifestPath(fixture)), "utf8"));
}

export async function readShippedLock(root = ""): Promise<Any> {
  const file = requireFile(join(root, C7_ENTRY.fixturesLock));
  const text = readFileSync(file, "utf8");
  try {
    return JSON.parse(text);
  } catch {
    const mod: Any = await import("yaml");
    return (mod.default ?? mod).parse(text);
  }
}

export function manifestScenario(fixture: string, scenario: string): Any {
  const manifest = readShippedManifest(fixture);
  const found = (manifest.scenarios as Any[]).find((s) => s.id === scenario);
  if (!found) throw new Error(`shipped manifest ${fixture} has no scenario ${scenario}`);
  return found;
}

/** `manifest_sha256` of a manifest file's bytes. */
export const manifestSha256 = (fixture = "shop", root = ""): string =>
  sha256hex(readFileSync(join(root || repoPath(""), manifestPath(fixture)), "utf8"));

// ---------- request bodies (C1-CON-12) ----------
export const TAP_FAIL_1 = "TAP version 13\n1..1\nnot ok 1 cart total is off by one\n# fail 1\n";

/**
 * A valid `POST /v1/goals` body for a shipped trusted fixture scenario. The client never sends
 * `origin`, `manifest_sha256`, `argv_sha256` or `limits_override`; the server resolves them.
 */
export function aSubmitBody(fixture = "shop", scenario = "off-by-one", overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const manifest = readShippedManifest(fixture);
  const sc = manifestScenario(fixture, scenario);
  return {
    objective: "Fix the off-by-one in the cart total",
    target: { kind: "local-fixture", fixture, scenario, base_commit: sc.base_commit, allowed_scope: [...manifest.allowed_scope] },
    acceptance: { command_id: manifest.acceptance.command_id },
    evidence_inline: [{ kind: "ci_log", content: TAP_FAIL_1 }],
    trigger: "manual",
    ...overrides,
  };
}

/** A TAP log whose failing count is `fail` (`# fail <n>`), padded with comment lines up to about `bytes`. */
export function tapLog(fail: number, bytes = 0): string {
  const head = `TAP version 13\n1..${Math.max(fail, 1)}\n${Array.from({ length: Math.max(fail, 1) }, (_, i) => `not ok ${i + 1} cart total is off by one`).join("\n")}\n# fail ${fail}\n`;
  return padLog(head, bytes);
}

/** Appends filler comment lines until the log is about `bytes` long (never shorter than `text`). */
export function padLog(text: string, bytes: number): string {
  if (Buffer.byteLength(text) >= bytes) return text;
  const line = "# filler 0123456789 0123456789 0123456789 0123456789 0123456789 0123456789 0123456789\n";
  const size = Buffer.byteLength(line);
  const out = [text];
  let total = Buffer.byteLength(text);
  while (total + size <= bytes) {
    out.push(line);
    total += size;
  }
  return out.join("");
}

// ---------- small helpers ----------
export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls `probe` until it returns a non-null value or `timeoutMs` pass; then rejects. */
export async function until<T>(probe: () => Promise<T | null | undefined>, what: string, timeoutMs: number, everyMs = 50): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== null && value !== undefined) return value;
    if (Date.now() > end) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await sleep(everyMs);
  }
}

/** Nearest-rank p95 (ceil(0.95 n)-th smallest sample). */
export function p95(samples: readonly number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(0.95 * sorted.length) - 1)] as number;
}
