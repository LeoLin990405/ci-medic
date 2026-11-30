import fs, { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { synth } from "../../helpers/synth.js";
import { DB_CASE_MS, loadFactory, storeConfig, useC2, type Any } from "../../helpers/c2/store.js";
import { expectFailure, makeGoal, tableCount } from "../../helpers/c2/workflow.js";

const c2 = useC2();
const rows = (names: string[]) => names.map((row) => ({ row }));
const blobPath = (dir: string, sha: string) => join(dir, "blobs", sha.slice(0, 2), sha);
const text = async (store: Any, goal: string, sha: string) => Buffer.from(await store.getArtifact(goal, sha)).toString("utf8");

function changeOneByte(path: string): void {
  const bytes = readFileSync(path);
  bytes[0] ^= 1;
  const mode = statSync(path).mode & 0o777;
  chmodSync(path, mode | 0o200);
  try {
    writeFileSync(path, bytes);
  } finally {
    chmodSync(path, mode);
  }
}

const STORE = "C2-ART-01a storing artifacts";
it.each(rows(["once", "kind", "redacted", "oversize", "two-goals", "blob-only"]))(`Scenario: ${STORE} [$row]`, async ({ row }) => {
  const secret = synth.known(`art01-${row}`);
  const ctx = await c2.setup({ knownSecrets: [secret] });
  const g = await makeGoal(ctx);
  if (row === "oversize") {
    await expectFailure("InvalidEvent", () => ctx.store.putArtifact(g.id, "ci_log", Buffer.alloc(10 * 1024 * 1024 + 1, 120)));
    expect(await tableCount(ctx, "artifacts")).toBe(0);
    return;
  }
  const content = row === "redacted" ? `token ${secret}` : `artifact ${row}`;
  if (row === "blob-only") {
    const put = await ctx.store.putBlob(Buffer.from(content));
    expect(await ctx.store.getArtifact(g.id, put.sha256)).toBeNull();
    return;
  }
  const first = await ctx.store.putArtifact(g.id, row === "kind" ? "worker_output" : "ci_log", Buffer.from(content));
  if (row === "kind") await expectFailure("InvalidEvent", () => ctx.store.putArtifact(g.id, "unknown", Buffer.from("x")));
  if (row === "once") {
    const second = await ctx.store.putArtifact(g.id, "ci_log", Buffer.from(content));
    expect(second.sha256).toBe(first.sha256);
    expect(second.duplicate).toBe(true);
    expect(existsSync(blobPath(ctx.dataDir, first.sha256))).toBe(true);
  }
  if (row === "redacted") {
    expect(readFileSync(blobPath(ctx.dataDir, first.sha256), "utf8")).not.toContain(secret);
    const { createHash } = await import("node:crypto");
    expect(first.sha256).toBe(createHash("sha256").update(readFileSync(blobPath(ctx.dataDir, first.sha256))).digest("hex"));
  }
  if (row === "two-goals") {
    const other = await makeGoal(ctx);
    await ctx.store.putArtifact(other.id, "ci_log", Buffer.from(content));
    expect(await tableCount(ctx, "artifact_refs")).toBe(2);
    expect(await text(ctx.store, g.id, first.sha256)).toBe(content);
    expect(await text(ctx.store, other.id, first.sha256)).toBe(content);
  }
}, DB_CASE_MS);

const READ = "C2-ART-02a read outcomes";
it.each(rows(["other-goal", "missing", "malformed", "corrupted", "symlink", "db-down", "other-tenant", "dir-perms"]))(`Scenario: ${READ} [$row]`, async ({ row }) => {
  const ctx = await c2.setup({ noStart: row === "dir-perms" });
  if (row === "db-down") {
    const F = await loadFactory();
    const url = new URL(ctx.db.appUrl);
    url.port = "1";
    const store = F.create("postgres", storeConfig({ appUrl: url.toString() }, { dataDir: ctx.dataDir }));
    await expectFailure("StoreUnavailable", () => store.getArtifact("g_01JD00000000000000000000A1", "a".repeat(64)));
    return;
  }
  if (row === "malformed") {
    const lstat = vi.spyOn(fs, "lstatSync");
    const open = vi.spyOn(fs, "openSync");
    const read = vi.spyOn(fs, "readFileSync");
    try {
      for (const sha of ["../../etc/passwd", "A".repeat(64), "a".repeat(63)]) await expectFailure("InvalidEvent", () => ctx.store.getArtifact("g_01JD00000000000000000000A1", sha));
      expect({ lstat: lstat.mock.calls.length, open: open.mock.calls.length, read: read.mock.calls.length }).toEqual({ lstat: 0, open: 0, read: 0 });
    } finally { lstat.mockRestore(); open.mockRestore(); read.mockRestore(); }
    return;
  }
  if (row === "dir-perms") {
    mkdirSync(join(ctx.dataDir, "blobs"), { recursive: true });
    chmodSync(join(ctx.dataDir, "blobs"), 0o777);
    const e = await expectFailure("blobs directory permissions too wide", () => ctx.store.start());
    expect(e.error.exitCode ?? e.error.exit_code).toBe(78);
    return;
  }
  const g = await makeGoal(ctx);
  const other = await makeGoal(ctx);
  const put = await ctx.store.putArtifact(g.id, "ci_log", Buffer.from("referenced"));
  const path = blobPath(ctx.dataDir, put.sha256);
  if (row === "other-goal") {
    expect(await ctx.store.getArtifact(other.id, put.sha256)).toBeNull();
    expect(await text(ctx.store, g.id, put.sha256)).toBe("referenced");
  } else if (row === "missing") {
    rmSync(path);
    expect(await ctx.store.getArtifact(g.id, put.sha256)).toBeNull();
  } else if (row === "corrupted") {
    changeOneByte(path);
    await expectFailure("ArtifactCorrupt", () => ctx.store.getArtifact(g.id, put.sha256));
  } else if (row === "symlink") {
    const outside = join(c2.tmp("outside"), "target");
    writeFileSync(outside, "outside");
    rmSync(path);
    symlinkSync(outside, path);
    await expectFailure("ArtifactCorrupt", () => ctx.store.getArtifact(g.id, put.sha256));
  } else if (row === "other-tenant") {
    const tenant = await ctx.open({ tenant: "t2", hostId: "tenant-b", hooks: {} });
    expect(await tenant.getArtifact(g.id, put.sha256)).toBeNull();
  }
}, DB_CASE_MS);

const REPAIR = "C2-ART-03a repair and recovery";
it.each(rows(["missing", "corrupt", "before-rename", "after-rename", "other-host", "shared", "gc-vs-create"]))(`Scenario: ${REPAIR} [$row]`, async ({ row }) => {
  const ctx = await c2.setup(row === "other-host" ? { hostId: "ha" } : {});
  const g = await makeGoal(ctx);
  if (row === "gc-vs-create") {
    const put = await ctx.store.putBlob(Buffer.from("leased"));
    await ctx.db.owner.query(`UPDATE blob_leases SET leased_until = clock_timestamp() - interval '1 second' WHERE sha256 = '${put.sha256}'`);
    await ctx.store.reclaimBlobs();
    const args = { evidence: [`artifact:${put.sha256}`], artifacts: [{ kind: "ci_log" as const, sha256: put.sha256 }] };
    await expectFailure("artifact_missing", () => makeGoal(ctx, args));
    await ctx.store.putBlob(Buffer.from("leased"));
    const committed = await makeGoal(ctx, args);
    let entered!: () => void;
    const waiting = new Promise<void>((r) => { entered = r; });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const second = await ctx.store.putBlob(Buffer.from("second"));
    await ctx.db.owner.query(`UPDATE blob_leases SET leased_until = clock_timestamp() - interval '1 second' WHERE sha256 = '${second.sha256}'`);
    ctx.hooks.beforeBlobReclaim = async () => { entered(); await gate; };
    const reclaim = ctx.store.reclaimBlobs();
    await waiting;
    const other = await makeGoal(ctx, { evidence: [`artifact:${second.sha256}`], artifacts: [{ kind: "ci_log", sha256: second.sha256 }] });
    release();
    await reclaim;
    expect(await text(ctx.store, other.id, second.sha256)).toBe("second");
    expect(committed).toBeTruthy();
    return;
  }
  if (row === "other-host") {
    let entered!: () => void;
    const waiting = new Promise<void>((r) => { entered = r; });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    ctx.hooks.beforeArtifactRename = async () => { entered(); await gate; };
    const putting = ctx.store.putArtifact(g.id, "ci_log", Buffer.from("host a"));
    const blobs = join(ctx.dataDir, "blobs");
    await Promise.race([
      waiting,
      putting.then(() => { throw new Error("fixture put returned without entering its staging barrier"); }),
    ]);
    let opening: Promise<Any> | undefined;
    try {
      const names = readdirSync(blobs, { recursive: true }).map(String);
      const activeTemp = names.find((name) => basename(name).startsWith(".tmp-ha-"));
      if (activeTemp === undefined) throw new Error("fixture host A did not stage a temporary blob");
      const deadTemp = join(blobs, dirname(activeTemp), ".tmp-hb-999999-dead");
      writeFileSync(deadTemp, "dead", { mode: 0o600 });
      opening = ctx.open({ hostId: "hb", hooks: {} });
      void opening.catch(() => undefined);
      await expect.poll(() => existsSync(deadTemp), { timeout: 2000 }).toBe(false);
      expect(existsSync(join(blobs, activeTemp))).toBe(true);
    } finally {
      release();
      await Promise.all([putting, opening]);
    }
    expect(await text(ctx.store, g.id, (await putting).sha256)).toBe("host a");
    return;
  }
  if (row === "shared") {
    const put = await ctx.store.putArtifact(g.id, "ci_log", Buffer.from("shared"));
    const other = await ctx.open({ hostId: "host-b", hooks: {} });
    expect(await text(other, g.id, put.sha256)).toBe("shared");
    return;
  }
  const put = await ctx.store.putArtifact(g.id, "ci_log", Buffer.from("repairable"));
  const path = blobPath(ctx.dataDir, put.sha256);
  if (row === "missing" || row === "corrupt") {
    if (row === "missing") rmSync(path);
    else changeOneByte(path);
    const again = await ctx.store.putArtifact(g.id, "ci_log", Buffer.from("repairable"));
    expect(again.duplicate).toBe(true);
    expect(await text(ctx.store, g.id, put.sha256)).toBe("repairable");
    return;
  }
  ctx.hooks[row === "before-rename" ? "beforeArtifactRename" : "afterArtifactRename"] = async () => { throw new Error(`injected ${row}`); };
  const newGoal = await makeGoal(ctx);
  await expectFailure(`injected ${row}`, () => ctx.store.putArtifact(newGoal.id, "ci_log", Buffer.from("interrupted")));
  const sha = (await import("../../helpers/c2/builders.js")).sha256("interrupted");
  expect(await ctx.store.getArtifact(newGoal.id, sha)).toBeNull();
  if (row === "before-rename") expect(existsSync(blobPath(ctx.dataDir, sha))).toBe(false);
  delete ctx.hooks[row === "before-rename" ? "beforeArtifactRename" : "afterArtifactRename"];
  if (row === "after-rename") {
    await ctx.store.putArtifact(newGoal.id, "ci_log", Buffer.from("interrupted"));
    expect(await text(ctx.store, newGoal.id, sha)).toBe("interrupted");
  }
}, DB_CASE_MS);
