// R14-06 (Auditor 1 C6, Auditor 2 #2 / C6-OUT-01/01a, C6-TR-09/09b, C1-RED-05):
// 1. Worker output translator MUST preserve original stream attribution and line boundaries across
//    interleaved stdout/stderr chunks (including scheme-prefix-held words like "hello" / "error")
//    with ZERO cross-stream splicing in BOTH worker.output events and worker_output artifact.
// 2. Dual-timeline redaction (arrival ∪ per-stream) MUST merge sensitive byte intervals by SPAN UNION
//    rather than choosing a whole chunk by marker count — so a single chunk containing BOTH a cross-stream
//    PEM body (suppressed by arrival) AND multiple single-stream knownSecrets (more markers in per-stream)
//    NEVER leaks the PEM body OR any knownSecret into worker.output or streamBytes!
import { describe, expect, it } from "vitest";
import {
  createOutputTranslator,
  type TranslatedOutputLine,
} from "../../../src/execution/adapters/worker/output-translator.js";

describe("R14-06: Stream-preserving attribution & span-union dual-timeline redaction", () => {
  it("preserves exact stream attribution, line contents, and unspliced artifact across interleaved stdout/stderr chunks (A1 C6)", () => {
    // Subcase A: exact Auditor 1 C6 probe — both "hello" and "error" held by couldHoldScheme before newline
    {
      const translator = createOutputTranslator();
      const emitted: TranslatedOutputLine[] = [];
      emitted.push(...translator.push("stdout", Buffer.from("hello", "utf8")).lines);
      emitted.push(...translator.push("stderr", Buffer.from("error", "utf8")).lines);
      emitted.push(...translator.push("stdout", Buffer.from(" world\n", "utf8")).lines);
      emitted.push(...translator.push("stderr", Buffer.from("\n", "utf8")).lines);
      const fin = translator.finish();
      emitted.push(...fin.lines);

      const stdoutLines = emitted.filter((l) => l.stream === "stdout").map((l) => l.text);
      const stderrLines = emitted.filter((l) => l.stream === "stderr").map((l) => l.text);
      const artifactText = Buffer.from(fin.streamBytes).toString("utf8");

      expect(stdoutLines).toEqual(["hello world"]);
      expect(stderrLines).toEqual(["error"]);
      expect(artifactText).not.toContain("helloerror");
      expect(artifactText).not.toContain("error world");
      expect(artifactText.trim().split("\n").sort()).toEqual(["error", "hello world"]);
    }

    // Subcase B: non-held partial prefix ("hello ") interleaved with full stderr line ("error\n") then "world\n"
    {
      const translator = createOutputTranslator();
      const emitted: TranslatedOutputLine[] = [];
      emitted.push(...translator.push("stdout", Buffer.from("hello ", "utf8")).lines);
      emitted.push(...translator.push("stderr", Buffer.from("error\n", "utf8")).lines);
      emitted.push(...translator.push("stdout", Buffer.from("world\n", "utf8")).lines);
      const fin = translator.finish();
      emitted.push(...fin.lines);

      const stdoutLines = emitted.filter((l) => l.stream === "stdout").map((l) => l.text);
      const stderrLines = emitted.filter((l) => l.stream === "stderr").map((l) => l.text);
      const artifactText = Buffer.from(fin.streamBytes).toString("utf8");

      expect(stdoutLines).toEqual(["hello world"]);
      expect(stderrLines).toEqual(["error"]);
      expect(artifactText).not.toContain("hello error");
      expect(artifactText.trim().split("\n").sort()).toEqual(["error", "hello world"]);
    }
  });

  it("merges arrival and per-stream detections by byte-span union so a chunk with a cross-stream PEM body AND more per-stream known_secret hits leaks ZERO PEM bytes AND ZERO secrets in both events and artifact (A2 #2)", () => {
    const sec1 = "SYNTH_KNOWN_SECRET_ALPHA_111111";
    const sec2 = "SYNTH_KNOWN_SECRET_BETA_222222";
    const sec3 = "SYNTH_KNOWN_SECRET_GAMMA_333333";

    // Subcase A (exact Auditor 2 #2 trigger): arrival sees 1 [REDACTED:private_key] marker while stderr sees 3 [REDACTED:known_secret] markers!
    {
      const translator = createOutputTranslator({ knownSecrets: [sec1, sec2, sec3] });
      const emitted: TranslatedOutputLine[] = [];
      emitted.push(...translator.push("stdout", Buffer.from("HEADER_OK\n-----BEGIN PRIVATE KEY-----\n", "utf8")).lines);
      emitted.push(
        ...translator.push(
          "stderr",
          Buffer.from(
            `MIIE_CROSS_PEM_RAW_BODY_LEAK_TARGET_01\n${sec1}\n${sec2}\n${sec3}\n-----END PRIVATE KEY-----\nAFTER_ERR\n`,
            "utf8",
          ),
        ).lines,
      );
      const fin = translator.finish();
      emitted.push(...fin.lines);

      const eventsText = emitted.map((l) => l.text).join("\n");
      const artifactText = Buffer.from(fin.streamBytes).toString("utf8");

      expect(eventsText).toContain("HEADER_OK");
      expect(eventsText).toContain("AFTER_ERR");
      expect(eventsText).toContain("[REDACTED:private_key]");
      expect(artifactText).toContain("HEADER_OK");
      expect(artifactText).toContain("AFTER_ERR");
      expect(artifactText).toContain("[REDACTED:private_key]");

      for (const forbidden of [
        "MIIE_CROSS_PEM_RAW_BODY_LEAK_TARGET_01",
        "RAW_BODY_LEAK_TARGET",
        sec1,
        sec2,
        sec3,
      ]) {
        expect(eventsText).not.toContain(forbidden);
        expect(artifactText).not.toContain(forbidden);
      }
    }

    // Subcase B: SAME chunk closes a cross-stream PEM block (arrival-only) AND finishes a split same-stream known_secret + 2 more known_secrets (per-stream)
    {
      const splitSec = "SYNTH_SPLIT_STDERR_SECRET_999999";
      const translator = createOutputTranslator({ knownSecrets: [splitSec, sec1, sec2] });
      const emitted: TranslatedOutputLine[] = [];
      emitted.push(...translator.push("stderr", Buffer.from("lead=SYNTH_SPLIT_STDERR_", "utf8")).lines);
      emitted.push(...translator.push("stdout", Buffer.from("out_msg\n-----BEGIN PRIVATE KEY-----\n", "utf8")).lines);
      emitted.push(
        ...translator.push(
          "stderr",
          Buffer.from(
            `SECRET_999999\nMIIE_PEM_BODY_MIXED_CHUNK_XYZ\n-----END PRIVATE KEY-----\npost=${sec1} ${sec2}\n`,
            "utf8",
          ),
        ).lines,
      );
      const fin = translator.finish();
      emitted.push(...fin.lines);

      const eventsText = emitted.map((l) => l.text).join("\n");
      const artifactText = Buffer.from(fin.streamBytes).toString("utf8");

      expect(eventsText).toContain("out_msg");
      expect(eventsText).toContain("[REDACTED:private_key]");
      expect(eventsText).toContain("[REDACTED:known_secret]");
      expect(artifactText).toContain("out_msg");
      expect(artifactText).toContain("[REDACTED:private_key]");
      expect(artifactText).toContain("[REDACTED:known_secret]");

      for (const forbidden of [
        "SYNTH_SPLIT_STDERR_",
        "SECRET_999999",
        "MIIE_PEM_BODY_MIXED_CHUNK_XYZ",
        sec1,
        sec2,
      ]) {
        expect(eventsText).not.toContain(forbidden);
        expect(artifactText).not.toContain(forbidden);
      }
    }
  });
});
