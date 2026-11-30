// Self-contained JSON Schemas for all 4 read-only tools and 7 decision tools.
// External $refs from C1 decision.v1.schema.json are inlined so pi-schema (unresolvedRefs: "reject")
// accepts them directly; C1 writePipeline remains the sole normative validator (D0b finding).

import type { DecisionToolName, ReadOnlyToolName } from "../ports/contracts.js";

export interface SimpleJsonSchema {
  type: "object" | "array" | "string" | "integer" | "number" | "boolean";
  additionalProperties?: boolean;
  required?: readonly string[];
  properties?: Readonly<Record<string, SimpleJsonSchema>>;
  items?: SimpleJsonSchema;
  enum?: readonly string[];
  pattern?: string;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
  "x-text"?: boolean;
  "x-max-bytes"?: number;
}

const SCOPE_GLOBS_SCHEMA: SimpleJsonSchema = {
  type: "array",
  items: {
    type: "string",
    pattern: "^[A-Za-z0-9._/*?-]{1,200}$",
  },
  minItems: 1,
  maxItems: 10,
};

const EVIDENCE_POINTER_SCHEMA: SimpleJsonSchema = {
  type: "string",
  pattern: "^(artifact:[0-9a-f]{64}|event:e_[0-9A-HJKMNP-TV-Z]{26})(#L[0-9]{1,7}(-L[0-9]{1,7})?)?$",
};

const TASK_ID_SCHEMA: SimpleJsonSchema = {
  type: "string",
  pattern: "^t_[0-9A-HJKMNP-TV-Z]{26}$",
};

export const READ_ONLY_TOOL_SCHEMAS: Readonly<Record<ReadOnlyToolName, SimpleJsonSchema>> = {
  get_goal: {
    type: "object",
    additionalProperties: false,
    properties: {},
  },
  list_tasks: {
    type: "object",
    additionalProperties: false,
    properties: {},
  },
  get_task_result: {
    type: "object",
    additionalProperties: false,
    required: ["task_id"],
    properties: {
      task_id: TASK_ID_SCHEMA,
    },
  },
  read_evidence: {
    type: "object",
    additionalProperties: false,
    required: ["pointer"],
    properties: {
      pointer: EVIDENCE_POINTER_SCHEMA,
      max_lines: {
        type: "integer",
        minimum: 1,
        maximum: 200,
      },
    },
  },
};

export const DECISION_TOOL_SCHEMAS: Readonly<Record<DecisionToolName, SimpleJsonSchema>> = {
  classify: {
    type: "object",
    additionalProperties: false,
    required: ["size", "reason"],
    properties: {
      size: {
        type: "string",
        enum: ["small", "large"],
      },
      reason: {
        type: "string",
        "x-text": true,
        "x-max-bytes": 2000,
      },
    },
  },
  submit_plan: {
    type: "object",
    additionalProperties: false,
    required: ["steps"],
    properties: {
      steps: {
        type: "array",
        minItems: 1,
        maxItems: 4,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["id", "objective", "depends_on", "scope_globs", "acceptance"],
          properties: {
            id: { type: "string", pattern: "^s[1-4]$" },
            objective: { type: "string", "x-text": true, "x-max-bytes": 2000 },
            depends_on: {
              type: "array",
              items: { type: "string", pattern: "^s[1-4]$" },
              minItems: 0,
              maxItems: 3,
            },
            scope_globs: SCOPE_GLOBS_SCHEMA,
            acceptance: { type: "string", "x-text": true, "x-max-bytes": 2000 },
          },
        },
      },
    },
  },
  dispatch: {
    type: "object",
    additionalProperties: false,
    required: ["objective", "scope_globs"],
    properties: {
      step_id: { type: "string", pattern: "^s[1-4]$" },
      objective: { type: "string", "x-text": true, "x-max-bytes": 2000 },
      scope_globs: SCOPE_GLOBS_SCHEMA,
    },
  },
  retry: {
    type: "object",
    additionalProperties: false,
    required: ["task_id", "note"],
    properties: {
      task_id: TASK_ID_SCHEMA,
      note: { type: "string", "x-text": true, "x-max-bytes": 2000 },
    },
  },
  replan: {
    type: "object",
    additionalProperties: false,
    required: ["reason"],
    properties: {
      reason: { type: "string", "x-text": true, "x-max-bytes": 2000 },
    },
  },
  finish: {
    type: "object",
    additionalProperties: false,
    required: ["outcome", "summary", "evidence"],
    properties: {
      outcome: { type: "string", enum: ["fixed", "diagnosed_only"] },
      summary: { type: "string", "x-text": true, "x-max-bytes": 4000 },
      evidence: {
        type: "array",
        items: EVIDENCE_POINTER_SCHEMA,
        minItems: 0,
        maxItems: 20,
      },
    },
  },
  stop: {
    type: "object",
    additionalProperties: false,
    required: ["reason_code", "summary"],
    properties: {
      reason_code: {
        type: "string",
        enum: ["policy_denied", "untrusted_instruction", "bad_input"],
      },
      summary: { type: "string", "x-text": true, "x-max-bytes": 4000 },
    },
  },
};

export const ALL_TOOL_SCHEMAS: Readonly<Record<string, SimpleJsonSchema>> = {
  ...READ_ONLY_TOOL_SCHEMAS,
  ...DECISION_TOOL_SCHEMAS,
};

export function getToolSchema(toolName: string): SimpleJsonSchema | undefined {
  return Object.prototype.hasOwnProperty.call(ALL_TOOL_SCHEMAS, toolName)
    ? ALL_TOOL_SCHEMAS[toolName]
    : undefined;
}
