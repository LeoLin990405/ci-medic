export const contextId = "audit";
export type { EventReader } from "./ports/event-reader.js";

export { TraceServiceError } from "./ports/event-reader.js";
export type {
  AuditActorRole,
  AuditClock,
  DatabaseHead,
  EventReaderPort,
  TraceAuditRecord,
  TraceSnapshot,
} from "./ports/event-reader.js";

export {
  formatVerifyVerdict,
  isCompleteC1Envelope,
  isKillConfirmationEvent,
  jsonTextHasDuplicateObjectKeys,
  parseExpectHead,
  scanJsonText,
  verifyEventsChain,
} from "./domain/verify.js";
export type {
  ChainFailureReason,
  ExpectAnchor,
  JsonTextScan,
  ServerVerdict,
  VerifyChainOptions,
  VerifyChainResult,
} from "./domain/verify.js";

export { sanitizeTerminalDisplayField } from "./domain/terminal-sanitize.js";
export { escapeMarkdownCell, renderTrace } from "./domain/render.js";
export type { RenderedTrace, RenderTraceInput } from "./domain/render.js";

export { createTraceService } from "./application/trace-service.js";
export type { GetTraceInput, TraceService, TraceServiceDeps } from "./application/trace-service.js";
