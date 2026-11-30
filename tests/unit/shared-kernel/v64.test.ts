// v6.4 local-ci snapshot disposition. C6 still places the call before execve.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";

it("exits 4 for a local-ci snapshot mismatch before or after exec", async () => {
  const localCiSnapshotExit = await importOrFail<
    (when: "pre" | "post") => { exitCode: number; phrase: string }
  >("src/shared-kernel/index.ts", "localCiSnapshotExit");
  for (const when of ["pre", "post"] as const) {
    const got = localCiSnapshotExit(when);
    expect(got.exitCode, when).toBe(4);
    expect(got.exitCode, when).not.toBe(2);
    expect(got.phrase, when).toBe("container sandbox required");
  }
});
