// Receipt text shared by verify-receipt and the D11 self-check shape.
import { createHash } from "node:crypto";

export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** `.done` binds the runner copies of the receipt and the SBOM. */
export function doneRecord(txtBytes, sbomBytes) {
  return `txt=${sha256(txtBytes)} sbom=${sha256(sbomBytes)}\n`;
}

/**
 * Self-check is not a merge credential. Second line and last line are the D11 shape.
 * @param {{ sha: string, base: string, run: string, driverTree: string, started: string }} fields
 */
export function selfCheckReceipt(fields) {
  return [
    `gate sha=${fields.sha} base=${fields.base} run=${fields.run} driver-tree=${fields.driverTree} started=${fields.started}`,
    "bootstrap: unaudited",
    `GATE PASS ${fields.sha} self-check`,
    "",
  ].join("\n");
}

export function lastNonEmpty(text) {
  const lines = String(text).split("\n").filter((line) => line.trim().length > 0);
  return lines[lines.length - 1] ?? "";
}
