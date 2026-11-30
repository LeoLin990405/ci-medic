// Stable fingerprints. Key order does not matter; JSON null is included.
import { requestHash } from "../../../shared-kernel/index.js";

export interface FingerprintInput {
  readonly type: string;
  readonly v: number;
  readonly actor: string;
  readonly task_id: string | null;
  readonly causation_id: string | null;
  readonly payload_sha256: string;
}

export interface CommandFingerprintInput {
  readonly kind: string;
  readonly task_id: string;
  readonly payload: unknown;
}

export function eventFingerprint(input: FingerprintInput): string {
  return requestHash({
    type: input.type,
    v: input.v,
    actor: input.actor,
    task_id: input.task_id,
    causation_id: input.causation_id,
    payload_sha256: input.payload_sha256,
  });
}

export function commandFingerprint(input: CommandFingerprintInput): string {
  return requestHash({
    kind: input.kind,
    task_id: input.task_id,
    payload: input.payload,
  });
}
