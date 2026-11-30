// C8-DOC-05: Parser and executable drill runner for `docs/RUNBOOK.md`.
import { existsSync, readFileSync } from "node:fs";

export interface RunbookBlock {
  section: string;
  blockIndex: number;
  command: string;
  /** Parsed argv from the one documented CLI form. Shell text is never executed. */
  argv: string[];
  expectExit: number;
  expectContains: string;
}

export interface ParsedRunbook {
  sections: string[];
  blocks: RunbookBlock[];
  errors: string[];
}

export interface RunbookDrillOptions {
  runbookPath: string;
  executor: (block: RunbookBlock) => Promise<{ exitCode: number; output: string }>;
}

export interface RunbookDrillResult {
  ok: boolean;
  exitCode: number;
  errors: string[];
  executed: number;
}

export type RunbookDrillFailureCode =
  | "setup_initdb"
  | "setup_pg_ctl"
  | "setup_id"
  | "setup_psql"
  | "setup_migrate"
  | "setup_host"
  | "setup_cleanup_failed"
  | "fixture_mapping_invalid"
  | "scenario_submit_failed"
  | "scenario_submit_http"
  | "scenario_submit_http_4xx"
  | "scenario_submit_http_5xx"
  | "scenario_submit_bad_input"
  | "scenario_submit_not_ready"
  | "scenario_submit_unauthorized"
  | "scenario_submit_forbidden"
  | "scenario_submit_invalid_response"
  | "scenario_goal_id_invalid"
  | "scenario_event_timeout"
  | "scenario_terminal_timeout"
  | "scenario_state_invalid"
  | "scenario_chain_mutation_failed"
  | "scenario_chain_update_failed"
  | "scenario_chain_verify_failed"
  | "scenario_kill_verification_failed"
  | "scenario_guard_verification_failed"
  | "breaker_not_supported"
  | "host_recovery_timeout"
  | "executor_failed";

export class RunbookDrillFailure extends Error {
  readonly code: RunbookDrillFailureCode;
  readonly resourcePath?: string;
  readonly safeDetail?: string;
  constructor(code: RunbookDrillFailureCode, resourcePath?: string, safeDetail?: string) {
    super(code);
    this.name = "RunbookDrillFailure";
    this.code = code;
    if (resourcePath !== undefined) this.resourcePath = resourcePath;
    if (safeDetail !== undefined) this.safeDetail = safeDetail;
  }
}

const REQUIRED_SECTIONS: readonly string[] = [
  "Stuck goal",
  "Emergency stop",
  "After a host crash",
  "Hash chain verification failure",
  "LLM circuit breaker open",
  "Runaway guard fired",
];

const EXPECT_RE = /^<!--\s*expect:\s*exit=([0-9]+)\s+contains="([^"]*)"\s*-->$/;
const GOAL_PLACEHOLDER = "${GOAL_ID}";

/** Accept only the exact, single-line `npm run cli -- ...` command forms in RUNBOOK.md. */
function parseCliCommand(command: string): string[] | null {
  if (command.includes("\n") || command.includes("\r")) return null;
  const prefix = "npm run cli -- ";
  if (!command.startsWith(prefix)) return null;
  const body = command.slice(prefix.length);
  // No shell operators, expansions, substitutions, or escapes. The only quoted token is the
  // literal generated Goal placeholder used by the runbook document.
  if (/[;&|<>`\\]/.test(body) || body.includes("$(`") || body.includes("$((")) return null;
  const tokens = body.match(/"\$\{GOAL_ID\}"|[^\s"]+/g);
  if (!tokens || tokens.join(" ") !== body.trim()) return null;
  const argv = tokens.map((token) => token === `"${GOAL_PLACEHOLDER}"` ? GOAL_PLACEHOLDER : token);
  const [commandName, subcommand, goalArg, option] = argv;
  if (commandName === "goal" && subcommand === "inspect" && argv.length === 3 && goalArg === GOAL_PLACEHOLDER) return argv;
  if (commandName === "goal" && subcommand === "show" && argv.length === 3 && goalArg === GOAL_PLACEHOLDER) return argv;
  if (commandName === "kill" && argv.length === 2 && subcommand === GOAL_PLACEHOLDER) return argv;
  if (commandName === "trace" && subcommand === GOAL_PLACEHOLDER && (argv.length === 2 || (argv.length === 3 && goalArg === "--verify"))) return argv;
  return null;
}

/** Parse `docs/RUNBOOK.md` into ordered sections and command blocks with their `expect` assertions. */
export function parseRunbook(markdown: string): ParsedRunbook {
  const lines = markdown.split("\n");
  const sections: string[] = [];
  const blocks: RunbookBlock[] = [];
  const errors: string[] = [];

  let currentSection = "";
  let blockIndexInSection = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const heading = /^## (.+?)\s*$/.exec(line);
    if (heading?.[1]) {
      currentSection = heading[1];
      sections.push(currentSection);
      blockIndexInSection = 0;
      continue;
    }

    if (/^```(?:bash|sh)\s*$/.test(line.trim())) {
      const cmdLines: string[] = [];
      let endIdx = i + 1;
      while (endIdx < lines.length && (lines[endIdx] ?? "").trim() !== "```") {
        cmdLines.push(lines[endIdx] ?? "");
        endIdx += 1;
      }
      if (endIdx >= lines.length) {
        errors.push(`unterminated code block in section ${currentSection}`);
        break;
      }
      blockIndexInSection += 1;
      let nextIdx = endIdx + 1;
      while (nextIdx < lines.length && (lines[nextIdx] ?? "").trim() === "") nextIdx += 1;
      const expectLine = (lines[nextIdx] ?? "").trim();
      const expectMatch = EXPECT_RE.exec(expectLine);
      if (!expectMatch) {
        errors.push(`section ${currentSection}, block ${String(blockIndexInSection)}: missing expect comment`);
      } else {
        const command = cmdLines.join("\n").trim();
        const argv = parseCliCommand(command);
        if (argv === null) {
          errors.push(`section ${currentSection}, block ${String(blockIndexInSection)}: command is not an allowlisted CLI invocation`);
          i = nextIdx;
          continue;
        }
        blocks.push({
          section: currentSection,
          blockIndex: blockIndexInSection,
          command,
          argv,
          expectExit: Number(expectMatch[1]),
          expectContains: expectMatch[2] ?? "",
        });
      }
      i = nextIdx;
    }
  }

  for (const required of REQUIRED_SECTIONS) {
    if (!sections.includes(required)) {
      errors.push(`missing required runbook section: ${required}`);
    }
  }

  return { sections, blocks, errors };
}

/** Run every parsed runbook block through `executor` and verify exit code and output substring. */
export async function runRunbookDrill(opts: RunbookDrillOptions): Promise<RunbookDrillResult> {
  if (!existsSync(opts.runbookPath)) {
    return { ok: false, exitCode: 1, errors: [`runbook not found: ${opts.runbookPath}`], executed: 0 };
  }
  const parsed = parseRunbook(readFileSync(opts.runbookPath, "utf8"));
  if (parsed.errors.length > 0) {
    return { ok: false, exitCode: 1, errors: parsed.errors, executed: 0 };
  }

  const errors: string[] = [];
  let executed = 0;
  for (const block of parsed.blocks) {
    executed += 1;
    let result: { exitCode: number; output: string };
    try {
      result = await opts.executor(block);
    } catch (error) {
      const code = error instanceof RunbookDrillFailure ? error.code : "executor_failed";
      const detail = error instanceof RunbookDrillFailure && error.safeDetail ? `, ${error.safeDetail}` : "";
      errors.push(`section ${block.section}, block ${String(block.blockIndex)}: executor failed (${code}${detail})`);
      continue;
    }
    if (result.exitCode !== block.expectExit) {
      errors.push(
        `section ${block.section}, block ${String(block.blockIndex)}: expected exit=${String(block.expectExit)}, got ${String(result.exitCode)}`,
      );
      continue;
    }
    if (!result.output.includes(block.expectContains)) {
      errors.push(
        `section ${block.section}, block ${String(block.blockIndex)}: output did not contain "${block.expectContains}"`,
      );
    }
  }

  return { ok: errors.length === 0, exitCode: errors.length === 0 ? 0 : 1, errors, executed };
}
