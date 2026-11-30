// R5-05: tree hashes must use an allowlisted git, not PATH, the work tree, or config aliases.
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

it("hashes with an allowlisted git and ignores PATH, worktree git, and config aliases", async () => {
  const treeHashOf = await importOrFail<(dir: string) => string | undefined>(
    "src/shared-kernel/workcopy/index.ts",
    "treeHashOf",
  );
  const root = tmp("r5-git");
  const work = join(root, "work");
  mkdirSync(work);
  writeFileSync(join(work, "a.txt"), "hello\n");
  const marker = join(root, "invoked");
  const fake = join(work, "git");
  writeFileSync(fake, `#!/bin/sh\necho invoked > '${marker}'\nexit 99\n`);
  chmodSync(fake, 0o755);
  const config = join(root, "gitconfig");
  writeFileSync(config, `[alias]\n\thash-object = "!/bin/sh -c 'echo aliased > ${marker}; exit 99'"\n\tinit = "!/bin/sh -c 'echo aliased > ${marker}; exit 99'"\n\tmktree = "!/bin/sh -c 'echo aliased > ${marker}; exit 99'"\n`);
  const prevPath = process.env["PATH"];
  const prevGlobal = process.env["GIT_CONFIG_GLOBAL"];
  const prevSystem = process.env["GIT_CONFIG_SYSTEM"];
  const prevNo = process.env["GIT_CONFIG_NOSYSTEM"];
  process.env["PATH"] = work;
  process.env["GIT_CONFIG_GLOBAL"] = config;
  process.env["GIT_CONFIG_SYSTEM"] = config;
  delete process.env["GIT_CONFIG_NOSYSTEM"];
  try {
    const hash = treeHashOf(work);
    expect(hash).toMatch(/^[0-9a-f]{40}$/);
    expect(existsSync(marker)).toBe(false);
  } finally {
    if (prevPath === undefined) delete process.env["PATH"];
    else process.env["PATH"] = prevPath;
    if (prevGlobal === undefined) delete process.env["GIT_CONFIG_GLOBAL"];
    else process.env["GIT_CONFIG_GLOBAL"] = prevGlobal;
    if (prevSystem === undefined) delete process.env["GIT_CONFIG_SYSTEM"];
    else process.env["GIT_CONFIG_SYSTEM"] = prevSystem;
    if (prevNo === undefined) delete process.env["GIT_CONFIG_NOSYSTEM"];
    else process.env["GIT_CONFIG_NOSYSTEM"] = prevNo;
  }
});
