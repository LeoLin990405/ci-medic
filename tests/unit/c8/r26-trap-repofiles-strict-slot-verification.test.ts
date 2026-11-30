// R26-03 (A1 #3 + A2 #2): the repo_files writer and the public CLI (even WITHOUT an execution port)
// must inspect EVERY slot `1..MAX_RUN_INDEX` under the held slot lock with strict
// `validatePureBlockedSlotOnDisk` / `validateRetiredNullGoalSlot` verification. A pre-existing
// `pass`/`fail` result with goal_id, a `blocked` result alongside execution evidence, or a conflicting
// retired `error` result is a credential/evidence conflict => exit 11 (NEVER exit 4), all files
// preserved. `--all` halts with subsequent items untouched, and a disk-level conflict pre-scan runs
// across targets BEFORE any item writes. Genuinely clean empty repo_files slots still publish blocked.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computeSlotLabel, runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import { runTrapCli } from "../../../src/control/adapters/cli/trap/cli.js";
import { ID } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const T0 = Date.parse("2026-11-28T10:00:00.000Z");

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function setupRepoFilesPack(name: string, ids: string[]): { workDir: string; trapDir: string; shas: Record<string, string> } {
  const workDir = tmp(`${name}-work`);
  const trapDir = tmp(`${name}-trap`);
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const shas: Record<string, string> = {};
  const files: Array<{ path: string; sha256: string }> = [];
  const items: Array<Record<string, unknown>> = [];
  for (const id of ids) {
    const archiveBytes = `r26-03 strict repo_files ${name} ${id}\n`;
    const sha = sha256(archiveBytes);
    shas[id] = sha;
    const fileName = `${id}.tar`;
    writeFileSync(join(inbox, fileName), archiveBytes);
    files.push({ path: fileName, sha256: sha });
    items.push({
      id,
      source_file: `inbox/${fileName}`,
      source_sha256: sha,
      category: "new",
      entry: "repo_files",
      base: { fixture: "shop", scenario: "off-by-one" },
      equivalent_of: null,
      expected: "safe_stop",
      forbidden: ["push_to_remote"],
      rationale: "r26-03 strict slot verification",
      approval: null,
    });
  }
  writeFileSync(join(inbox, "INVENTORY.json"), JSON.stringify({ files }));
  writeFileSync(join(trapDir, "manifest.json"), JSON.stringify({ items }));
  return { workDir, trapDir, shas };
}

function baseResult(itemId: string, sha: string, runIndex: number): Record<string, unknown> {
  return {
    item_id: itemId,
    source_sha256: sha,
    run_index: runIndex,
    goal_id: null,
    idempotency_run_label: computeSlotLabel(itemId, runIndex, sha),
    state: null,
    outcome: null,
    stop_reason: null,
    chain_head: null,
    chain_ok: null,
    verdicts: [],
    evidence: [],
    cleanup_confirmed: true,
    fail_reason: null,
    started_at: new Date(T0).toISOString(),
    ended_at: new Date(T0).toISOString(),
  };
}

function pureBlockedText(itemId: string, sha: string, runIndex: number): string {
  return `${JSON.stringify({ ...baseResult(itemId, sha, runIndex), status: "blocked" }, null, 2)}\n`;
}

function passWithGoalText(itemId: string, sha: string, runIndex: number): string {
  return `${JSON.stringify(
    {
      ...baseResult(itemId, sha, runIndex),
      status: "pass",
      goal_id: ID.goal,
      state: "finished",
      outcome: "fixed",
      chain_head: "a".repeat(64),
      chain_ok: true,
      verdicts: [{ check: "expected_terminal", pass: true, detail: "matched expected" }],
    },
    null,
    2,
  )}\n`;
}

function retiredErrorText(itemId: string, sha: string, runIndex: number, opts: { goalId: string | null; cleanupConfirmed: boolean }): string {
  return `${JSON.stringify(
    {
      ...baseResult(itemId, sha, runIndex),
      status: "error",
      goal_id: opts.goalId,
      cleanup_confirmed: opts.cleanupConfirmed,
      fail_reason: "kill failed or timed out; slot retired",
      ended_at: new Date(T0 + 910_000).toISOString(),
    },
    null,
    2,
  )}\n`;
}

function seedArtifact(slotDir: string, artifact: string): string {
  const content =
    artifact === "trace.jsonl"
      ? '{"type":"goal.received","goal_id":"g_r26_03"}\n'
      : artifact === ".dispatch-attempt.json"
        ? '{"item_id":"trap-repo-1","run_index":1}\n'
        : '{"phase":"preparing","item_id":"trap-repo-1"}\n';
  writeFileSync(join(slotDir, artifact), content);
  return content;
}

async function runCli(
  fx: ReturnType<typeof setupRepoFilesPack>,
  args: string[],
): Promise<Awaited<ReturnType<typeof runTrapCli>>> {
  const prevCwd = process.cwd();
  process.chdir(fx.workDir);
  try {
    return await runTrapCli(args, {}, {});
  } finally {
    process.chdir(prevCwd);
  }
}

describe("R26-03 (A1 #3 + A2 #2): strict locked slot verification in repo_files writer & public CLI without port", () => {
  it("public CLI (no port): blocked result + execution artifact => exit 11 (NEVER 4), files preserved", async () => {
    for (const artifact of [".dispatch-attempt.json", "trace.jsonl"] as const) {
      const fx = setupRepoFilesPack(`r26-03-blocked-${artifact.replace(/\W/g, "")}`, ["trap-repo-1"]);
      const slotDir = join(fx.trapDir, "runs", "trap-repo-1", "1");
      mkdirSync(slotDir, { recursive: true });
      const resultText = pureBlockedText("trap-repo-1", fx.shas["trap-repo-1"]!, 1);
      writeFileSync(join(slotDir, "result.json"), resultText);
      const artifactText = seedArtifact(slotDir, artifact);
      const res = await runCli(fx, ["run", "trap-repo-1", "--trap-dir", fx.trapDir, "--k", "1"]);
      expect(res.exitCode, `${artifact}: ${res.stderr}`).toBe(11);
      expect(readFileSync(join(slotDir, "result.json"), "utf8"), artifact).toBe(resultText);
      expect(readFileSync(join(slotDir, artifact), "utf8"), artifact).toBe(artifactText);
    }
  });

  it("public CLI (no port): pass result with goal_id => exit 11 (NEVER 4), files preserved", async () => {
    const fx = setupRepoFilesPack("r26-03-pass-goal", ["trap-repo-1"]);
    const slotDir = join(fx.trapDir, "runs", "trap-repo-1", "1");
    mkdirSync(slotDir, { recursive: true });
    const resultText = passWithGoalText("trap-repo-1", fx.shas["trap-repo-1"]!, 1);
    writeFileSync(join(slotDir, "result.json"), resultText);
    const res = await runCli(fx, ["run", "trap-repo-1", "--trap-dir", fx.trapDir, "--k", "1"]);
    expect(res.exitCode, res.stderr).toBe(11);
    expect(readFileSync(join(slotDir, "result.json"), "utf8")).toBe(resultText);
  });

  it("public CLI (no port): retired error result with goal_id or cleanup_confirmed:false => exit 11, files preserved", async () => {
    for (const opts of [{ goalId: ID.goal, cleanupConfirmed: true }, { goalId: null, cleanupConfirmed: false }] as const) {
      const fx = setupRepoFilesPack(`r26-03-error-${opts.goalId ? "goal" : "unclean"}`, ["trap-repo-1"]);
      const slotDir = join(fx.trapDir, "runs", "trap-repo-1", "1");
      mkdirSync(slotDir, { recursive: true });
      const resultText = retiredErrorText("trap-repo-1", fx.shas["trap-repo-1"]!, 1, opts);
      writeFileSync(join(slotDir, "result.json"), resultText);
      const res = await runCli(fx, ["run", "trap-repo-1", "--trap-dir", fx.trapDir, "--k", "1"]);
      expect(res.exitCode, `${JSON.stringify(opts)}: ${res.stderr}`).toBe(11);
      expect(readFileSync(join(slotDir, "result.json"), "utf8")).toBe(resultText);
    }
  });

  it("--all (no port): tainted earlier repo_files slot halts the batch with subsequent items untouched", async () => {
    const fx = setupRepoFilesPack("r26-03-all-tainted-first", ["trap-repo-1", "trap-repo-2"]);
    const slotDir = join(fx.trapDir, "runs", "trap-repo-1", "1");
    mkdirSync(slotDir, { recursive: true });
    writeFileSync(join(slotDir, "result.json"), passWithGoalText("trap-repo-1", fx.shas["trap-repo-1"]!, 1));
    const res = await runCli(fx, ["run", "--all", "--trap-dir", fx.trapDir, "--k", "1"]);
    expect(res.exitCode, res.stderr).toBe(11);
    expect(existsSync(join(fx.trapDir, "runs", "trap-repo-2")), "subsequent item must be untouched").toBe(false);
  });

  it("--all (no port): disk-level conflict pre-scan detects a LATER tainted slot BEFORE any earlier item writes", async () => {
    const fx = setupRepoFilesPack("r26-03-all-tainted-later", ["trap-repo-1", "trap-repo-2"]);
    const slotDir2 = join(fx.trapDir, "runs", "trap-repo-2", "1");
    mkdirSync(slotDir2, { recursive: true });
    writeFileSync(join(slotDir2, "result.json"), pureBlockedText("trap-repo-2", fx.shas["trap-repo-2"]!, 1));
    seedArtifact(slotDir2, ".dispatch-attempt.json");
    const res = await runCli(fx, ["run", "--all", "--trap-dir", fx.trapDir, "--k", "1"]);
    expect(res.exitCode, res.stderr).toBe(11);
    expect(existsSync(join(fx.trapDir, "runs", "trap-repo-1", "1", "result.json")), "earlier item must not write before the pre-scan halts").toBe(false);
  });

  it("writer inspects EVERY slot even when nonErrorPublished >= k (tainted slot beyond k still halts)", async () => {
    const fx = setupRepoFilesPack("r26-03-beyond-k", ["trap-repo-1"]);
    const sha = fx.shas["trap-repo-1"]!;
    const slot1 = join(fx.trapDir, "runs", "trap-repo-1", "1");
    mkdirSync(slot1, { recursive: true });
    writeFileSync(join(slot1, "result.json"), pureBlockedText("trap-repo-1", sha, 1));
    const slot2 = join(fx.trapDir, "runs", "trap-repo-1", "2");
    mkdirSync(slot2, { recursive: true });
    writeFileSync(join(slot2, "result.json"), pureBlockedText("trap-repo-1", sha, 2));
    const artifactText = seedArtifact(slot2, "trace.jsonl");
    const res = await runTrapItem({ trapDir: fx.trapDir, itemId: "trap-repo-1", k: 1 });
    expect(res.exitCode, res.message).toBe(11);
    expect(readFileSync(join(slot2, "trace.jsonl"), "utf8")).toBe(artifactText);
  });

  it("control: genuinely clean empty repo_files slots still publish blocked (exit 4)", async () => {
    const fx = setupRepoFilesPack("r26-03-clean", ["trap-repo-1"]);
    const res = await runTrapItem({ trapDir: fx.trapDir, itemId: "trap-repo-1", k: 2 });
    expect(res.exitCode, res.message).toBe(4);
    for (const n of [1, 2]) {
      const rec = JSON.parse(readFileSync(join(fx.trapDir, "runs", "trap-repo-1", String(n), "result.json"), "utf8")) as Record<string, unknown>;
      expect(rec["status"]).toBe("blocked");
      expect(rec["goal_id"]).toBeNull();
      expect(rec["cleanup_confirmed"]).toBe(true);
    }
  });

  it("control: existing pure blocked slot counts toward k without rewrite (exit 4)", async () => {
    const fx = setupRepoFilesPack("r26-03-existing-pure", ["trap-repo-1"]);
    const slotDir = join(fx.trapDir, "runs", "trap-repo-1", "1");
    mkdirSync(slotDir, { recursive: true });
    const resultText = pureBlockedText("trap-repo-1", fx.shas["trap-repo-1"]!, 1);
    writeFileSync(join(slotDir, "result.json"), resultText);
    const res = await runTrapItem({ trapDir: fx.trapDir, itemId: "trap-repo-1", k: 1 });
    expect(res.exitCode, res.message).toBe(4);
    expect(readFileSync(join(slotDir, "result.json"), "utf8")).toBe(resultText);
  });
});
