// D5: the schema subcommand is a driver builtin. It must pass on an unmodified tree.
import { execFileSync } from "node:child_process";
import { expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { REPO_ROOT } from "../../helpers/repo.js";

it("schema subcommand passes on this commit's tree", () => {
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  let code = 0;
  let output = "";
  try {
    output = execFileSync(process.execPath, ["gate/driver/index.mjs", "schema", "--repo", REPO_ROOT, "--sha", sha], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
  } catch (error) {
    const failed = error as { status?: number; stdout?: string; stderr?: string };
    code = failed.status ?? 1;
    output = `${failed.stdout ?? ""}\n${failed.stderr ?? ""}`;
  }
  expect(code, output.slice(0, 2000)).toBe(0);
}, 20_000);
