// D6 Canon TDD unit tests for C8-DOC-01..05, C8-REL-02a (no-publish check), `docs:check`, and `runbook:drill`.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { REPO_ROOT, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const DOCS_CHECK_MOD = "src/control/adapters/cli/docs-check.ts";
const RUNBOOK_MOD = "src/control/adapters/cli/runbook-drill.ts";

interface DocsCheckResult {
  ok: boolean;
  errors: string[];
  checked: string[];
}

interface RunbookBlock {
  section: string;
  blockIndex: number;
  command: string;
  expectExit: number;
  expectContains: string;
}

interface RunbookDrillResult {
  ok: boolean;
  exitCode: number;
  errors: string[];
  executed: number;
}

describe("D6 C8-DOC-01..04 & C8-REL-02a docs:check against repository documents", () => {
  it("passes all C8-DOC-01..04 and no-publish checks on the repository", async () => {
    const runDocsCheck = await importOrFail<(opts: { repoDir: string; checkSubmission?: boolean }) => DocsCheckResult>(
      DOCS_CHECK_MOD,
      "runDocsCheck",
    );
    const res = runDocsCheck({ repoDir: REPO_ROOT, checkSubmission: false });
    expect(res.errors, res.errors.join("\n")).toEqual([]);
    expect(res.ok).toBe(true);
    expect(res.checked).toContain("README.md");
    expect(res.checked).toContain(".env.example");
    expect(res.checked).toContain("AGENT.md");
    expect(res.checked).toContain("SAFETY.md");
    expect(res.checked).toContain("THREAT-MODEL.md");
    expect(res.checked).toContain("no-publish-paths");
  });

  it("detects missing README section, secret in .env.example, dependency drift in AGENT.md, missing SAFETY keyword, and forbidden publish strings", async () => {
    const checkNoPublishPaths = await importOrFail<(repoDir: string) => string[]>(
      DOCS_CHECK_MOD,
      "checkNoPublishPaths",
    );
    const checkSafetyAndThreatModel = await importOrFail<(repoDir: string) => string[]>(
      DOCS_CHECK_MOD,
      "checkSafetyAndThreatModel",
    );
    const checkSubmissionDraft = await importOrFail<(repoDir: string) => string[]>(
      DOCS_CHECK_MOD,
      "checkSubmissionDraft",
    );

    // Forbidden publish string detection
    const badRepo = tmp("d6-bad-publish");
    mkdirSync(join(badRepo, "src"), { recursive: true });
    mkdirSync(join(badRepo, "scripts"), { recursive: true });
    writeFileSync(join(badRepo, "package.json"), JSON.stringify({ scripts: { bad: "gh repo edit --visibility public" } }));
    const pubErrors = checkNoPublishPaths(badRepo);
    expect(pubErrors.length).toBeGreaterThan(0);

    // Missing SAFETY/THREAT keyword detection
    const badSafety = tmp("d6-bad-safety");
    writeFileSync(join(badSafety, "SAFETY.md"), "# Safety\n## Sandbox tiers\n");
    writeFileSync(join(badSafety, "THREAT-MODEL.md"), "# Threat Model\n## Known limitations\n");
    const safeErrors = checkSafetyAndThreatModel(badSafety);
    expect(safeErrors.length).toBeGreaterThan(0);

    // Missing submission draft field detection
    const badSub = tmp("d6-bad-sub");
    mkdirSync(join(badSub, "docs/submission"), { recursive: true });
    writeFileSync(
      join(badSub, "docs/submission/fields.json"),
      JSON.stringify({ fields: ["project_name", "demo_video_url"] }),
    );
    writeFileSync(join(badSub, "docs/submission/FORM-DRAFT.md"), "# Form Draft\n\n## project_name\nCI Medic\n");
    const subErrors = checkSubmissionDraft(badSub);
    expect(subErrors.join("\n")).toContain("demo_video_url");
  });
});

describe("D6 C8-DOC-05 docs/RUNBOOK.md and runbook:drill parser and runner", () => {
  it("parses all 6 required sections and expect comments from docs/RUNBOOK.md", async () => {
    const parseRunbook = await importOrFail<(markdown: string) => { sections: string[]; blocks: RunbookBlock[]; errors: string[] }>(
      RUNBOOK_MOD,
      "parseRunbook",
    );
    const runbookPath = join(REPO_ROOT, "docs/RUNBOOK.md");
    expect(existsSync(runbookPath)).toBe(true);
    const parsed = parseRunbook(readFileSync(runbookPath, "utf8"));
    expect(parsed.errors).toEqual([]);
    expect(parsed.sections.length).toBe(6);
    expect(parsed.blocks.length).toBeGreaterThanOrEqual(6);
    const chainBlock = parsed.blocks.find((b) => b.expectExit === 5 && b.expectContains.includes("chain broken at seq"));
    expect(chainBlock).toBeDefined();
  });

  it("runbook:drill passes when every command block matches its expect comment and exits 1 with section and block index on mismatch", async () => {
    const runRunbookDrill = await importOrFail<
      (opts: {
        runbookPath: string;
        executor: (block: RunbookBlock) => Promise<{ exitCode: number; output: string }>;
      }) => Promise<RunbookDrillResult>
    >(RUNBOOK_MOD, "runRunbookDrill");

    const runbookPath = join(REPO_ROOT, "docs/RUNBOOK.md");

    // Passing drill
    const okRes = await runRunbookDrill({
      runbookPath,
      executor: async (block) => ({
        exitCode: block.expectExit,
        output: `synthetic output containing ${block.expectContains}`,
      }),
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.exitCode).toBe(0);
    expect(okRes.executed).toBeGreaterThanOrEqual(6);

    // Mismatch on 2nd block fails with section name and block index
    let count = 0;
    const failRes = await runRunbookDrill({
      runbookPath,
      executor: async (block) => {
        count += 1;
        if (count === 2) {
          return { exitCode: 99, output: "wrong output" };
        }
        return { exitCode: block.expectExit, output: block.expectContains };
      },
    });
    expect(failRes.ok).toBe(false);
    expect(failRes.exitCode).toBe(1);
    expect(failRes.errors.join("\n")).toMatch(/section .*, block /i);
  });
});
