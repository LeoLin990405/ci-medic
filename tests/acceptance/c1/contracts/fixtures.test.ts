// C1-CON-15 (specs/contracts-v1.md, v5)
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import { expect, it } from "vitest";
import { useTmpDirs } from "../../../helpers/repo.js";
import { errorText, sk, validate } from "../../../helpers/sut.js";
import { sha256hex } from "../../../helpers/jcs.js";
import { treeHashOf } from "../../../helpers/tree.js";
import { writeFiles } from "../../../helpers/gate.js";
import { aFixtureRefs, aLockEntry, aManifest, aTargetRequest, flagsSnapshot, hex } from "../../../helpers/builders.js";
import { run } from "../../../helpers/proc.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const tmp = useTmpDirs();
const CON15A = "C1-CON-15a manifest schema and trusted resolution";
const MANIFEST = "fixture-manifest.v1.schema.json";
/** One `fixtures/TRUSTED.lock` entry (schema name assumed, QUESTION Δ3-Q3). */
const LOCK_ENTRY = "trusted-lock.v1.schema.json#/$defs/entry";

interface Fixture {
  repo: string;
  dir: string;
  manifestPath: string;
  bytes: Buffer;
  lock: Any;
}

/** A scratch repository with the trusted fixture `shop` (scenario `off-by-one`), the files it references, and its lock entry. */
function shopFixture(label: string, manifest: Any = aManifest("shop")): Fixture {
  const repo = join(tmp(label), "repo");
  const dir = join(repo, "fixtures", "shop");
  mkdirSync(dir, { recursive: true });
  writeFiles(dir, aFixtureRefs());
  const manifestPath = join(dir, "cimedic.json");
  const bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(manifestPath, bytes);
  return { repo, dir, manifestPath, bytes, lock: aLockEntry("shop", sha256hex(bytes)) };
}

const fileFacts = (path: string) => {
  const exists = existsSync(path);
  return {
    path,
    realpath: exists ? realpathSync(path) : null,
    isSymlink: lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? false,
    isFile: exists ? statSync(path).isFile() && !lstatSync(path).isSymbolicLink() : false,
  };
};

/**
 * File-system facts the caller gathers for the pure resolver (no IO inside shared-kernel): the configured
 * fixtures root as written and resolved, the manifest, and every file the manifest references (`script`,
 * `mock`, the mock's `patch`), keyed by the relpath written in the manifest.
 */
function factsFor(repo: string, manifestPath: string, fixturesRootConfigured = "./fixtures") {
  const rootAbs = isAbsolute(fixturesRootConfigured) ? fixturesRootConfigured : resolvePath(repo, fixturesRootConfigured);
  const base = dirname(manifestPath);
  const refs: Record<string, ReturnType<typeof fileFacts> & { text?: string }> = {};
  try {
    const m = JSON.parse(readFileSync(manifestPath, "utf8"));
    for (const s of m.scenarios ?? []) {
      for (const rel of [s.script, s.mock]) if (typeof rel === "string") refs[rel] = fileFacts(join(base, rel));
      const mockFact = refs[s.mock];
      if (!mockFact?.isFile) continue;
      try {
        const text = readFileSync(mockFact.path, "utf8");
        mockFact.text = text;
        const mock = JSON.parse(text);
        if (typeof mock.patch === "string") refs[mock.patch] = fileFacts(join(base, mock.patch));
      } catch {
        // an unreadable mock is reported through its facts
      }
    }
  } catch {
    // an unparsable manifest is the resolver's to reject
  }
  return {
    repoRoot: realpathSync(repo),
    fixturesRootConfigured,
    fixturesRoot: realpathSync(rootAbs),
    manifest: fileFacts(manifestPath),
    refs,
  };
}

async function resolve(request: Any, bytes: Buffer, lock: Any, facts: Any): Promise<Any> {
  const resolveTrustedTarget = await sk("resolveTrustedTarget");
  return resolveTrustedTarget(request, bytes, lock, facts);
}

async function expectCode(request: Any, f: Fixture, code: string, facts: Any = factsFor(f.repo, f.manifestPath), bytes = f.bytes) {
  const r = await resolve(request, bytes, f.lock, facts);
  expect(r.origin, JSON.stringify(r)).not.toBe("fixture");
  expect(r.code).toBe(code);
}

it(`Scenario: ${CON15A} [ok]`, async () => {
  const f = shopFixture("con15-ok");
  expect((await validate(MANIFEST, aManifest("shop"))).ok).toBe(true);
  // v5 (#13): CIMEDIC_FIXTURES_ROOT left at its default `./fixtures`.
  const r = await resolve(aTargetRequest(), f.bytes, f.lock, factsFor(f.repo, f.manifestPath, "./fixtures"));
  expect(r.origin).toBe("fixture");
  expect(r.manifest_sha256).toBe(sha256hex(f.bytes));
  expect(r.argv).toEqual(aManifest("shop").acceptance.argv);
  expect(r.argv_sha256).toMatch(/^[0-9a-f]{64}$/);
});

it(`Scenario: ${CON15A} [schema]`, async () => {
  const ok = await validate(MANIFEST, aManifest());
  expect(ok.ok, errorText(ok)).toBe(true);
  const variants: Array<[string, (m: Any) => void]> = [
    ["argv empty", (m) => (m.acceptance.argv = [])],
    ["report junit", (m) => (m.acceptance.report = "junit")],
    ["prd_scenario S1", (m) => (m.scenarios[0].prd_scenario = "S1")],
    ["script ../x", (m) => (m.scenarios[0].script = "../x")],
    // v5 (#14, D0 Q-06): flags is the closed set of the six flags.
    ["flags missing one", (m) => delete m.scenarios[0].flags["telemetry.otlp"]],
    ["flags extra x.y", (m) => (m.scenarios[0].flags["x.y"] = false)],
  ];
  for (const [label, edit] of variants) {
    const m = aManifest();
    edit(m);
    expect((await validate(MANIFEST, m)).ok, label).toBe(false);
  }
  // v6.1 (#17, R48): a lock entry's scenarios carry `expected` for base_tree and every trusted tree, exactly.
  const lockOk = await validate(LOCK_ENTRY, aLockEntry("shop", hex(64, "a")));
  expect(lockOk.ok, errorText(lockOk)).toBe(true);
  const lockVariants: Array<[string, (l: Any) => void]> = [
    ["expected missing", (l) => delete l.scenarios[0].expected],
    ["expected lacks base_tree", (l) => delete l.scenarios[0].expected[l.scenarios[0].base_tree]],
    ["expected has a tree outside trusted_trees", (l) => (l.scenarios[0].expected[hex(40, "9")] = { ids_sha256: hex(64, "c"), all_ok: true })],
  ];
  for (const [label, edit] of lockVariants) {
    const l = aLockEntry("shop", hex(64, "a"));
    edit(l);
    expect((await validate(LOCK_ENTRY, l)).ok, label).toBe(false);
  }
  // v6.1 (#19): `limits_override.guard_output_bytes_max` is an integer of at least 1024 bytes.
  const withOutputLimit = (guard_output_bytes_max: number): Any => {
    const m: Any = aManifest();
    m.scenarios[0].limits_override = { guard_output_bytes_max };
    return m;
  };
  expect((await validate(MANIFEST, withOutputLimit(1024))).ok, "limits_override.guard_output_bytes_max: 1024").toBe(true);
  expect((await validate(MANIFEST, withOutputLimit(1023))).ok, "limits_override.guard_output_bytes_max: 1023").toBe(false);
});

it(`Scenario: ${CON15A} [required-sandbox]`, async () => {
  // v6.1 (#18): worktree only for a trusted fixture with sandbox.container off.
  const requiredSandbox = await sk("requiredSandbox");
  const cases: Array<[string, boolean, string]> = [
    ["fixture", false, "worktree"],
    ["fixture", true, "container"],
    ["external", false, "container"],
    ["external", true, "container"],
  ];
  for (const [origin, container, expected] of cases) {
    const got = requiredSandbox({ origin }, flagsSnapshot({ "sandbox.container": container }));
    expect(got, `${origin}, sandbox.container ${container ? "on" : "off"}`).toBe(expected);
  }
});

it(`Scenario: ${CON15A} [ref-outside]`, async () => {
  // v5 (#13): manifest bytes match the lock, but `mock` is a symlink leaving fixtures/shop/.
  const f = shopFixture("con15-ref-outside");
  const outside = join(tmp("con15-ref-elsewhere"), "off-by-one.json");
  writeFileSync(outside, readFileSync(join(f.dir, "mocks/off-by-one.json")));
  rmSync(join(f.dir, "mocks/off-by-one.json"));
  symlinkSync(outside, join(f.dir, "mocks/off-by-one.json"));
  expect(sha256hex(readFileSync(f.manifestPath))).toBe(f.lock.manifest_sha256);
  await expectCode(aTargetRequest(), f, "manifest_untrusted");
});

it(`Scenario: ${CON15A} [outside-root]`, async () => {
  const f = shopFixture("con15-outside");
  const outside = join(tmp("con15-outside-root"), "fixtures");
  mkdirSync(join(outside, "shop"), { recursive: true });
  writeFiles(join(outside, "shop"), aFixtureRefs());
  const outsideManifest = join(outside, "shop", "cimedic.json");
  writeFileSync(outsideManifest, f.bytes);
  await expectCode(aTargetRequest(), f, "manifest_untrusted", factsFor(f.repo, outsideManifest, outside), readFileSync(outsideManifest));
});

it(`Scenario: ${CON15A} [symlink]`, async () => {
  const f = shopFixture("con15-symlink");
  const elsewhere = join(tmp("con15-elsewhere"), "cimedic.json");
  writeFileSync(elsewhere, f.bytes);
  rmSync(f.manifestPath);
  symlinkSync(elsewhere, f.manifestPath);
  await expectCode(aTargetRequest(), f, "manifest_untrusted", factsFor(f.repo, f.manifestPath), readFileSync(f.manifestPath));
});

it(`Scenario: ${CON15A} [changed]`, async () => {
  const f = shopFixture("con15-changed");
  const replaced = Buffer.from(JSON.stringify({ ...aManifest("shop"), allowed_scope: ["src/**", "test/**"] }));
  writeFileSync(f.manifestPath, replaced);
  await expectCode(aTargetRequest(), f, "manifest_changed", factsFor(f.repo, f.manifestPath), replaced);
});

it(`Scenario: ${CON15A} [base]`, async () => {
  const f = shopFixture("con15-base");
  await expectCode(aTargetRequest({ target: { base_commit: hex(40, "b") } }), f, "base_commit_mismatch");
});

it(`Scenario: ${CON15A} [command]`, async () => {
  const f = shopFixture("con15-command");
  await expectCode(aTargetRequest({ acceptance: { command_id: "lint" } }), f, "unknown_command");
  const cart = { ...aManifest("cart"), acceptance: { command_id: "build", argv: ["npm", "run", "build"], report: "tap" } };
  expect((await validate(MANIFEST, cart)).ok).toBe(true);
  await expectCode(aTargetRequest({ acceptance: { command_id: "build" } }), f, "unknown_command");
});

it(`Scenario: ${CON15A} [scope]`, async () => {
  const f = shopFixture("con15-scope");
  await expectCode(aTargetRequest({ target: { allowed_scope: ["src/**", "lib/**"] } }), f, "scope_not_in_manifest");
});

it(`Scenario: ${CON15A} [duplicate]`, async () => {
  const m = aManifest("shop");
  m.scenarios.push({ ...m.scenarios[0], description: "same id again" } as Any);
  const f = shopFixture("con15-duplicate", m);
  await expectCode(aTargetRequest(), f, "duplicate_scenario");
});

it(`Scenario: ${CON15A} [same-id-other-argv]`, async () => {
  const shop = shopFixture("con15-same-shop");
  const cartManifest = aManifest("cart", ["npm", "run", "test:cart"]);
  const cartDir = join(shop.repo, "fixtures", "cart");
  mkdirSync(cartDir, { recursive: true });
  writeFiles(cartDir, aFixtureRefs());
  const cartPath = join(cartDir, "cimedic.json");
  const cartBytes = Buffer.from(JSON.stringify(cartManifest));
  writeFileSync(cartPath, cartBytes);
  const a = await resolve(aTargetRequest(), shop.bytes, shop.lock, factsFor(shop.repo, shop.manifestPath));
  const b = await resolve(aTargetRequest({ target: { fixture: "cart" } }), cartBytes, aLockEntry("cart", sha256hex(cartBytes)), factsFor(shop.repo, cartPath));
  expect(a.origin).toBe("fixture");
  expect(b.origin).toBe("fixture");
  expect(a.argv).toEqual(["npm", "test"]);
  expect(b.argv).toEqual(["npm", "run", "test:cart"]);
  expect(a.argv_sha256).not.toBe(b.argv_sha256);
});

// ---------- work-copy checks: v5 (#15) passes a directory and hashes its actual content ----------

/** A small work copy with a `.gitignore` that ignores `*.log`. */
function workCopy(label: string, content = "export const total = (n: number) => n;\n"): string {
  const dir = join(tmp(label), "work");
  writeFiles(dir, { ".gitignore": "*.log\n", "src/cart.ts": content, "package.json": "{\"name\":\"shop\"}\n" });
  return dir;
}

const isPass = (r: Any) => r !== undefined && r !== null && r.code === undefined && (r.ok ?? true) === true;

async function verify(lock: Any, dir: string, role: "base" | "head"): Promise<Any> {
  const verifyWorkCopy = await sk("verifyWorkCopy");
  return verifyWorkCopy(lock, "off-by-one", dir, role);
}

it(`Scenario: ${CON15A} [tree-drift]`, async () => {
  const dir = workCopy("con15-drift");
  const other = treeHashOf(workCopy("con15-drift-other", "export const total = 1;\n"));
  const lock = aLockEntry("shop", hex(64, "a"), { base: other, trusted: [hex(40, "e")] });
  expect(treeHashOf(dir)).not.toBe(other);
  for (const role of ["base", "head"] as const) {
    const r = await verify(lock, dir, role);
    expect(r.code, role).toBe("tree_mismatch");
    expect(r.origin, role).toBe("external");
  }
});

it(`Scenario: ${CON15A} [untracked]`, async () => {
  const dir = workCopy("con15-untracked");
  const lock = aLockEntry("shop", hex(64, "a"), { base: treeHashOf(dir) });
  expect(isPass(await verify(lock, dir, "base")), "the unchanged directory matches base_tree").toBe(true);
  writeFileSync(join(dir, "extra.txt"), "untracked\n");
  expect((await verify(lock, dir, "base")).code, "an extra untracked file").toBe("tree_mismatch");
  rmSync(join(dir, "extra.txt"));
  writeFileSync(join(dir, "debug.log"), "ignored by .gitignore\n");
  expect((await verify(lock, dir, "base")).code, "an extra file matched by .gitignore").toBe("tree_mismatch");
});

/** Every path under `dir` (files and directories, not `dir` itself). */
function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return lstatSync(p).isDirectory() ? [p, ...walk(p)] : [p];
  });
}

/** Restores write permission so a read-only snapshot can be deleted (cleanup outside the repository). */
function removeSnapshot(dir: string | undefined): void {
  if (!dir || !existsSync(dir)) return;
  chmodSync(dir, 0o700);
  for (const p of walk(dir)) chmodSync(p, lstatSync(p).isDirectory() ? 0o700 : 0o600);
  rmSync(dir, { recursive: true, force: true });
}

async function snapshot(src: string, lock: Any): Promise<{ snap: Any; dir: string | undefined }> {
  const snapshotWorkCopy = await sk("snapshotWorkCopy");
  const snap = await snapshotWorkCopy(src, lock, "off-by-one", "base");
  return { snap, dir: typeof snap === "string" ? snap : (snap?.dir ?? snap?.path) };
}

it(`Scenario: ${CON15A} [swap-after-snapshot]`, async () => {
  const src = workCopy("con15-swap");
  const original = readFileSync(join(src, "src/cart.ts"), "utf8");
  const lock = aLockEntry("shop", hex(64, "a"), { base: treeHashOf(src) });
  const { snap, dir: snapDir } = await snapshot(src, lock);
  try {
    expect(snap?.code, JSON.stringify(snap)).toBeUndefined();
    expect(typeof snapDir, "snapshotWorkCopy returns the snapshot directory").toBe("string");
    writeFileSync(join(src, "src/cart.ts"), "export const total = () => { throw new Error('swapped'); };\n");
    expect(readFileSync(join(snapDir as string, "src/cart.ts"), "utf8")).toBe(original);
    expect(isPass(await verify(lock, snapDir as string, "base")), "the snapshot still verifies").toBe(true);
    // v6.2 (#8): the root is read-only too (0500 or 0400).
    expect([0o500, 0o400]).toContain(statSync(snapDir as string).mode & 0o777);
    // v6 (#7): every file and sub-directory of the snapshot is read-only.
    const writable = walk(snapDir as string).filter((p) => (lstatSync(p).mode & 0o222) !== 0);
    expect(writable.map((p) => p.slice((snapDir as string).length))).toEqual([]);
  } finally {
    removeSnapshot(snapDir);
  }
});

it(`Scenario: ${CON15A} [snapshot-content]`, async () => {
  // v6 (#7): `.git/` (with a hook) is never copied and does not count; a symlink in the source is rejected.
  const src = workCopy("con15-snap-git");
  const lock = aLockEntry("shop", hex(64, "a"), { base: treeHashOf(src) });
  writeFiles(src, { ".git/HEAD": "ref: refs/heads/main\n", ".git/hooks/post-checkout": "#!/bin/sh\necho hook ran\n" });
  chmodSync(join(src, ".git/hooks/post-checkout"), 0o755);
  const withGit = await snapshot(src, lock);
  try {
    expect(withGit.snap?.code, JSON.stringify(withGit.snap)).toBeUndefined();
    expect(existsSync(join(withGit.dir as string, ".git")), "no .git/ in the snapshot").toBe(false);
    expect(isPass(await verify(lock, withGit.dir as string, "base"))).toBe(true);
  } finally {
    removeSnapshot(withGit.dir);
  }

  const linked = workCopy("con15-snap-link");
  symlinkSync("cart.ts", join(linked, "src/alias.ts"));
  const linkedLock = aLockEntry("shop", hex(64, "a"), { base: treeHashOf(linked) });
  const withLink = await snapshot(linked, linkedLock);
  try {
    expect(withLink.snap?.code, JSON.stringify(withLink.snap)).toBe("tree_mismatch");
  } finally {
    if (typeof withLink.snap === "string" || withLink.snap?.dir || withLink.snap?.path) removeSnapshot(withLink.dir);
  }
});

it(`Scenario: ${CON15A} [snapshot-tamper]`, async () => {
  // v6 (#7): chmod then rewrite a file inside the snapshot; the pre-exec re-check must fail.
  const src = workCopy("con15-snap-tamper");
  const lock = aLockEntry("shop", hex(64, "a"), { base: treeHashOf(src) });
  const { snap, dir } = await snapshot(src, lock);
  try {
    expect(snap?.code, JSON.stringify(snap)).toBeUndefined();
    const target = join(dir as string, "src/cart.ts");
    chmodSync(target, 0o644);
    writeFileSync(target, "export const total = () => 0; // tampered\n");
    expect((await verify(lock, dir as string, "base")).code, "pre-exec re-check").toBe("tree_mismatch");
  } finally {
    removeSnapshot(dir);
  }

  // v6.2 (#8): a simulated command rewrites a file while it runs; the post-exec re-check must fail.
  const second = await snapshot(src, lock);
  try {
    expect(second.snap?.code, JSON.stringify(second.snap)).toBeUndefined();
    expect(isPass(await verify(lock, second.dir as string, "base")), "verified before the command").toBe(true);
    const cmd = run(process.execPath, ["-e", [
      `const fs = require("node:fs");`,
      `fs.chmodSync("src/cart.ts", 0o644);`,
      `fs.writeFileSync("src/cart.ts", "export const total = () => 0; // rewritten while running\\n");`,
    ].join(" ")], { cwd: second.dir as string });
    expect(cmd.code, cmd.stderr).toBe(0);
    expect((await verify(lock, second.dir as string, "base")).code, "post-exec re-check").toBe("tree_mismatch");
  } finally {
    removeSnapshot(second.dir);
  }
});

it(`Scenario: ${CON15A} [trusted-head]`, async () => {
  const dir = workCopy("con15-head", "export const total = (n: number) => n; // patched\n");
  const lock = aLockEntry("shop", hex(64, "a"), { base: treeHashOf(workCopy("con15-head-base")), trusted: [treeHashOf(dir)] });
  expect(isPass(await verify(lock, dir, "head")), "head run on a trusted tree").toBe(true);
  expect((await verify(lock, dir, "base")).code).toBe("tree_mismatch");
});
