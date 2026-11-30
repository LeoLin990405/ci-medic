// C8-DOC-01..04 & C8-REL-02a: Machine-verifiable repository documentation and publishing-safety checks.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { redact } from "../../../shared-kernel/index.js";

export interface FlagRowSpec {
  name: string;
  defaultVal: string;
  requirement: string;
  usableInA: string;
}

export interface DocsCheckOptions {
  repoDir: string;
  checkSubmission?: boolean;
  configKeys?: readonly string[];
  testKeys?: readonly string[];
  secretKeys?: readonly string[];
  flagSpecs?: readonly FlagRowSpec[];
  expectedFlagNames?: readonly string[];
  decisionTools?: readonly string[];
  readOnlyTools?: readonly string[];
}

export interface DocsCheckResult {
  ok: boolean;
  errors: string[];
  checked: string[];
}

export const DEFAULT_CONFIG_KEYS: readonly string[] = [
  "CIMEDIC_CONFIG",
  "CIMEDIC_STORE",
  "DATABASE_URL",
  "MIGRATION_DATABASE_URL",
  "CIMEDIC_LLM_PROVIDER",
  "CIMEDIC_LLM_MODEL",
  "CIMEDIC_SCRIPT_PATH",
  "CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "DEEPSEEK_API_KEY",
  "CIMEDIC_WORKER_KIND",
  "CIMEDIC_WORKER_MODEL",
  "CIMEDIC_WORKER_MAX_BUDGET_USD",
  "CIMEDIC_CLAUDE_BIN",
  "CIMEDIC_WORKER_IMAGE",
  "CIMEDIC_EGRESS_PROXY_URL",
  "CIMEDIC_API_BIND",
  "CIMEDIC_API_PORT",
  "CIMEDIC_API_URL",
  "CIMEDIC_ALLOW_NON_LOOPBACK",
  "CIMEDIC_METRICS_BIND",
  "CIMEDIC_TOKEN_VIEWER",
  "CIMEDIC_TOKEN_OPERATOR",
  "CIMEDIC_TOKEN_ADMIN",
  "CIMEDIC_MAX_WORKERS",
  "CIMEDIC_MAX_ACTIVE_GOALS",
  "CIMEDIC_SCHEDULER_CONCURRENCY",
  "CIMEDIC_FIXTURES_ROOT",
  "CIMEDIC_DATA_DIR",
  "CIMEDIC_LOG_LEVEL",
  "CIMEDIC_HOST_ID",
  "OTEL_EXPORTER_OTLP_ENDPOINT",
];

export const DEFAULT_TEST_KEYS: readonly string[] = [
  "CIMEDIC_TEST_FAULT",
  "CIMEDIC_TEST_PAUSE_DIR",
  "CIMEDIC_TEST_TRIGGER_TIMEOUT_S",
  "CIMEDIC_TEST_LLM_BASE_URL",
  "CIMEDIC_TEST_ONBOARDING_LIMIT_S",
  "CIMEDIC_TEST_TRAP_RUN_LIMIT_S",
  "CIMEDIC_TEST_TIME_SCALE",
  "CIMEDIC_TEST_INPROCESS_TURN_TIMEOUT_FACTOR",
  "CIMEDIC_TEST_PROGRESS_INTERVAL_S",
];

export const DEFAULT_SECRET_KEYS: readonly string[] = [
  "DATABASE_URL",
  "MIGRATION_DATABASE_URL",
  "PG_OWNER_PASSWORD",
  "PG_APP_PASSWORD",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "DEEPSEEK_API_KEY",
  "CIMEDIC_TOKEN_VIEWER",
  "CIMEDIC_TOKEN_OPERATOR",
  "CIMEDIC_TOKEN_ADMIN",
];

export const DEFAULT_FLAG_SPECS: readonly FlagRowSpec[] = [
  { name: "worker.real", defaultVal: "false", requirement: "requires c6b", usableInA: "no" },
  { name: "sandbox.container", defaultVal: "false", requirement: "requires c6b", usableInA: "no" },
  { name: "review.llm", defaultVal: "false", requirement: "not implemented (C level)", usableInA: "no" },
  { name: "trigger.github", defaultVal: "false", requirement: "not implemented (C level)", usableInA: "no" },
  { name: "workflow.large", defaultVal: "false", requirement: "none", usableInA: "yes" },
  { name: "telemetry.otlp", defaultVal: "false", requirement: "OTEL_EXPORTER_OTLP_ENDPOINT (c8b)", usableInA: "no" },
];

export const DEFAULT_DECISION_TOOLS: readonly string[] = [
  "classify",
  "submit_plan",
  "dispatch",
  "retry",
  "replan",
  "finish",
  "stop",
];

export const DEFAULT_READ_ONLY_TOOLS: readonly string[] = [
  "get_goal",
  "list_tasks",
  "get_task_result",
  "read_evidence",
];

const README_SECTIONS: readonly string[] = [
  "Quickstart",
  "Docker Compose",
  "Required keys and tiers",
  "Feature flags and demo combinations",
  "Demo",
  "Scenarios",
  "Trap Pack results",
  "Architecture",
  "Safety",
  "What is not in this version",
  "License",
];

const SAFETY_SECTIONS: readonly string[] = [
  "Sandbox tiers",
  "Trusted fixtures and external targets",
  "Runaway guard",
  "Kill switch",
  "Residual risks",
];

const REQUIRED_SAFETY_KEYWORDS: readonly string[] = [
  "outside the work copy",
  "sandbox_unavailable",
  "tests taken from base",
  "hash chain",
  "--expect-head",
  "redaction",
  "gate isolation",
  "protected path",
  "runaway_detected",
  "read-only snapshot",
  "preparation container",
  "--ignore-scripts",
];

// Constructed via tuple joins so these literals never appear verbatim in src/ (C8-REL-02a).
const FORBIDDEN_PUBLISH_STRINGS: readonly string[] = [
  ["git", "push"].join(" "),
  ["gh", "repo", "edit"].join(" "),
  ["gh", "repo", "create"].join(" "),
  ["--", "visibility"].join(""),
];

function parseLevel2Sections(markdown: string): Map<string, string> {
  const sections = new Map<string, string>();
  const lines = markdown.split("\n");
  let current: string | null = null;
  let buf: string[] = [];
  for (const line of lines) {
    const m = /^## (.+?)\s*$/.exec(line);
    if (m?.[1]) {
      if (current !== null) sections.set(current, buf.join("\n"));
      current = m[1];
      buf = [];
    } else if (current !== null) {
      buf.push(line);
    }
  }
  if (current !== null) sections.set(current, buf.join("\n"));
  return sections;
}

function parseMarkdownTableRows(sectionText: string): string[][] {
  const rows: string[][] = [];
  let seenSep = false;
  for (const rawLine of sectionText.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("|")) {
      if (seenSep) break;
      continue;
    }
    if (/^\|\s*-+/.test(line)) {
      seenSep = true;
      continue;
    }
    if (!seenSep) continue;
    const cells = line
      .split("|")
      .slice(1, -1)
      .map((c) => c.trim().replace(/^`|`$/g, ""));
    if (cells.length > 0) rows.push(cells);
  }
  return rows;
}

export interface OnboardingBlock {
  section: string;
  code: string;
}

/** Extract all ```bash onboarding fenced blocks along with their enclosing level-2 section. */
export function extractOnboardingBlocks(markdown: string): OnboardingBlock[] {
  const out: Array<{ section: string; code: string }> = [];
  const lines = markdown.split("\n");
  let currentSection = "";
  let inOnboarding = false;
  let buf: string[] = [];
  for (const line of lines) {
    const sec = /^## (.+?)\s*$/.exec(line);
    if (sec?.[1] && !inOnboarding) {
      currentSection = sec[1];
      continue;
    }
    if (!inOnboarding && /^```bash\s+onboarding\s*$/.test(line.trim())) {
      inOnboarding = true;
      buf = [];
      continue;
    }
    if (inOnboarding && line.trim() === "```") {
      out.push({ section: currentSection, code: buf.join("\n").trim() });
      inOnboarding = false;
      continue;
    }
    if (inOnboarding) buf.push(line);
  }
  return out;
}

function parseEnvExample(text: string): {
  active: Map<string, string>;
  counts: Map<string, number>;
  commentedFlags: Set<string>;
} {
  const active = new Map<string, string>();
  const counts = new Map<string, number>();
  const commentedFlags = new Set<string>();
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const commentedFlag = /^#\s*(CIMEDIC_FLAG_[A-Z0-9_]+)\s*=/.exec(line);
    if (commentedFlag?.[1]) {
      commentedFlags.add(commentedFlag[1]);
      continue;
    }
    if (line.startsWith("#")) continue;
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line);
    if (!m?.[1]) continue;
    const key = m[1];
    const val = (m[2] ?? "").trim().replace(/^"(.*)"$/, "$1");
    counts.set(key, (counts.get(key) ?? 0) + 1);
    active.set(key, val);
  }
  return { active, counts, commentedFlags };
}

/** Check README.md against C8-DOC-01a. */
export function checkReadme(
  repoDir: string,
  flagSpecs: readonly FlagRowSpec[] = DEFAULT_FLAG_SPECS,
): string[] {
  const errors: string[] = [];
  const readmePath = join(repoDir, "README.md");
  if (!existsSync(readmePath)) return ["README.md not found"];
  const text = readFileSync(readmePath, "utf8");
  const sections = parseLevel2Sections(text);

  for (const name of README_SECTIONS) {
    if (!sections.has(name)) errors.push(`README.md missing section: ${name}`);
  }

  const blocks = extractOnboardingBlocks(text);
  if (blocks.length === 0) {
    errors.push("README.md has no `bash onboarding` blocks");
  } else {
    for (const block of blocks) {
      if (block.section !== "Quickstart") {
        errors.push(`README.md onboarding block appears outside Quickstart (in ${block.section})`);
      }
    }
    if (!blocks[0]!.code.includes("npm run setup")) {
      errors.push("README.md first onboarding block must contain `npm run setup`");
    }
    const lastLines = blocks[blocks.length - 1]!.code
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith("#"));
    const lastCmd = lastLines[lastLines.length - 1] ?? "";
    if (lastCmd !== "npm run cli -- demo --scenario off-by-one") {
      errors.push(`README.md last onboarding command must be \`npm run cli -- demo --scenario off-by-one\`, got: ${lastCmd}`);
    }
  }

  // Flags table
  const flagSec = sections.get("Feature flags and demo combinations") ?? "";
  const flagRows = parseMarkdownTableRows(flagSec);
  const byFlag = new Map<string, string[]>();
  for (const row of flagRows) {
    if (row[0]) byFlag.set(row[0], row);
  }
  if (byFlag.size !== flagSpecs.length) {
    errors.push(`README.md flags table row count mismatch: expected ${String(flagSpecs.length)}, got ${String(byFlag.size)}`);
  }
  for (const spec of flagSpecs) {
    const row = byFlag.get(spec.name);
    if (!row) {
      errors.push(`README.md flags table missing flag ${spec.name}`);
      continue;
    }
    if (row[1] !== spec.defaultVal || row[2] !== spec.requirement || row[3] !== spec.usableInA) {
      errors.push(`README.md flags table row mismatch for ${spec.name}`);
    }
  }

  // Required keys and tiers
  const keysSec = sections.get("Required keys and tiers") ?? "";
  for (const key of [
    "DATABASE_URL",
    "MIGRATION_DATABASE_URL",
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "CIMEDIC_TOKEN_VIEWER",
    "CIMEDIC_TOKEN_OPERATOR",
    "CIMEDIC_TOKEN_ADMIN",
    "anthropic",
    "npm run setup",
    "token",
  ]) {
    if (!keysSec.toLowerCase().includes(key.toLowerCase())) {
      errors.push(`README.md Required keys and tiers missing: ${key}`);
    }
  }

  // Required verbatim statements
  if (!text.includes("In mock mode the Super-agent still reasons with a real model")) {
    errors.push("README.md missing mock mode real-model statement");
  }
  if (!text.includes("worktree sandbox runs only the repository's own trusted fixtures")) {
    errors.push("README.md missing trusted-fixtures worktree statement");
  }

  // Deferred section
  const deferredSec = sections.get("What is not in this version") ?? "";
  for (const token of ["c2b", "c3b", "c6b", "c8b", "M3"]) {
    if (!deferredSec.includes(token)) {
      errors.push(`README.md What is not in this version missing: ${token}`);
    }
  }

  // Relative links check
  const linkRe = /\[[^\]]+\]\(([^)]+)\)/g;
  let match: RegExpExecArray | null = linkRe.exec(text);
  while (match !== null) {
    const href = (match[1] ?? "").trim();
    if (href.startsWith("http://") || href.startsWith("https://")) {
      if (!/^https?:\/\/\S+$/.test(href)) errors.push(`README.md invalid external link: ${href}`);
    } else if (!href.startsWith("#") && !href.startsWith("mailto:")) {
      const filePart = href.split("#")[0] ?? "";
      if (filePart.length > 0 && !existsSync(resolve(dirname(readmePath), filePart))) {
        errors.push(`README.md broken relative link: ${href}`);
      }
    }
    match = linkRe.exec(text);
  }

  return errors;
}

/** Check `.env.example` and `docs/TESTING.md` against C8-DOC-02a. */
export function checkEnvExample(
  repoDir: string,
  configKeys: readonly string[] = DEFAULT_CONFIG_KEYS,
  testKeys: readonly string[] = DEFAULT_TEST_KEYS,
  secretKeys: readonly string[] = DEFAULT_SECRET_KEYS,
  flagSpecs: readonly FlagRowSpec[] = DEFAULT_FLAG_SPECS,
): string[] {
  const errors: string[] = [];
  const envPath = join(repoDir, ".env.example");
  if (!existsSync(envPath)) return [".env.example not found"];
  const text = readFileSync(envPath, "utf8");
  const parsed = parseEnvExample(text);

  const expectedKeys = new Set<string>([...configKeys, "PG_OWNER_PASSWORD", "PG_APP_PASSWORD"]);
  for (const key of expectedKeys) {
    const count = parsed.counts.get(key) ?? 0;
    if (count === 0) errors.push(`.env.example missing key: ${key}`);
    else if (count > 1) errors.push(`.env.example duplicate key: ${key}`);
  }
  for (const key of parsed.active.keys()) {
    if (key.startsWith("CIMEDIC_TEST_")) errors.push(`.env.example must not include test-only key: ${key}`);
    else if (key.startsWith("CIMEDIC_FLAG_")) errors.push(`.env.example flag must be commented out: ${key}`);
    else if (!expectedKeys.has(key)) errors.push(`.env.example unexpected key: ${key}`);
  }

  for (const flag of flagSpecs) {
    const envFlag = `CIMEDIC_FLAG_${flag.name.toUpperCase().replaceAll(".", "_")}`;
    if (!parsed.commentedFlags.has(envFlag)) {
      errors.push(`.env.example missing commented flag: ${envFlag}`);
    }
  }

  for (const secret of secretKeys) {
    const val = parsed.active.get(secret);
    if (val !== undefined && val.length > 0) {
      errors.push(`.env.example secret must be empty: ${secret}`);
    }
  }

  if (parsed.active.get("CIMEDIC_LLM_PROVIDER") !== "anthropic") {
    errors.push(".env.example CIMEDIC_LLM_PROVIDER must default to anthropic");
  }
  const model = parsed.active.get("CIMEDIC_LLM_MODEL") ?? "";
  if (model.length === 0) {
    errors.push(".env.example CIMEDIC_LLM_MODEL must be set to README default model");
  } else {
    const readmePath = join(repoDir, "README.md");
    if (existsSync(readmePath) && !readFileSync(readmePath, "utf8").includes(model)) {
      errors.push(".env.example CIMEDIC_LLM_MODEL does not match README.md");
    }
  }

  const redaction = redact(text, []);
  if (redaction.hits.length > 0) {
    errors.push(`.env.example triggered redaction patterns: ${redaction.hits.join(", ")}`);
  }

  const testingPath = join(repoDir, "docs/TESTING.md");
  if (!existsSync(testingPath)) {
    errors.push("docs/TESTING.md not found");
  } else {
    const testingText = readFileSync(testingPath, "utf8");
    for (const tk of testKeys) {
      if (!testingText.includes(tk)) errors.push(`docs/TESTING.md missing test-only key: ${tk}`);
    }
  }

  return errors;
}

/** Check `AGENT.md` against `package.json`, `node_modules`, `.env.example`, and C1/C5 tools (C8-DOC-03a). */
export function checkAgentMd(
  repoDir: string,
  decisionTools: readonly string[] = DEFAULT_DECISION_TOOLS,
  readOnlyTools: readonly string[] = DEFAULT_READ_ONLY_TOOLS,
): string[] {
  const errors: string[] = [];
  const agentPath = join(repoDir, "AGENT.md");
  const pkgPath = join(repoDir, "package.json");
  if (!existsSync(agentPath)) return ["AGENT.md not found"];
  if (!existsSync(pkgPath)) return ["package.json not found"];

  const agentText = readFileSync(agentPath, "utf8");
  const sections = parseLevel2Sections(agentText);
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const directDeps: Record<string, string> = {
    ...(pkg.dependencies ?? {}),
    ...(pkg.devDependencies ?? {}),
  };

  const depSec = sections.get("Dependencies") ?? "";
  const depRows = parseMarkdownTableRows(depSec);
  const docDeps = new Map<string, { version: string; license: string }>();
  for (const row of depRows) {
    if (row[0] && row[1]) docDeps.set(row[0], { version: row[1], license: row[2] ?? "" });
  }

  for (const [name, version] of Object.entries(directDeps)) {
    const entry = docDeps.get(name);
    if (!entry) {
      errors.push(`AGENT.md Dependencies missing package: ${name}`);
      continue;
    }
    if (entry.version !== version) {
      errors.push(`AGENT.md Dependencies version mismatch for ${name}: expected ${version}, got ${entry.version}`);
    }
    const nmPkg = join(repoDir, "node_modules", name, "package.json");
    if (existsSync(nmPkg)) {
      const installed = JSON.parse(readFileSync(nmPkg, "utf8")) as { license?: string };
      if (installed.license && entry.license !== installed.license) {
        errors.push(`AGENT.md license mismatch for ${name}: expected ${installed.license}, got ${entry.license}`);
      }
    }
  }
  for (const name of docDeps.keys()) {
    if (!Object.prototype.hasOwnProperty.call(directDeps, name)) {
      errors.push(`AGENT.md Dependencies lists non-direct package: ${name}`);
    }
  }

  // Runtime tools table: every image row must contain @sha256:
  const rtSec = sections.get("Runtime tools") ?? "";
  const rtRows = parseMarkdownTableRows(rtSec);
  if (rtRows.length === 0) {
    errors.push("AGENT.md Runtime tools table is empty");
  }
  for (const row of rtRows) {
    const label = (row[0] ?? "").toLowerCase();
    const ver = row[1] ?? "";
    if (label.includes("image") && !ver.includes("@sha256:")) {
      errors.push(`AGENT.md Runtime tools image row not pinned by digest: ${row[0] ?? ""}`);
    }
  }

  // Model section
  const modelSec = sections.get("Model") ?? "";
  for (const key of ["CIMEDIC_LLM_PROVIDER", "CIMEDIC_LLM_MODEL", "ANTHROPIC_API_KEY"]) {
    if (!modelSec.includes(key)) errors.push(`AGENT.md Model section missing key: ${key}`);
  }
  const envPath = join(repoDir, ".env.example");
  if (existsSync(envPath)) {
    const parsedEnv = parseEnvExample(readFileSync(envPath, "utf8"));
    const provider = parsedEnv.active.get("CIMEDIC_LLM_PROVIDER") ?? "";
    const model = parsedEnv.active.get("CIMEDIC_LLM_MODEL") ?? "";
    if (provider && !modelSec.includes(provider)) errors.push("AGENT.md Model section missing default provider from .env.example");
    if (model && !modelSec.includes(model)) errors.push("AGENT.md Model section missing default model from .env.example");
  }

  // Super-agent tools
  const toolsSec = sections.get("Super-agent tools") ?? "";
  for (const tool of [...decisionTools, ...readOnlyTools]) {
    if (!toolsSec.includes(`\`${tool}\``)) {
      errors.push(`AGENT.md Super-agent tools missing: ${tool}`);
    }
  }

  return errors;
}

/** Check `SAFETY.md` and `THREAT-MODEL.md` against C8-DOC-04a. */
export function checkSafetyAndThreatModel(repoDir: string): string[] {
  const errors: string[] = [];
  const safetyPath = join(repoDir, "SAFETY.md");
  const threatPath = join(repoDir, "THREAT-MODEL.md");
  if (!existsSync(safetyPath)) return ["SAFETY.md not found"];
  if (!existsSync(threatPath)) return ["THREAT-MODEL.md not found"];

  const safetySections = parseLevel2Sections(readFileSync(safetyPath, "utf8"));
  for (const sec of SAFETY_SECTIONS) {
    if (!safetySections.has(sec)) errors.push(`SAFETY.md missing section: ${sec}`);
  }

  const threatSections = parseLevel2Sections(readFileSync(threatPath, "utf8"));
  const strideRows = parseMarkdownTableRows(threatSections.get("STRIDE") ?? "");
  const letters = strideRows.map((r) => r[0] ?? "");
  if (JSON.stringify(letters) !== JSON.stringify(["S", "T", "R", "I", "D", "E"])) {
    errors.push(`THREAT-MODEL.md STRIDE table must have exactly rows S,T,R,I,D,E; got ${letters.join(",")}`);
  }
  for (const row of strideRows) {
    if (!row[2] || row[2].trim().length === 0 || !row[3] || row[3].trim().length === 0) {
      errors.push(`THREAT-MODEL.md STRIDE row ${row[0] ?? ""} has empty Example or Control`);
    }
  }

  for (const owaspHeading of [
    "OWASP Top 10 for LLM Applications 2026",
    "OWASP Top 10 for Agentic Applications (2025-12)",
  ]) {
    const rows = parseMarkdownTableRows(threatSections.get(owaspHeading) ?? "");
    if (rows.length === 0) {
      errors.push(`THREAT-MODEL.md missing table under ${owaspHeading}`);
    }
    for (const row of rows) {
      const joined = row.join(" ");
      if (!joined.includes("(inferred)") && !joined.includes("https://")) {
        errors.push(`THREAT-MODEL.md ${owaspHeading} row ${row[0] ?? ""} lacks (inferred) or source URL`);
      }
    }
  }

  const combined = `${safetySections.get("Residual risks") ?? ""}\n${threatSections.get("Known limitations") ?? ""}`;
  for (const kw of REQUIRED_SAFETY_KEYWORDS) {
    if (!combined.toLowerCase().includes(kw.toLowerCase())) {
      errors.push(`SAFETY.md Residual risks + THREAT-MODEL.md Known limitations missing keyword: ${kw}`);
    }
  }

  return errors;
}

/** Check `docs/submission/FORM-DRAFT.md` against `docs/submission/fields.json` (C8-REL-02a). */
export function checkSubmissionDraft(repoDir: string): string[] {
  const fieldsPath = join(repoDir, "docs/submission/fields.json");
  const draftPath = join(repoDir, "docs/submission/FORM-DRAFT.md");
  if (!existsSync(fieldsPath)) return ["docs/submission/fields.json not found"];
  if (!existsSync(draftPath)) return ["docs/submission/FORM-DRAFT.md not found"];

  const parsed = JSON.parse(readFileSync(fieldsPath, "utf8")) as { fields?: unknown };
  const fields = Array.isArray(parsed.fields) ? parsed.fields.map(String) : [];
  const draft = readFileSync(draftPath, "utf8");
  const errors: string[] = [];
  for (const field of fields) {
    if (!draft.includes(field)) {
      errors.push(`docs/submission/FORM-DRAFT.md missing field: ${field}`);
    }
  }
  return errors;
}

function walkFiles(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir).sort()) {
    const abs = join(dir, name);
    const st = statSync(abs);
    if (st.isDirectory()) walkFiles(abs, out);
    else if (st.isFile()) out.push(abs);
  }
}

/** Scan `package.json` scripts, `scripts/`, and `src/` for forbidden publish commands (C8-REL-02a). */
export function checkNoPublishPaths(repoDir: string): string[] {
  const errors: string[] = [];
  const pkgPath = join(repoDir, "package.json");
  if (existsSync(pkgPath)) {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: Record<string, string> };
    for (const [name, cmd] of Object.entries(pkg.scripts ?? {})) {
      for (const banned of FORBIDDEN_PUBLISH_STRINGS) {
        if (cmd.includes(banned)) {
          errors.push(`forbidden publish command in package.json script ${name}: ${banned}`);
        }
      }
    }
  }

  const files: string[] = [];
  walkFiles(join(repoDir, "scripts"), files);
  walkFiles(join(repoDir, "src"), files);
  for (const file of files) {
    const content = readFileSync(file, "utf8");
    for (const banned of FORBIDDEN_PUBLISH_STRINGS) {
      if (content.includes(banned)) {
        errors.push(`forbidden publish literal in ${file}: ${banned}`);
      }
    }
  }
  return errors;
}

/** Run the complete `docs:check` suite. */
export function runDocsCheck(opts: DocsCheckOptions): DocsCheckResult {
  const errors: string[] = [];
  const checked = ["README.md", ".env.example", "AGENT.md", "SAFETY.md", "THREAT-MODEL.md", "no-publish-paths"];
  const effectiveFlagSpecs = opts.flagSpecs ?? DEFAULT_FLAG_SPECS;

  if (opts.expectedFlagNames) {
    const specNames = new Set(effectiveFlagSpecs.map((f) => f.name));
    const expectedSet = new Set(opts.expectedFlagNames);
    for (const name of expectedSet) {
      if (!specNames.has(name)) errors.push(`C1 flag missing from docs-check flag table: ${name}`);
    }
    for (const name of specNames) {
      if (!expectedSet.has(name)) errors.push(`docs-check flag table contains flag absent from C1: ${name}`);
    }
  }

  errors.push(...checkReadme(opts.repoDir, effectiveFlagSpecs));
  errors.push(...checkEnvExample(opts.repoDir, opts.configKeys, opts.testKeys, opts.secretKeys, effectiveFlagSpecs));
  errors.push(...checkAgentMd(opts.repoDir, opts.decisionTools, opts.readOnlyTools));
  errors.push(...checkSafetyAndThreatModel(opts.repoDir));
  errors.push(...checkNoPublishPaths(opts.repoDir));

  const checkSub = opts.checkSubmission ?? existsSync(join(opts.repoDir, "docs/submission/fields.json"));
  if (checkSub) {
    checked.push("docs/submission/FORM-DRAFT.md");
    errors.push(...checkSubmissionDraft(opts.repoDir));
  }

  return { ok: errors.length === 0, errors, checked };
}
