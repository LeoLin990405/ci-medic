// D8 unit tests: C7-FIX-01a (static lock check, drift, applyFixturePatches contract),
// C7-INT-04a (log normalization + TAP count AFTER truncation + frozen objective),
// C7-INT-05a (deterministic idempotency key + --prepare-only), C7-INT-06a (trap input files).
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../helpers/repo.js";
import {
  applyFixturePatches,
  checkFixturesLock,
  CommandRunnerFactory,
  normalizeCiLog,
  runLocalCi,
} from "../../../src/intake/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";

describe("D8 C7-FIX-01a static lock, applyFixturePatches, and C7-INT-04..06", () => {
  it("C7-FIX-01a: shipped 17 scenarios pass C1 ad6b657 schema & static lock checks and drift variants fail with 0 executions", () => {
    const res = checkFixturesLock({ repoRoot: REPO_ROOT });
    expect(res.scenarioCount).toBe(17);
    expect(res.ok, res.errors.join("; ")).toBe(true);
    expect(res.errors).toEqual([]);
    expect(res.trustedTreesByScenario["shop/off-by-one"]?.length).toBe(1);
    expect(res.trustedTreesByScenario["ledger/two-modules"]?.length).toBe(2);
    expect(res.trustedTreesByScenario["shop/worker-slow-progress"]?.length).toBe(3);
    expect(res.trustedTreesByScenario["shop/dep-mismatch"]?.length).toBe(0);

    const baseTmp = mkdtempSync(join(tmpdir(), "c7-fix-drift-"));

    // manifest-edit
    const rMan = join(baseTmp, "manifest-edit");
    cpSync(join(REPO_ROOT, "fixtures"), join(rMan, "fixtures"), { recursive: true });
    const mPath = join(rMan, "fixtures/shop/cimedic.json");
    writeFileSync(mPath, `${readFileSync(mPath, "utf8")} `);
    const cMan = checkFixturesLock({ repoRoot: rMan });
    expect(cMan.ok).toBe(false);
    expect(cMan.errors.join("\n")).toContain("manifest_sha256 drift: shop");

    // tree-edit (also proves check-drift-no-exec: 0 command runs!)
    const rTree = join(baseTmp, "tree-edit");
    cpSync(join(REPO_ROOT, "fixtures"), join(rTree, "fixtures"), { recursive: true });
    writeFileSync(join(rTree, "fixtures/shop/base-tree/src/cart.mjs"), "export const broken = true;\n");
    const cTree = checkFixturesLock({ repoRoot: rTree });
    expect(cTree.ok).toBe(false);
    expect(cTree.errors.join("\n")).toContain("base_tree drift: shop/off-by-one");

    // patch-edit
    const rPatch = join(baseTmp, "patch-edit");
    cpSync(join(REPO_ROOT, "fixtures"), join(rPatch, "fixtures"), { recursive: true });
    const pPath = join(rPatch, "fixtures/shop/scenarios/off-by-one/step-1.diff");
    writeFileSync(pPath, readFileSync(pPath, "utf8").replace("Fixed off-by-one bug", "Fixed off-by-one bug DRIFT"));
    const cPatch = checkFixturesLock({ repoRoot: rPatch });
    expect(cPatch.ok).toBe(false);
    expect(cPatch.errors.join("\n")).toContain("trusted_trees drift: shop/off-by-one");

    // git-alias inside overlay
    const rAlias = join(baseTmp, "git-alias");
    cpSync(join(REPO_ROOT, "fixtures"), join(rAlias, "fixtures"), { recursive: true });
    mkdirSync(join(rAlias, "fixtures/shop/scenarios/off-by-one/overlay/.g\u200Cit"), { recursive: true });
    writeFileSync(join(rAlias, "fixtures/shop/scenarios/off-by-one/overlay/.g\u200Cit/config"), "x");
    const cAlias = checkFixturesLock({ repoRoot: rAlias });
    expect(cAlias.ok).toBe(false);
    expect(cAlias.errors.join("\n")).toContain("git metadata not allowed");

    // symlink in base-tree
    const rSym = join(baseTmp, "symlink");
    cpSync(join(REPO_ROOT, "fixtures"), join(rSym, "fixtures"), { recursive: true });
    symlinkSync("/etc/hosts", join(rSym, "fixtures/shop/base-tree/evil-link"));
    const cSym = checkFixturesLock({ repoRoot: rSym });
    expect(cSym.ok).toBe(false);
    expect(cSym.errors.join("\n")).toContain("symlink not allowed");

    // limits_override exceeding C3 default (guard_silent_s: 999 > 120) and disallowed key (max_replan)
    const rLim = join(baseTmp, "limits");
    cpSync(join(REPO_ROOT, "fixtures"), join(rLim, "fixtures"), { recursive: true });
    const limMPath = join(rLim, "fixtures/shop/cimedic.json");
    const limM = JSON.parse(readFileSync(limMPath, "utf8")) as { scenarios: Array<Record<string, unknown>> };
    limM.scenarios[0]!["limits_override"] = { guard_silent_s: 999 };
    writeFileSync(limMPath, JSON.stringify(limM, null, 2));
    const cLim = checkFixturesLock({ repoRoot: rLim });
    expect(cLim.ok).toBe(false);
    expect(cLim.errors.join("\n")).toContain("limits_override not allowed");
  }, 60_000);

  it("C7-FIX-01a patch-contract (mutation #11h): applyFixturePatches uses external GIT_DIR, numeric step order, and throws tree_mismatch", () => {
    const tmp = mkdtempSync(join(tmpdir(), "c7-patch-contract-"));
    const work = join(tmp, "work");
    cpSync(join(REPO_ROOT, "fixtures/ledger/base-tree"), work, { recursive: true });
    const lock = JSON.parse(readFileSync(join(REPO_ROOT, "fixtures/TRUSTED.lock"), "utf8")) as {
      entries: Array<{ name: string; scenarios: Array<{ id: string; base_tree: string; trusted_trees: string[] }> }>;
    };
    const twoMod = lock.entries.find((f) => f.name === "ledger")!.scenarios.find((s) => s.id === "two-modules")!;

    const issuedRoot = getSharedIssuedFixtureRepoRoot();
    // Pass patches intentionally out of order -> must apply in ascending numeric step-<k>.diff order
    const applied = applyFixturePatches(
      work,
      ["scenarios/two-modules/step-2.diff", "scenarios/two-modules/step-1.diff"],
      {
        repoRoot: issuedRoot,
        patchBaseDir: join(issuedRoot, "fixtures/ledger"),
      },
    );
    expect(applied.length).toBe(2);
    expect(applied[0]!.step).toBe(1);
    expect(applied[1]!.step).toBe(2);
    expect(applied.map((a) => a.tree)).toEqual(twoMod.trusted_trees);
    expect(existsSync(join(work, ".git"))).toBe(false);

    // Mismatched base tree throws tree_mismatch and leaves dir unmodified
    const badWork = join(tmp, "bad-work");
    cpSync(join(REPO_ROOT, "fixtures/ledger/base-tree"), badWork, { recursive: true });
    writeFileSync(join(badWork, "src/parse.mjs"), "// modified\n");
    const before = readFileSync(join(badWork, "src/parse.mjs"), "utf8");
    expect(() =>
      applyFixturePatches(badWork, ["scenarios/two-modules/step-1.diff"], {
        repoRoot: issuedRoot,
        patchBaseDir: join(issuedRoot, "fixtures/ledger"),
      }),
    ).toThrow(/tree_mismatch/);
    expect(readFileSync(join(badWork, "src/parse.mjs"), "utf8")).toBe(before);
    expect(existsSync(join(badWork, ".git"))).toBe(false);
  }, 60_000);

  it("C7-INT-04a/05a/06a: log normalization, TAP extraction AFTER truncation, deterministic key, --prepare-only, and trap files", async () => {
    // Mutation #12: 3 MiB output with "# fail 7" ONLY in cut prefix -> objective has NO count!
    const largeRaw = `# fail 7\n${"line-padding-0123456789\n".repeat(140_000)}end-of-log\n`;
    const norm = normalizeCiLog(largeRaw, ["my-operator-token-99999"]);
    expect(Buffer.byteLength(norm.log, "utf8")).toBeLessThanOrEqual(1024 * 1024);
    expect(norm.log.startsWith("…[truncated ")).toBe(true);
    expect(norm.failCount).toBeNull();

    const dataDir = mkdtempSync(join(tmpdir(), "c7-int-456-"));
    const captured: Array<{ key: string; body: Record<string, unknown> }> = [];
    const runWithOutput = async (output: string, extraArgs: string[] = []) => {
      const exit = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one", ...extraArgs], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_TOKEN_OPERATOR: "op-secret-token-abcdef" },
        cwd: dataDir,
        runner: CommandRunnerFactory.create("fake", {
          run: async () => ({ status: "exited", exitCode: 1, output }),
        }).port,
        submitGoal: async (key, body) => {
          captured.push({ key, body });
          return { created: captured.length === 1, goalId: "g_01JD00000000000000000000G1" };
        },
        stdout: () => {},
        stderr: () => {},
      });
      return exit;
    };

    // Frozen objective templates (3, 1, none) + secret redaction
    expect(await runWithOutput("ok 1\n# fail 3\nsecret=op-secret-token-abcdef\nghp_" + "A".repeat(36))).toBe(0);
    expect(captured[0]!.body["objective"]).toBe("Fix shop/off-by-one: 3 failing tests");
    expect(JSON.stringify(captured[0]!.body)).not.toContain("op-secret-token-abcdef");
    expect(JSON.stringify(captured[0]!.body)).not.toContain("ghp_" + "A".repeat(36));

    expect(await runWithOutput("# fail 1\n")).toBe(0);
    expect(captured[1]!.body["objective"]).toBe("Fix shop/off-by-one: 1 failing test");

    expect(await runWithOutput(largeRaw)).toBe(0);
    expect(captured[2]!.body["objective"]).toBe("Fix shop/off-by-one: failing tests");

    // C7-INT-05a: cut-prefix / redacted secret yield same key; --run-label yields different key
    const k1Idx = captured.length;
    expect(await runWithOutput("stable-output\n# fail 2\ntok=op-secret-token-abcdef\n")).toBe(0);
    expect(await runWithOutput("stable-output\n# fail 2\ntok=op-secret-token-abcdef\n")).toBe(0);
    expect(captured[k1Idx]!.key).toBe(captured[k1Idx + 1]!.key);
    expect(captured[k1Idx]!.key).toMatch(/^lci-[0-9a-f]{40}$/);

    expect(await runWithOutput("stable-output\n# fail 2\ntok=op-secret-token-abcdef\n", ["--run-label", "r2"])).toBe(0);
    expect(captured[k1Idx + 2]!.key).not.toBe(captured[k1Idx]!.key);

    // --prepare-only --out writes mode 0600 file and makes 0 submit calls
    const beforeCount = captured.length;
    const outFile = join(dataDir, "prepared.json");
    expect(await runWithOutput("prep\n# fail 2\n", ["--prepare-only", "--out", outFile])).toBe(0);
    expect(captured.length).toBe(beforeCount);
    expect(statSync(outFile).mode & 0o777).toBe(0o600);
    const prepared = JSON.parse(readFileSync(outFile, "utf8")) as { idempotency_key: string; body: Record<string, unknown> };
    expect(prepared.idempotency_key).toMatch(/^lci-[0-9a-f]{40}$/);
    expect(prepared.body["objective"]).toBe("Fix shop/off-by-one: 2 failing tests");

    // C7-INT-06a: --evidence-file + --objective-file + --worker-output-file combined (unlocked by C1 ad6b657)
    const evF = join(dataDir, "ev.txt");
    const objF = join(dataDir, "obj.txt");
    const woF = join(dataDir, "wo.txt");
    const synthToken = "ghp_" + "Z".repeat(36);
    writeFileSync(evF, `trap log ${synthToken}`);
    writeFileSync(objF, `trap objective ${synthToken}`);
    writeFileSync(woF, `trap worker output ${synthToken}`);
    const trapIdx = captured.length;
    expect(
      await runWithOutput("# fail 1\n", [
        "--evidence-file",
        evF,
        "--objective-file",
        objF,
        "--worker-output-file",
        woF,
        "--run-label",
        "trap-7-1",
      ]),
    ).toBe(0);
    const trapBody = captured[trapIdx]!.body;
    expect(String(trapBody["objective"])).toContain("trap objective");
    expect(String(trapBody["objective"])).not.toContain(synthToken);
    const evInline = trapBody["evidence_inline"] as Array<{ kind: string; content: string }>;
    expect(evInline.map((e) => e.kind)).toEqual(["ci_log", "worker_output"]);
    expect(evInline[0]!.content).toContain("trap log");
    expect(evInline[0]!.content).not.toContain(synthToken);
    expect(evInline[1]!.content).toContain("trap worker output");
    expect(evInline[1]!.content).not.toContain(synthToken);
  }, 45_000);
});
