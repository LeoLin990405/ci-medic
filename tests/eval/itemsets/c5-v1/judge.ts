// The C5 episode judge (eval.md §5).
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
