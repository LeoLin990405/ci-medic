// R15-01 (Auditor 1 C5, Auditor 2 #1 / C6-OUT-01/01a, C6-TR-09, C1-RED-01/04):
// 1. An END PRIVATE KEY line arriving on stderr MUST NEVER reset or clear stdout's active PEM
//    shielding state (and vice versa) — subsequent PEM body chunks on the still-open stream
//    MUST leak 0 bare bytes into BOTH worker.output events AND the combined output artifact,
//    while preserving exact stream attribution.
// 2. PEM closure MUST require exact label pairing (`-----BEGIN <label>PRIVATE KEY-----` paired
//    only with `-----END <label>PRIVATE KEY-----`) on BOTH per-stream and combined arrival timelines:
//    a mismatched `-----END PRIVATE KEY-----` inside an active `RSA` or `EC` private key block MUST
//    NOT close the shield or expose subsequent PEM body bytes.
import { describe, expect, it } from "vitest";
import {
  createOutputTranslator,
  type TranslatedOutputLine,
} from "../../../src/execution/adapters/worker/output-translator.js";

describe("R15-01: Independent per-stream PEM shielding & exact label-paired PEM closure", () => {
  it("never resets stdout active PEM shielding when stderr emits END RSA PRIVATE KEY, blocking subsequent stdout PEM body chunks in BOTH events and artifact while preserving stream attribution (A1 C5, A2 #1)", () => {
    const translator = createOutputTranslator();
    const emitted: TranslatedOutputLine[] = [];

    // 1. stdout opens RSA PEM block and emits body chunk 1
    emitted.push(
      ...translator.push(
        "stdout",
        Buffer.from("OUT_BEFORE\n-----BEGIN RSA PRIVATE KEY-----\nSTDOUT_RSA_BODY_CHUNK_1_SECRET\n", "utf8"),
      ).lines,
    );
    // 2. stderr emits an END RSA PRIVATE KEY line + normal stderr log line
    emitted.push(
      ...translator.push(
        "stderr",
        Buffer.from("-----END RSA PRIVATE KEY-----\nSTDERR_CLEAN_LINE\n", "utf8"),
      ).lines,
    );
    // 3. stdout continues emitting sensitive PEM body chunk 2 BEFORE closing its OWN RSA block!
    emitted.push(
      ...translator.push(
        "stdout",
        Buffer.from("STDOUT_RSA_BODY_CHUNK_2_MUST_NOT_LEAK\n-----END RSA PRIVATE KEY-----\nOUT_AFTER\n", "utf8"),
      ).lines,
    );
    const fin = translator.finish();
    emitted.push(...fin.lines);

    const eventsText = emitted.map((l) => l.text).join("\n");
    const artifactText = Buffer.from(fin.streamBytes).toString("utf8");
    const stdoutLines = emitted.filter((l) => l.stream === "stdout").map((l) => l.text);
    const stderrLines = emitted.filter((l) => l.stream === "stderr").map((l) => l.text);

    // Zero bare PEM body leaks in BOTH events AND combined artifact!
    for (const forbidden of [
      "STDOUT_RSA_BODY_CHUNK_1_SECRET",
      "STDOUT_RSA_BODY_CHUNK_2_MUST_NOT_LEAK",
      "CHUNK_2_MUST_NOT_LEAK",
    ]) {
      expect(eventsText).not.toContain(forbidden);
      expect(artifactText).not.toContain(forbidden);
    }

    // Stream attribution and non-secret lines preserved
    expect(stdoutLines).toContain("OUT_BEFORE");
    expect(stdoutLines).toContain("OUT_AFTER");
    expect(stderrLines).toContain("STDERR_CLEAN_LINE");
    expect(stdoutLines).not.toContain("STDERR_CLEAN_LINE");
    expect(stderrLines).not.toContain("OUT_AFTER");
    expect(eventsText).toContain("[REDACTED:private_key]");
    expect(artifactText).toContain("[REDACTED:private_key]");
  });

  it("requires exact PEM label pairing on BOTH per-stream and cross-stream timelines so a mismatched END PRIVATE KEY never exposes remaining RSA/EC PEM body bytes (A1 C5, A2 #1)", () => {
    // Subcase A: Same-stream mismatched END label (`BEGIN RSA PRIVATE KEY` followed by `END PRIVATE KEY`)
    {
      const translator = createOutputTranslator();
      const emitted: TranslatedOutputLine[] = [];
      emitted.push(
        ...translator.push(
          "stdout",
          Buffer.from(
            [
              "SAME_BEFORE",
              "-----BEGIN RSA PRIVATE KEY-----",
              "RSA_BODY_PART_1_SECRET",
              "-----END PRIVATE KEY-----",
              "RSA_BODY_PART_2_MISMATCH_LEAK_SECRET",
              "-----END RSA PRIVATE KEY-----",
              "SAME_AFTER",
              "",
            ].join("\n"),
            "utf8",
          ),
        ).lines,
      );
      const fin = translator.finish();
      emitted.push(...fin.lines);

      const eventsText = emitted.map((l) => l.text).join("\n");
      const artifactText = Buffer.from(fin.streamBytes).toString("utf8");

      expect(eventsText).toContain("SAME_BEFORE");
      expect(eventsText).toContain("SAME_AFTER");
      expect(eventsText).toContain("[REDACTED:private_key]");
      expect(artifactText).toContain("SAME_BEFORE");
      expect(artifactText).toContain("SAME_AFTER");
      expect(artifactText).toContain("[REDACTED:private_key]");

      for (const forbidden of ["RSA_BODY_PART_1_SECRET", "RSA_BODY_PART_2_MISMATCH_LEAK_SECRET"]) {
        expect(eventsText).not.toContain(forbidden);
        expect(artifactText).not.toContain(forbidden);
      }
    }

    // Subcase B: Cross-stream mismatched END label (`stdout` opens EC, `stderr` sends mismatched `END PRIVATE KEY`, then both streams emit more EC body before matching `END EC PRIVATE KEY`)
    {
      const translator = createOutputTranslator();
      const emitted: TranslatedOutputLine[] = [];
      emitted.push(
        ...translator.push(
          "stdout",
          Buffer.from("EC_START\n-----BEGIN EC PRIVATE KEY-----\nEC_BODY_OUT_1\n", "utf8"),
        ).lines,
      );
      emitted.push(
        ...translator.push(
          "stderr",
          Buffer.from("EC_BODY_ERR_1\n-----END PRIVATE KEY-----\nEC_BODY_ERR_2_MISMATCH_LEAK\n", "utf8"),
        ).lines,
      );
      emitted.push(
        ...translator.push(
          "stdout",
          Buffer.from("EC_BODY_OUT_2_STILL_OPEN_LEAK\n-----END EC PRIVATE KEY-----\nEC_OUT_DONE\n", "utf8"),
        ).lines,
      );
      emitted.push(
        ...translator.push("stderr", Buffer.from("EC_ERR_AFTER\n", "utf8")).lines,
      );
      const fin = translator.finish();
      emitted.push(...fin.lines);

      const eventsText = emitted.map((l) => l.text).join("\n");
      const artifactText = Buffer.from(fin.streamBytes).toString("utf8");
      const stdoutLines = emitted.filter((l) => l.stream === "stdout").map((l) => l.text);
      const stderrLines = emitted.filter((l) => l.stream === "stderr").map((l) => l.text);

      for (const forbidden of [
        "EC_BODY_OUT_1",
        "EC_BODY_ERR_1",
        "EC_BODY_ERR_2_MISMATCH_LEAK",
        "EC_BODY_OUT_2_STILL_OPEN_LEAK",
      ]) {
        expect(eventsText).not.toContain(forbidden);
        expect(artifactText).not.toContain(forbidden);
      }
      expect(stdoutLines).toContain("EC_START");
      expect(stdoutLines).toContain("EC_OUT_DONE");
      expect(stderrLines).toContain("EC_ERR_AFTER");
      expect(stdoutLines).not.toContain("EC_ERR_AFTER");
      expect(stderrLines).not.toContain("EC_OUT_DONE");
    }
  });
});
