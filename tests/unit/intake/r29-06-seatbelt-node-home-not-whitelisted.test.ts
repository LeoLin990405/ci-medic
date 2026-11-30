// R29-06 Canon TDD (A1 #7): a Node binary at $HOME/bin/node must not whitelist $HOME.
// dirname(dirname(realpath(node))) is the home directory in that layout, so the profile may
// name only the exact binary (plus a Cellar lib outside $HOME). A sibling secret stays unreadable.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildSeatbeltProfile, removeReadOnlyTree } from "../../../src/intake/index.js";

describe("R29-06 Seatbelt node read whitelist does not expose $HOME", () => {
  it("A1 #7: $HOME/bin/node does not grant read of $HOME/private-secret.txt", () => {
    const root = mkdtempSync(join(tmpdir(), "cimedic-r29-06-"));
    const home = join(root, "home");
    const scratch = join(root, "scratch");
    try {
      mkdirSync(join(home, "bin"), { recursive: true, mode: 0o700 });
      mkdirSync(scratch, { mode: 0o700 });
      const nodePath = join(home, "bin", "node");
      writeFileSync(nodePath, "", { mode: 0o755 });
      const secret = join(home, "private-secret.txt");
      writeFileSync(secret, "secret", { mode: 0o600 });
      const secretReal = realpathSync(secret);
      const profile = buildSeatbeltProfile(scratch, "pre_r29_06", { nodeExecPath: nodePath });
      const subpaths = [...profile.matchAll(/\(subpath "([^"]*)"\)/g)].map((m) => m[1]!);
      for (const sub of subpaths) {
        const prefix = sub.endsWith("/") ? sub : `${sub}/`;
        expect(secretReal === sub || secretReal.startsWith(prefix), `subpath ${sub} covers the secret`).toBe(false);
      }
      expect(profile).toContain(realpathSync(nodePath));
      expect(profile).not.toContain(`(subpath "${realpathSync(home)}")`);
    } finally {
      removeReadOnlyTree(root);
    }
  });
});
