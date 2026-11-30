// R27-02: Linux git and verify-pack must not reopen a directory by process.cwd()
// or by O_TRUNC without O_EXCL|O_NOFOLLOW.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe("R27-02 held directory git does not reopen by cwd", () => {
  it("does not pass process.cwd() into the git child and opens verify temps exclusively", () => {
    const src = fs.readFileSync(path.resolve("src/execution/adapters/vcs/git-vcs.ts"), "utf8");
    expect(src).not.toContain("cwd: procCwd()");
    expect(src).not.toContain("function procCwd(");
    expect(src).toContain("O_EXCL");
    expect(src).toContain("O_NOFOLLOW");
  });
});
