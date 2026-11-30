// Locks the two v5 arch rows that B0's arch.test.ts does not exercise.
import { mkdirSync, writeFileSync, cpSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { REPO_ROOT, useTmpDirs } from "../../helpers/repo.js";
import { run } from "../../helpers/proc.js";

const tmp = useTmpDirs();

it("v5 rows ports-leaf and shared-kernel-no-io fire, and node:crypto stays allowed", () => {
  const dir = tmp("v5-arch");
  cpSync(join(REPO_ROOT, ".dependency-cruiser.cjs"), join(dir, ".dependency-cruiser.cjs"));
  cpSync(join(REPO_ROOT, "tsconfig.json"), join(dir, "tsconfig.json"));
  symlinkSync(join(REPO_ROOT, "node_modules"), join(dir, "node_modules"), "dir");
  const files: Record<string, string> = {
    "src/execution/ports/x.ts": `import * as runner from "../adapters/worker/mock/runner.js";\nexport const probe = runner;\n`,
    "src/execution/adapters/worker/mock/runner.ts": "export const runner = 1;\n",
    "src/shared-kernel/io-fs.ts": `import { readFileSync } from "node:fs";\nexport const probe = readFileSync;\n`,
    "src/shared-kernel/io-cp.ts": `import { spawnSync } from "node:child_process";\nexport const probe = spawnSync;\n`,
    "src/shared-kernel/io-net.ts": `import { connect } from "node:net";\nexport const probe = connect;\n`,
    "src/shared-kernel/io-crypto.ts": `import { createHash } from "node:crypto";\nexport const probe = createHash;\n`,
  };
  for (const [rel, text] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text);
  }
  const result = run("npx", ["--no-install", "depcruise", "--config", ".dependency-cruiser.cjs", "src"], {
    cwd: dir,
    timeoutMs: 60_000,
  });
  const output = `${result.stdout}\n${result.stderr}`;
  expect(result.code, output).not.toBe(0);
  expect(output).toContain("ports-leaf");
  expect(output).toContain("shared-kernel-no-io");
  expect(output).toContain("src/execution/ports/x.ts");
  for (const file of ["src/shared-kernel/io-fs.ts", "src/shared-kernel/io-cp.ts", "src/shared-kernel/io-net.ts"]) {
    expect(output, output).toContain(file);
  }
  const ioLines = output.split("\n").filter((line) => line.includes("shared-kernel-no-io"));
  expect(ioLines.join("\n")).not.toContain("io-crypto");
});
