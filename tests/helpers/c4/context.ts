import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { StoreUnavailableError, type ContextBuildArgs } from "../../../src/reasoning/ports/ports.js";
import type { BuiltContext } from "../../../src/reasoning/ports/contracts.js";

export interface C4ContextPlan {
  prompt_version?: string;
  fail_builds?: Array<"StoreUnavailable" | null>;
}

type BuilderConstructor = new (deps: Record<string, unknown>) => {
  build(args: ContextBuildArgs, signal: AbortSignal): Promise<BuiltContext>;
};

/** Wraps the real C5 builder; C4 plans affect only injected failures and returned version metadata. */
export function createC4ContextBuilder(
  source: unknown,
  plan: C4ContextPlan,
  traceDir: string,
): unknown {
  if (typeof source !== "function") throw new Error("NotImplemented: ContextBuilder");
  if (typeof plan !== "object" || plan === null || Array.isArray(plan)) throw new Error("invalid C4 context plan");
  if (plan.prompt_version !== undefined && !/^p[1-9][0-9]*$/.test(plan.prompt_version)) {
    throw new Error("invalid C4 prompt version");
  }
  if (plan.fail_builds !== undefined && (!Array.isArray(plan.fail_builds) ||
    plan.fail_builds.some((fault) => fault !== null && fault !== "StoreUnavailable"))) {
    throw new Error("invalid C4 context failure plan");
  }
  const Source = source as BuilderConstructor;
  const tracePath = join(traceDir, "store.jsonl");
  mkdirSync(dirname(tracePath), { recursive: true });
  const faults = [...(plan.fail_builds ?? [])];

  return class C4ContextBuilder {
    private readonly delegate: InstanceType<BuilderConstructor>;
    private ordinal = 0;

    constructor(deps: Record<string, unknown>) {
      this.delegate = new Source(deps);
    }

    async build(args: ContextBuildArgs, signal: AbortSignal): Promise<BuiltContext> {
      const ordinal = ++this.ordinal;
      const db_ms = Date.now();
      appendFileSync(tracePath, `${JSON.stringify({
        method: "ContextBuilder.build",
        ordinal,
        goal_id: args.goal_id,
        phase: args.phase,
        attempt: args.attempt,
        awaiting_seq: args.awaiting_seq,
        db_ms,
      })}\n`, { mode: 0o600 });

      const fault = faults.shift();
      if (fault === "StoreUnavailable") throw new StoreUnavailableError("C4 planned context store failure");
      const built = await this.delegate.build(args, signal);
      return plan.prompt_version === undefined
        ? built
        : { ...built, prompt_version: plan.prompt_version };
    }
  };
}
