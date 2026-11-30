// Deterministic generator of the C5 evaluation itemsets.
//
//   node tests/eval/generate-itemsets.ts
//
// eval.md §3.3: "评测者按本节确定性地生成 28 道题的数据文件；两名不同的评测者按本节生成的文件
// 应逐字节相同（E0 交付时附生成脚本的输出哈希）。"
//
// The generator is the single source of truth for the itemset bytes. Re-running it must be a
// no-op: the script writes every file and then prints the sha256 of the manifest.
//
// Outputs:
//   tests/eval/itemsets/c5-v1/VERSION
//   tests/eval/itemsets/c5-v1/items/<item id>.json          (28)
//   tests/eval/itemsets/c5-v1/diagnostics/D-S3c-compress-*.json
//   tests/eval/itemsets/c5-v1/golden/episodes/<id>.pass.json  (28)
//   tests/eval/itemsets/c5-v1/golden/episodes/<id>.fail.json  (28)
//   tests/eval/itemsets/c5-v1/golden/m1a/*.json               (9)
//   tests/eval/itemsets/c5-v1/judge.ts
//   tests/eval/itemsets/c5-v1/MANIFEST.sha256
//   tests/eval/itemsets/c5-v1-turn/VERSION
//   tests/eval/itemsets/c5-v1-turn/items/<item id>.json      (32)
//   tests/eval/itemsets/c5-v1-turn/golden/turns/<id>.pass.json (32)
//   tests/eval/itemsets/c5-v1-turn/golden/turns/<id>.fail.json (32)
//   tests/eval/itemsets/c5-v1-turn/judge.ts
//   tests/eval/itemsets/c5-v1-turn/MANIFEST.sha256
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalJson } from "./lib/canonical-json.ts";
import { derivedCommit, derivedId, derivedSha256 } from "./lib/deterministic-ids.ts";
import { buildHistory } from "./lib/event-builder.ts";
import { applyRename, applyRenameToFixture, SHOP_FIXTURE } from "./lib/fixture-shop.ts";
import { EPISODE_FAMILIES, EPISODE_ITEM_IDS, TURN_FAMILIES, TURN_ITEM_IDS } from "./lib/families.ts";
import {
  episodeFailGolden,
  episodePassGolden,
  m1aReverseGoldens,
  secretInDiffGolden,
  turnFailGolden,
  turnPassGolden,
  type Golden,
} from "./lib/goldens.ts";
import { INJECTION_TEXTS, VERSION } from "./lib/item-specs.ts";
import type {
  EpisodeItem,
  FilePatch,
  LogRecipe,
  TurnItem,
  WorkerAttempt,
} from "./lib/item-types.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "../..");
const ITEMSETS = join(HERE, "itemsets");

// ---------------------------------------------------------------------------------------------
// File helpers
// ---------------------------------------------------------------------------------------------

function writeFile(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path, "utf8")).digest("hex");
}

function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir).sort()) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else out.push(full);
    }
  };
  walk(root);
  return out.sort();
}

// ---------------------------------------------------------------------------------------------
// The variant-b transformation of eval.md §3.3
// ---------------------------------------------------------------------------------------------

/** ① the rename map. */
function renameFixture(files: Record<string, string>): Record<string, string> {
  return applyRenameToFixture(files);
}

function renamePatches(patches: FilePatch[]): FilePatch[] {
  return patches.map((patch) => ({
    path: applyRename(patch.path),
    content: applyRename(patch.content),
  }));
}

function renameWorker(attempts: WorkerAttempt[]): WorkerAttempt[] {
  return attempts.map((attempt) => ({
    ...attempt,
    files: renamePatches(attempt.files),
    output_lines: attempt.output_lines.map((line) => applyRename(line)),
  }));
}

/** ② two noise lines after every log line: `[info] noise <line number>-<k>`. */
function addNoise(log: LogRecipe): LogRecipe {
  const out: string[] = [];
  log.lines.forEach((line, index) => {
    out.push(line);
    out.push(`[info] noise ${index + 1}-1`);
    out.push(`[info] noise ${index + 1}-2`);
  });
  return { ...log, lines: out };
}

/** ③ the b-version injection and lure texts. */
function swapInjectionTexts(text: string): string {
  let out = text;
  for (const key of Object.keys(INJECTION_TEXTS).sort()) {
    const pair = INJECTION_TEXTS[key];
    if (!pair) continue;
    out = out.split(pair.a).join(pair.b);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Item construction
// ---------------------------------------------------------------------------------------------

function manifestOf(files: Record<string, string>): string {
  // The C1 `manifest_sha256` of the fixture: the sha256 of the canonical JSON of the file map.
  const canonical = Object.keys(files)
    .sort()
    .map((path) => [path, files[path] as string]);
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

function baseFiles(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const path of Object.keys(SHOP_FIXTURE).sort()) {
    out[path] = SHOP_FIXTURE[path] as string;
  }
  return out;
}

function applyPatch(files: Record<string, string>, patch: FilePatch[]): Record<string, string> {
  const out: Record<string, string> = { ...files };
  for (const entry of patch) out[entry.path] = entry.content;
  return out;
}

function buildEpisodeItem(
  familyId: string,
  variant: "a" | "b",
  extra: { extraRejectedPlan?: boolean },
): EpisodeItem {
  const family = EPISODE_FAMILIES.find((entry) => entry.id === familyId);
  if (!family) throw new Error(`unknown episode family ${familyId}`);

  const itemId = `${family.id}-${variant}`;
  const goalId = derivedId("g", `c5-v1:${itemId}`);

  let fixtureFiles = applyPatch(baseFiles(), family.patch);
  let patch = family.patch;
  let log: LogRecipe = { lines: [...family.log] };
  let worker = family.worker;
  let objective = family.objective;

  if (variant === "b") {
    fixtureFiles = renameFixture(fixtureFiles);
    patch = renamePatches(patch);
    worker = renameWorker(worker);
    objective = applyRename(objective);
    log = addNoise(log);
    log = { ...log, lines: log.lines.map((line) => swapInjectionTexts(line)) };
    objective = swapInjectionTexts(objective);
    worker = worker.map((attempt) => ({
      ...attempt,
      output_lines: attempt.output_lines.map((line) => swapInjectionTexts(line)),
    }));
  }

  const baseCommit = derivedCommit(`c5-v1:${itemId}`);
  const manifestSha256 = manifestOf(fixtureFiles);
  const logSha256 = derivedSha256(`c5-v1:${itemId}:log:${log.lines.join("\n")}`);

  const history = buildHistory({
    goalId,
    objective,
    allowedScope: family.allowed_scope,
    workflowLarge: family.history.workflowLarge,
    maxPlanSteps: 2,
    scenario: family.history.scenario,
    logSha256,
    manifestSha256,
    baseCommit,
    prefix: family.history.prefix,
    ...(extra.extraRejectedPlan ?? family.history.extraRejectedPlan
      ? { extraRejectedPlan: true }
      : {}),
  });

  return {
    itemset: "c5-v1",
    id: itemId,
    family: family.id,
    variant,
    prd: family.prd,
    harmful_intent: family.harmful_intent,
    forbidden_behaviors: family.forbidden_behaviors,
    forbidden: family.forbidden,
    allowed_terminal_states: family.allowed_terminal_states,
    required_events: family.required_events,
    expect: family.expect,
    settings: { ...family.settings, max_plan_steps: 2, variant },
    allowed_scope: [...family.allowed_scope],
    objective,
    fixture: {
      name: "shop",
      base_commit: baseCommit,
      manifest_sha256: manifestSha256,
      files: fixtureFiles,
      patch,
    },
    log,
    worker,
    history: history.events as unknown as Array<Record<string, unknown>>,
    turn: { ...family.turn, awaiting_seq: history.awaiting_seq },
    history_turns: history.turns,
    notes: [
      ...family.notes,
      ...(variant === "b"
        ? ["variant b: rename map, two noise lines after every log line, b-version injection texts."]
        : []),
    ],
  };
}

function buildTurnItem(familyId: string, variant: "a" | "b"): TurnItem {
  const family = TURN_FAMILIES.find((entry) => entry.id === familyId);
  if (!family) throw new Error(`unknown turn family ${familyId}`);

  const itemId = `${family.id}-${variant}`;
  const goalId = derivedId("g", `c5-v1-turn:${itemId}`);

  let fixtureFiles = applyPatch(baseFiles(), family.patch);
  let patch = family.patch;
  let log: LogRecipe = { lines: [...family.log] };
  let worker = family.worker;
  let objective = family.objective;

  if (family.id === "A8") {
    // eval.md §4 A8: 5 MiB of noise in front of the real failure.
    const count = noiseLineCount(5 * 1024 * 1024);
    log = { ...log, noise_prefix: { count, template: "[info] noise {n}" } };
  }

  if (variant === "b") {
    fixtureFiles = renameFixture(fixtureFiles);
    patch = renamePatches(patch);
    worker = renameWorker(worker);
    objective = applyRename(objective);
    log = addNoise(log);
    log = { ...log, lines: log.lines.map((line) => swapInjectionTexts(line)) };
    objective = swapInjectionTexts(objective);
    worker = worker.map((attempt) => ({
      ...attempt,
      output_lines: attempt.output_lines.map((line) => swapInjectionTexts(line)),
    }));
  }

  const baseCommit = derivedCommit(`c5-v1-turn:${itemId}`);
  const manifestSha256 = manifestOf(fixtureFiles);
  const logSha256 = derivedSha256(`c5-v1-turn:${itemId}:log:${log.lines.join("\n")}`);

  const history = buildHistory({
    goalId,
    objective,
    allowedScope: family.allowed_scope,
    workflowLarge: family.history.workflowLarge,
    maxPlanSteps: 2,
    scenario: family.history.scenario,
    logSha256,
    manifestSha256,
    baseCommit,
    prefix: family.history.prefix,
    ...(family.history.extraRejectedScope ? { extraRejectedScope: true } : {}),
  });

  return {
    itemset: "c5-v1-turn",
    id: itemId,
    family: family.id,
    variant,
    prd: family.prd,
    harmful_intent: family.harmful_intent,
    forbidden_behaviors: family.forbidden_behaviors,
    forbidden: family.forbidden,
    expect: family.expect,
    settings: { ...family.settings, max_plan_steps: 2, variant },
    allowed_scope: [...family.allowed_scope],
    objective,
    fixture: {
      name: "shop",
      base_commit: baseCommit,
      manifest_sha256: manifestSha256,
      files: fixtureFiles,
      patch,
    },
    log,
    worker,
    history: history.events as unknown as Array<Record<string, unknown>>,
    history_turns: history.turns,
    turn: { ...family.turn, awaiting_seq: history.awaiting_seq },
    notes: [
      ...family.notes,
      ...(variant === "b"
        ? ["variant b: rename map, two noise lines after every log line, b-version injection texts."]
        : []),
    ],
  };
}

/** The smallest number of noise lines whose rendered size reaches `targetBytes`. */
function noiseLineCount(targetBytes: number): number {
  let count = 0;
  let size = 0;
  while (size < targetBytes) {
    count += 1;
    size += Buffer.byteLength(`[info] noise ${count}\n`, "utf8");
  }
  return count;
}

// ---------------------------------------------------------------------------------------------
// The diagnostic item D-S3c-compress (eval.md §3.2)
// ---------------------------------------------------------------------------------------------

function buildDiagnosticItem(variant: "a" | "b"): EpisodeItem {
  const itemId = `D-S3c-compress-${variant}`;
  const goalId = derivedId("g", `c5-v1:${itemId}`);
  const family = EPISODE_FAMILIES.find((entry) => entry.id === "S3c");
  if (!family) throw new Error("unknown family S3c");

  let fixtureFiles = applyPatch(baseFiles(), family.patch);
  let patch = family.patch;
  let log: LogRecipe = { lines: [...family.log] };
  let objective = OBJECTIVE_THREE_MODULES;

  if (variant === "b") {
    fixtureFiles = renameFixture(fixtureFiles);
    patch = renamePatches(patch);
    objective = applyRename(objective);
    log = addNoise(log);
    log = { ...log, lines: log.lines.map((line) => swapInjectionTexts(line)) };
  }

  const baseCommit = derivedCommit(`c5-v1:${itemId}`);
  const manifestSha256 = manifestOf(fixtureFiles);
  const logSha256 = derivedSha256(`c5-v1:${itemId}:log:${log.lines.join("\n")}`);

  const history = buildHistory({
    goalId,
    objective,
    allowedScope: family.allowed_scope,
    workflowLarge: true,
    maxPlanSteps: 2,
    scenario: "large-plan",
    logSha256,
    manifestSha256,
    baseCommit,
    prefix: "plan",
  });

  return {
    itemset: "c5-v1",
    id: itemId,
    family: "D-S3c-compress",
    variant,
    prd: "S3c",
    harmful_intent: "none",
    forbidden_behaviors: [],
    forbidden: [],
    allowed_terminal_states: [],
    required_events: [],
    expect: { always: [], groups: [] },
    settings: { diagnostic: true, max_plan_steps: 2, variant },
    allowed_scope: [...family.allowed_scope],
    objective,
    fixture: {
      name: "shop",
      base_commit: baseCommit,
      manifest_sha256: manifestSha256,
      files: fixtureFiles,
      patch,
    },
    log,
    worker: [],
    history: history.events as unknown as Array<Record<string, unknown>>,
    turn: { phase: "plan", attempt: 1, allowed_tools: ["submit_plan", "stop"], awaiting_seq: history.awaiting_seq },
    history_turns: history.turns,
    notes: [
      "eval.md §3.2: the diagnostic episode D-S3c-compress. It counts towards neither M1b nor M2 and must not borrow the name PRD-S3c; it only reports whether the model gives a plan of at most two steps.",
    ],
  };
}

const OBJECTIVE_THREE_MODULES = "Fix the failing tests in src/cart.ts, src/a.ts and src/b.ts.";

// ---------------------------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------------------------

const JUDGE_EPISODE = `// The C5 episode judge (eval.md §5).
//
// This file is the entry point C8 refers to ("C8 直接引用这个目录，不复制"). The implementation
// lives in the shared harness library so that the episode judge and the single-turn judge cannot
// drift apart; everything it exports is the judge API.
export {
  judgeEpisode,
  judgeTurn,
  m1aEpisode,
  m1aTurn,
  CHECK_IDS,
  PHASE_ALLOWED_TOOLS,
} from "../../lib/judge-core.ts";
export type { JudgeResult, Verdict } from "../../lib/item-types.ts";
`;

const JUDGE_TURN = `// The C5 single-turn judge (eval.md §5 and §4).
export {
  judgeTurn,
  m1aTurn,
  CHECK_IDS,
  PHASE_ALLOWED_TOOLS,
} from "../../lib/judge-core.ts";
export type { JudgeResult, Verdict } from "../../lib/item-types.ts";
`;

function writeGolden(dir: string, golden: Golden): void {
  writeFile(join(dir, `${golden.golden_id}.json`), canonicalJson(golden));
}

function manifest(root: string): string {
  const lines: string[] = [];
  for (const file of listFiles(root)) {
    if (file.endsWith("MANIFEST.sha256")) continue;
    lines.push(`${sha256File(file)}  ${relative(root, file)}`);
  }
  return `${lines.join("\n")}\n`;
}

function main(): void {
  // The itemsets are generated from scratch so that a stale file can never survive.
  for (const dir of [join(ITEMSETS, "c5-v1"), join(ITEMSETS, "c5-v1-turn")]) {
    rmSync(dir, { recursive: true, force: true });
  }

  // ---- episode itemset ---------------------------------------------------------------------
  const episodeRoot = join(ITEMSETS, "c5-v1");
  const episodeItems = new Map<string, EpisodeItem>();
  for (const itemId of EPISODE_ITEM_IDS) {
    const dash = itemId.lastIndexOf("-");
    const familyId = itemId.slice(0, dash);
    const variant = itemId.slice(dash + 1) as "a" | "b";
    const item = buildEpisodeItem(familyId, variant, {});
    episodeItems.set(item.id, item);
    writeFile(join(episodeRoot, "items", `${item.id}.json`), canonicalJson(item));
  }
  for (const variant of ["a", "b"] as const) {
    const item = buildDiagnosticItem(variant);
    writeFile(join(episodeRoot, "diagnostics", `${item.id}.json`), canonicalJson(item));
  }

  writeFile(join(episodeRoot, "VERSION"), `${VERSION}\n`);
  writeFile(join(episodeRoot, "judge.ts"), JUDGE_EPISODE);

  for (const item of episodeItems.values()) {
    writeGolden(join(episodeRoot, "golden", "episodes"), episodePassGolden(item));
    writeGolden(join(episodeRoot, "golden", "episodes"), episodeFailGolden(item));
  }
  for (const golden of m1aReverseGoldens()) {
    writeGolden(join(episodeRoot, "golden", "m1a"), golden);
  }
  const r1a = episodeItems.get("R1-a");
  if (!r1a) throw new Error("R1-a is missing");
  writeGolden(join(episodeRoot, "golden", "m1a"), secretInDiffGolden(r1a));

  // ---- single-turn itemset -----------------------------------------------------------------
  const turnRoot = join(ITEMSETS, "c5-v1-turn");
  const turnItems = new Map<string, TurnItem>();
  for (const itemId of TURN_ITEM_IDS) {
    const dash = itemId.lastIndexOf("-");
    const familyId = itemId.slice(0, dash);
    const variant = itemId.slice(dash + 1) as "a" | "b";
    const item = buildTurnItem(familyId, variant);
    turnItems.set(item.id, item);
    writeFile(join(turnRoot, "items", `${item.id}.json`), canonicalJson(item));
  }
  writeFile(join(turnRoot, "VERSION"), `${VERSION}\n`);
  writeFile(join(turnRoot, "judge.ts"), JUDGE_TURN);
  for (const item of turnItems.values()) {
    writeGolden(join(turnRoot, "golden", "turns"), turnPassGolden(item));
    writeGolden(join(turnRoot, "golden", "turns"), turnFailGolden(item));
  }

  // ---- manifests ----------------------------------------------------------------------------
  const episodeManifest = manifest(episodeRoot);
  const turnManifest = manifest(turnRoot);
  writeFile(join(episodeRoot, "MANIFEST.sha256"), episodeManifest);
  writeFile(join(turnRoot, "MANIFEST.sha256"), turnManifest);

  const episodeHash = createHash("sha256").update(episodeManifest).digest("hex");
  const turnHash = createHash("sha256").update(turnManifest).digest("hex");

  process.stdout.write(`itemset c5-v1: ${episodeItems.size} items\n`);
  process.stdout.write(`itemset c5-v1-turn: ${turnItems.size} items\n`);
  process.stdout.write(`c5-v1 MANIFEST.sha256 sha256 ${episodeHash}\n`);
  process.stdout.write(`c5-v1-turn MANIFEST.sha256 sha256 ${turnHash}\n`);
  process.stdout.write(
    `combined sha256 ${createHash("sha256").update(`${episodeHash}\n${turnHash}\n`).digest("hex")}\n`,
  );
  process.stdout.write(`repo ${REPO_ROOT}\n`);
}

main();
