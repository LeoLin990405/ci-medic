// R29-05 Canon TDD (A1 #6 + A2 #6): a concurrent swap after the ownership check must not be
// overwritten, and a first-publish cleanup unlink that cannot remove the new output must name
// the recoverable path.
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const mockState = vi.hoisted(() => ({
  failPayloadUnlink: false,
  failOutUnlink: false,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actualFs = await importOriginal<typeof import("node:fs")>();
  return {
    ...actualFs,
    unlinkSync: ((path: Parameters<typeof actualFs.unlinkSync>[0]) => {
      const name = String(path);
      if (mockState.failPayloadUnlink && name.endsWith("/payload")) {
        mockState.failPayloadUnlink = false;
        throw Object.assign(new Error("injected payload unlink failure"), { code: "EIO" });
      }
      if (mockState.failOutUnlink && name === "out.json") {
        mockState.failOutUnlink = false;
        throw Object.assign(new Error("injected output unlink failure"), { code: "EIO" });
      }
      return actualFs.unlinkSync(path);
    }) as typeof actualFs.unlinkSync,
  };
});

import { publishUtf8ViaPinnedCwd } from "../../../src/intake/application/pinned-cwd-publish.js";

afterEach(() => {
  mockState.failPayloadUnlink = false;
  mockState.failOutUnlink = false;
});

describe("R29-05 serialized publish ownership and first-publish unlink reporting", () => {
  it("A1 #6: a swap after the ownership check is not overwritten", () => {
    const parent = mkdtempSync(join(tmpdir(), "cimedic-r29-05-swap-"));
    const out = join(parent, "out.json");
    writeFileSync(out, '{"original":1}', { mode: 0o600 });
    try {
      expect(() =>
        publishUtf8ViaPinnedCwd(parent, out, ".staging-r2905", '{"replacement":1}', 0o600, {
          afterOwnershipCheckForTest: () => {
            renameSync(out, `${out}.aside`);
            writeFileSync(out, '{"foreign":1}', { mode: 0o600 });
          },
        }),
      ).toThrow(/output target changed before publish/);
      expect(readFileSync(out, "utf8")).toBe('{"foreign":1}');
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it("A2 #6: a first-publish cleanup unlink failure names the recoverable output path", () => {
    const parent = mkdtempSync(join(tmpdir(), "cimedic-r29-05-unlink-"));
    const out = join(parent, "out.json");
    mockState.failPayloadUnlink = true;
    mockState.failOutUnlink = true;
    try {
      expect(() => publishUtf8ViaPinnedCwd(parent, out, ".staging-r2905", '{"fresh":1}', 0o600)).toThrow(
        /recoverable output remains at/,
      );
      expect(readFileSync(out, "utf8")).toBe('{"fresh":1}');
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});
