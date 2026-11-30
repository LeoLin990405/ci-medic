// R38a backend termination stays on the H-18 hold. The store must not ship
// an executable pg_terminate_backend statement.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { repoPath } from "../../helpers/repo.js";

const FILES = [
  "src/infra/store/takeover.ts",
  "src/infra/store/postgres.ts",
  "src/infra/store/postgres/engine.ts",
  "src/infra/store/fake/engine.ts",
  "src/infra/store/shell.ts",
];

it("R3-10 the store does not ship pg_terminate_backend", () => {
  for (const file of FILES) {
    const source = readFileSync(repoPath(file), "utf8");
    expect(source, file).not.toContain("pg_terminate_backend");
    expect(source, file).not.toContain("terminateBlockingAdvance");
    expect(source, file).not.toContain("TAKEOVER_TERMINATE_SQL");
  }
});
