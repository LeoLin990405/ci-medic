// R22-07: C2_OFFLOOP_STALL_MS and C2_OFFLOOP_HANG are test fault switches.
// A production process ignores them.
import { expect, it } from "vitest";
import { importAllOrFail } from "../../helpers/importOrFail.js";

it("R22-07 production ignores off-loop stall and hang fault switches", async () => {
  const { offloopHang, offloopShortWrite, offloopStallMs } = await importAllOrFail<
    { offloopStallMs: () => number; offloopHang: () => boolean; offloopShortWrite: () => boolean }
  >("src/infra/store/postgres/offloop-stall.ts", ["offloopStallMs", "offloopHang", "offloopShortWrite"]);
  const previousEnv = process.env["NODE_ENV"];
  const previousStall = process.env["C2_OFFLOOP_STALL_MS"];
  const previousHang = process.env["C2_OFFLOOP_HANG"];
  const previousShort = process.env["C2_OFFLOOP_SHORT"];
  try {
    process.env["C2_OFFLOOP_STALL_MS"] = "5000";
    process.env["C2_OFFLOOP_HANG"] = "1";
    process.env["C2_OFFLOOP_SHORT"] = "1";
    process.env["NODE_ENV"] = "production";
    expect(offloopStallMs()).toBe(0);
    expect(offloopHang()).toBe(false);
    expect(offloopShortWrite()).toBe(false);
    process.env["NODE_ENV"] = "test";
    expect(offloopStallMs()).toBe(5000);
    expect(offloopHang()).toBe(true);
    expect(offloopShortWrite()).toBe(true);
  } finally {
    if (previousEnv === undefined) delete process.env["NODE_ENV"];
    else process.env["NODE_ENV"] = previousEnv;
    if (previousStall === undefined) delete process.env["C2_OFFLOOP_STALL_MS"];
    else process.env["C2_OFFLOOP_STALL_MS"] = previousStall;
    if (previousHang === undefined) delete process.env["C2_OFFLOOP_HANG"];
    else process.env["C2_OFFLOOP_HANG"] = previousHang;
    if (previousShort === undefined) delete process.env["C2_OFFLOOP_SHORT"];
    else process.env["C2_OFFLOOP_SHORT"] = previousShort;
  }
});
