// ContextBuilder application service (C5-CTX-01..06, INV-R5, INV-R6).

import {
  CI_LOG_TOTAL_BUDGET_BYTES,
  USER_BUDGET_BYTES,
  assertStructuredValuesFreeOfSecrets,
  formatCiLogBlockAsync,
  formatObjectiveBlockAsync,
  formatPlanBlockAsync,
  formatPolicyFeedbackBlockAsync,
  formatStateBlock,
  renderSystemPrompt,
} from "../domain/context-format.js";
import { buildMinimalSecretSeeds, redactParsedEventPreSerialize } from "../domain/sanitization.js";
import { utf8ByteLength } from "../domain/utf8.js";
import type { BuiltContext } from "../ports/contracts.js";
import {
  ArtifactCorruptError,
  ReasoningAbortError,
  StoreUnavailableError,
  type ContextBuildArgs,
  type GoalView,
  type Logger,
  type PointerContent,
  type PromptStore,
  type SecretProvider,
} from "../ports/ports.js";

import { raceAbort } from "./abort.js";
import {
  artifactOwnershipOk,
  artifactPointerSha,
  classifyParsedEventOwnership,
  eventPointerId,
  scanEventLinesWithinBudget,
  sideChannelMatches,
  taskOwnershipOk,
} from "./ownership.js";

// R53-03 (A1 #2): same 2 MiB structural cap as read_evidence; enforced BEFORE join/parse.
const MAX_EVENT_EVIDENCE_BYTES = 2 * 1024 * 1024;

export interface ContextBuilderDeps {
  goalView: GoalView;
  secrets: SecretProvider;
  prompts: PromptStore;
  logger: Logger;
}

function assertEvidenceOwned(
  pointer: string,
  content: PointerContent,
  tenantId: string,
  goalId: string,
  signal: AbortSignal,
): { parsedEvent?: unknown } {
  // R54-02 (A1 #2 + A2 #2): the REQUESTED pointer selects the validation branch — never the
  // returned content.source. A source/type mismatch or a cross-kind identity field fails
  // closed so a same-tenant event can never impersonate the requested artifact (or vice versa).
  const pointerSha = artifactPointerSha(pointer);
  if (pointerSha !== undefined) {
    if (
      content.source === "event" ||
      ("event_id" in content && content.event_id !== undefined) ||
      !artifactOwnershipOk(content, tenantId, goalId, pointerSha)
    ) {
      throw new StoreUnavailableError("evidence ownership mismatch");
    }
    return {};
  }
  const eventId = eventPointerId(pointer);
  if (eventId.length > 0) {
    if (
      content.source !== "event" ||
      ("artifact_id" in content && content.artifact_id !== undefined) ||
      ("sha256" in content && content.sha256 !== undefined)
    ) {
      throw new StoreUnavailableError("evidence ownership mismatch");
    }
    // R53-03: bound the event and poll the abort signal BEFORE joining or parsing so an
    // oversized body can never block the loop; fail closed without materializing it.
    const scan = scanEventLinesWithinBudget(content.lines, signal, MAX_EVENT_EVIDENCE_BYTES);
    if (scan.oversize) {
      throw new StoreUnavailableError("evidence event oversize");
    }
    // R53-03: ONE JSON.parse, reused by the formatting pass below.
    let parsed: unknown;
    try {
      parsed = JSON.parse(content.lines.join("\n"));
    } catch {
      throw new StoreUnavailableError("evidence ownership mismatch");
    }
    const decision = classifyParsedEventOwnership(parsed, tenantId, goalId, eventId);
    if (decision !== "owned" || !sideChannelMatches(content, tenantId, goalId, eventId)) {
      throw new StoreUnavailableError("evidence ownership mismatch");
    }
    return { parsedEvent: parsed };
  }
  // Unknown pointer kind: fail closed rather than trusting the returned source label.
  throw new StoreUnavailableError("evidence ownership mismatch");
}

export class ContextBuilder {
  private readonly goalView: GoalView;
  private readonly secrets: SecretProvider;
  private readonly prompts: PromptStore;
  private readonly logger: Logger;

  constructor(deps: ContextBuilderDeps) {
    this.goalView = deps.goalView;
    this.secrets = deps.secrets;
    this.prompts = deps.prompts;
    this.logger = deps.logger;
  }

  async build(args: ContextBuildArgs, signal: AbortSignal): Promise<BuiltContext> {
    if (signal.aborted) {
      throw new ReasoningAbortError();
    }
    const known = await raceAbort(() => Promise.resolve(this.secrets.allValues()), signal);
    const secretSeeds = buildMinimalSecretSeeds(known);

    const promptResource = await raceAbort(() => this.prompts.load(), signal);
    const system = renderSystemPrompt(promptResource, args.allowed_tools);

    const goal = await raceAbort(() => this.goalView.getGoal(args.goal_id, signal), signal);
    const goalId = goal.goal_id ?? (goal as unknown as { id?: string }).id;
    // R17-04 (Auditor 1 Imp #1): Fail closed when goal.tenant_id is missing, empty, or mismatched;
    // never backfill missing ownership with args.tenant_id.
    const goalTenant = goal.tenant_id;
    if (
      typeof args.tenant_id !== "string" ||
      args.tenant_id.length === 0 ||
      typeof goalTenant !== "string" ||
      goalTenant.length === 0 ||
      goalTenant !== args.tenant_id ||
      goalId !== args.goal_id
    ) {
      throw new StoreUnavailableError("goal tenant/id mismatch");
    }

    const tasks = await raceAbort(() => this.goalView.listTasks(args.goal_id, signal), signal);
    // R52-01: a foreign or unverifiable task must not reach formatStateBlock.
    for (const task of tasks) {
      if (!taskOwnershipOk(task, args.tenant_id, args.goal_id)) {
        throw new StoreUnavailableError("task ownership mismatch");
      }
    }

    const sanitizeOpts = {
      signal,
      yieldTick: () =>
        new Promise<void>((resolve) => {
          if (typeof setImmediate === "function") setImmediate(resolve);
          else setTimeout(resolve, 0);
        }),
    };

    const blocks: string[] = [
      formatStateBlock(goal, args.phase, args.attempt, tasks, known, secretSeeds),
      await formatObjectiveBlockAsync(goal, known, sanitizeOpts),
    ];

    // R14-04 (Auditor 2 #5): Guard all evidence pointers against active secret fragments / PEM /
    // credential patterns BEFORE calling readPointer or emitting ci_log_missing / ci_log_corrupt.
    const evidencePointers = goal.evidence ?? [];
    if (evidencePointers.length > 0) {
      assertStructuredValuesFreeOfSecrets(evidencePointers, known, secretSeeds);
    }

    // Load ci_log pointers in order, sharing CI_LOG_TOTAL_BUDGET_BYTES across available blocks.
    const resolvedLogs: Array<{ pointer: string; content: PointerContent; parsedEvent?: unknown }> = [];
    for (const pointer of evidencePointers) {
      if (signal.aborted) throw new ReasoningAbortError();
      try {
        const content = await raceAbort(
          () => this.goalView.readPointer(args.goal_id, pointer, signal),
          signal,
        );
        if (content === null) {
          this.logger.warn({ detail: { goal_id: args.goal_id } }, "ci_log_missing");
          continue;
        }
        const owned = assertEvidenceOwned(pointer, content, args.tenant_id, args.goal_id, signal);
        resolvedLogs.push({ pointer, content, ...owned });
      } catch (err) {
        if (err instanceof ReasoningAbortError || signal.aborted) {
          throw new ReasoningAbortError();
        }
        if (err instanceof ArtifactCorruptError || (err instanceof Error && err.name === "ArtifactCorrupt")) {
          this.logger.warn({ detail: { goal_id: args.goal_id } }, "ci_log_corrupt");
          continue;
        }
        if (err instanceof StoreUnavailableError || (err instanceof Error && err.name === "StoreUnavailable")) {
          throw err;
        }
        throw new StoreUnavailableError();
      }
    }

    if (resolvedLogs.length > 0) {
      const separatorOverhead = Math.max(0, resolvedLogs.length - 1) * 2;
      let remainingBudget = CI_LOG_TOTAL_BUDGET_BYTES - separatorOverhead;
      for (let i = 0; i < resolvedLogs.length; i += 1) {
        if (signal.aborted) throw new ReasoningAbortError();
        const entry = resolvedLogs[i];
        if (!entry) continue;
        assertStructuredValuesFreeOfSecrets([entry.pointer], known, secretSeeds);
        const slotsLeft = resolvedLogs.length - i;
        const slotBudget = Math.floor(remainingBudget / slotsLeft);
        // R4-03 (A1-#3): When an evidence pointer is a historical event:<id>, decode JSON escapes
        // and recursively redact with the current turn's known secrets before formatting into BuiltContext.user.
        // R53-03: reuse the single ownership parse instead of joining and parsing the body again.
        const preparedLines =
          entry.parsedEvent !== undefined
            ? redactParsedEventPreSerialize(entry.parsedEvent, known).split("\n")
            : entry.content.lines;
        const block = await formatCiLogBlockAsync(
          entry.pointer,
          preparedLines,
          slotBudget,
          known,
          sanitizeOpts,
        );
        if (block.length > 0) {
          blocks.push(block);
          remainingBudget -= utf8ByteLength(block);
        }
      }
    }

    // Policy / turn-failure feedback anchored at awaiting_seq when attempt > 1.
    if (args.attempt > 1) {
      const anchor = await raceAbort(
        () => this.goalView.readEvent(args.goal_id, args.awaiting_seq, signal),
        signal,
      );
      if (anchor === null) {
        this.logger.warn(
          { detail: { goal_id: args.goal_id, awaiting_seq: args.awaiting_seq } },
          "feedback_anchor_missing",
        );
      } else {
        // R17-04 (Auditor 1 Imp #1): Fail closed when anchor.tenant_id is missing, empty, or
        // mismatched; never backfill missing event ownership with args.tenant_id.
        const anchorTenant = anchor.tenant_id;
        if (
          typeof anchorTenant !== "string" ||
          anchorTenant.length === 0 ||
          anchorTenant !== args.tenant_id ||
          anchor.goal_id !== args.goal_id
        ) {
          throw new StoreUnavailableError("anchor event tenant/id mismatch");
        }
        // R18-04 (Auditor 1 Imp #1 / C5-CTX-05): Verify feedback anchor goal_seq matches
        // args.awaiting_seq so stale events for the same Goal/tenant cannot leak into prompts.
        if (
          typeof anchor.goal_seq !== "number" ||
          !Number.isInteger(anchor.goal_seq) ||
          anchor.goal_seq !== args.awaiting_seq
        ) {
          throw new StoreUnavailableError("anchor event goal_seq mismatch");
        }
        // R56-02 (A1 #1 + A2 #2): canonical C1 `id` is the primary anchor identity; a conflicting
        // id vs legacy event_id fails closed rather than binding feedback to the wrong event.
        const anchorId =
          typeof anchor.id === "string" && anchor.id.length > 0 ? anchor.id : undefined;
        const anchorLegacy =
          typeof anchor.event_id === "string" && anchor.event_id.length > 0 ? anchor.event_id : undefined;
        if (anchorId !== undefined && anchorLegacy !== undefined && anchorId !== anchorLegacy) {
          throw new StoreUnavailableError("anchor event identity conflict");
        }
        const anchorEventId = anchorId ?? anchorLegacy ?? `seq:${anchor.goal_seq}`;
        assertStructuredValuesFreeOfSecrets([anchorEventId], known, secretSeeds);
        const feedback = await formatPolicyFeedbackBlockAsync(anchor, known, sanitizeOpts);
        if (feedback !== null) {
          blocks.push(feedback);
        }
      }
    }

    // Approved plan (if present).
    if (goal.plan && goal.plan.length > 0) {
      blocks.push(await formatPlanBlockAsync(goalId, goal.plan, known, sanitizeOpts));
    }

    const user = blocks.join("\n\n");
    if (utf8ByteLength(user) > USER_BUDGET_BYTES) {
      throw new StoreUnavailableError("context user budget exceeded");
    }

    return {
      prompt_version: promptResource.prompt_version,
      system,
      user,
    };
  }
}
