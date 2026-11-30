// R11-06: the secrets step scans every commit of the repo it is given.
// The fixture is an isolated repository so a shared worktree's other refs cannot fail it.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { checkSecrets } from "../../../gate/driver/secrets.mjs";
import { git } from "../../helpers/proc.js";

it("scans every commit of an isolated repo and does not echo the secret", () => {
  const root = mkdtempSync(join(tmpdir(), "r11-sec-"));
  git(root, "init", "--quiet", "-b", "main");
  writeFileSync(join(root, "ok.txt"), "clean\n");
  git(root, "add", "ok.txt");
  git(root, "commit", "--quiet", "-m", "clean");
  const clean = checkSecrets(root, { includeUntracked: true });
  expect(clean.ok, clean.lines.join("\n")).toBe(true);

  const token = ["sk", "ant", "Bb2Cc3Dd4Ee5Ff6Gg7Hh9Jj0"].join("-");
  git(root, "checkout", "--quiet", "-b", "other");
  writeFileSync(join(root, "old.txt"), `${token}\n`);
  git(root, "add", "old.txt");
  git(root, "commit", "--quiet", "-m", "leak");
  git(root, "checkout", "--quiet", "main");

  const history = checkSecrets(root, { includeUntracked: true });
  const historyText = history.lines.join("\n");
  expect(history.ok).toBe(false);
  expect(historyText).toContain("api-secret-key old.txt:1");
  expect(historyText).toContain("commit ");
  expect(historyText).not.toContain(token);

  writeFileSync(join(root, "now.txt"), `${token}\n`);
  const work = checkSecrets(root, { includeUntracked: true });
  const workText = work.lines.join("\n");
  expect(work.ok).toBe(false);
  expect(workText).toContain("api-secret-key now.txt:1");
  expect(workText).not.toContain(token);
}, 30_000);
