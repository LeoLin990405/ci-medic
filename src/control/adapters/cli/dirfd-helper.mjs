// Fixed child for identity-checked leaf directory ops. The parent spawns this with process.execPath
// and an empty environment, inheriting the directory it has already chdir'd into. The child checks
// that "." is the caller's (dev, ino), then touches only a single-segment leaf.
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";

const LEAF_RE = /^[A-Za-z0-9._-]{1,80}$/;
const DIR_FLAGS = constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0);
const OPEN_FLAGS =
  constants.O_WRONLY |
  constants.O_CREAT |
  constants.O_EXCL |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);

const F_GETFD = 1;
const F_SETFD = 2;
const FD_CLOEXEC = 1;

function loadFcntl() {
  try {
    const suppress = () => {};
    process.on("warning", suppress);
    try {
      const ffi = createRequire(import.meta.url)("node:ffi");
      const libraryPath =
        process.platform === "darwin" ? "/usr/lib/system/libsystem_kernel.dylib" : "libc.so.6";
      const handle = ffi.dlopen(libraryPath, {
        __fcntl: { arguments: ["int32", "int32", "int32"], return: "int32" },
        fcntl: { arguments: ["int32", "int32", "int32"], return: "int32" },
      });
      const fn = handle.functions.__fcntl ?? handle.functions.fcntl;
      return typeof fn === "function" ? fn : null;
    } finally {
      process.removeListener("warning", suppress);
    }
  } catch {
    return null;
  }
}

const fcntlFn = loadFcntl();

function clearCloexecOrFail(fd) {
  if (fcntlFn === null) fail("EIO", "fcntl unavailable");
  const flags = fcntlFn(fd, F_GETFD, 0);
  if (flags < 0 || fcntlFn(fd, F_SETFD, flags & ~FD_CLOEXEC) < 0) fail("EIO", "fcntl clear failed");
  const after = fcntlFn(fd, F_GETFD, 0);
  if (after < 0 || (after & FD_CLOEXEC) !== 0) fail("EIO", "fcntl verify failed");
}

function restoreSwappedLeaf(name, swapWith) {
  try {
    renameSync(`./${name}`, swapWith);
  } catch {
    // Put the outside directory back on its original path before reporting the mismatch.
  }
  try {
    renameSync(`./${name}.aside`, `./${name}`);
  } catch {
    // The directory created in this call is restored when it is still parked aside.
  }
}

function fail(code, error) {
  process.stdout.write(JSON.stringify({ ok: false, code, error }));
  process.exit(1);
}

function assertLeaf(name) {
  if (typeof name !== "string" || !LEAF_RE.test(name) || name === "." || name === "..") {
    fail("EINVAL", "refusing unsafe directory entry");
  }
}

function expectPair(value, label) {
  if (!value || typeof value.dev !== "number" || typeof value.ino !== "number") {
    fail("EINVAL", `missing directory identity: ${label}`);
  }
  return value;
}

function enter(expect) {
  const st = lstatSync(".");
  if (st.isSymbolicLink() || !st.isDirectory() || st.dev !== expect.dev || st.ino !== expect.ino) {
    fail("ESTALE", "directory identity mismatch");
  }
}

function reply(body) {
  process.stdout.write(JSON.stringify({ ok: true, ...body }));
}

// R34-05: a leaf is never unlinked by name after a separate check. The name is first moved to a
// private quarantine, the MOVED inode is verified, and only the proven inode is unlinked. A foreign
// inode swapped into the name is put back (no-overwrite) or left quarantined, never deleted.
let quarantineSeq = 0;
function quarantineName() {
  quarantineSeq += 1;
  return `.q.${process.pid}.${Date.now().toString(36)}.${quarantineSeq}`;
}

function statLstat(path) {
  return lstatSync(path);
}

function assertParentIdentity(expected) {
  const up = statLstat("..");
  if (
    up.isSymbolicLink() ||
    !up.isDirectory() ||
    up.dev !== expected.dev ||
    up.ino !== expected.ino
  ) {
    fail("ESTALE", "parent directory identity mismatch");
  }
}

function quarantineUnlink(name, expected) {
  assertLeaf(name);
  const moved = quarantineName();
  try {
    renameSync(`./${name}`, `./${moved}`);
  } catch (err) {
    if (err && err.code === "ENOENT") fail("ENOENT", "leaf is already absent");
    throw err;
  }
  const st = statLstat(`./${moved}`);
  if (st.isSymbolicLink() || !st.isFile() || st.dev !== expected.dev || st.ino !== expected.ino) {
    // A foreign inode was swapped in between the caller's check and this move. Restore it under
    // its original name without overwriting anything; if the name is occupied, keep it quarantined.
    let restoreError = null;
    try {
      linkSync(`./${moved}`, `./${name}`);
      unlinkSync(`./${moved}`);
    } catch (err) {
      restoreError = err;
      // A concurrent entry owns the name now; the foreign inode still survives at `moved`.
    }
    fail("ESTALE", `refusing to unlink a foreign inode${restoreError ? `: ${restoreError.message}` : ""}`);
  }
  unlinkSync(`./${moved}`);
}

let req;
try {
  req = JSON.parse(readFileSync(0, "utf8"));
} catch {
  fail("EINVAL", "helper request is not JSON");
}

try {
  const op = req.op;
  if (op === "mkdir") {
    enter(expectPair(req.expect, "parent"));
    assertLeaf(req.name);
    const parentFd = openSync(".", DIR_FLAGS);
    try {
      mkdirSync(`./${req.name}`, { mode: 0o700 });
      const created = lstatSync(`./${req.name}`);
      if (req.swapAt === "before-open" && typeof req.swapWith === "string") {
        renameSync(`./${req.name}`, `./${req.name}.aside`);
        renameSync(req.swapWith, `./${req.name}`);
      }
      const fd = openSync(`./${req.name}`, DIR_FLAGS);
      const opened = fstatSync(fd);
      const heldParent = fstatSync(parentFd);
      if (
        opened.isSymbolicLink() ||
        !opened.isDirectory() ||
        opened.dev !== created.dev ||
        opened.ino !== created.ino ||
        heldParent.dev !== req.expect.dev ||
        heldParent.ino !== req.expect.ino ||
        !heldParent.isDirectory()
      ) {
        closeSync(fd);
        if (req.swapAt === "before-open" && typeof req.swapWith === "string") {
          restoreSwappedLeaf(req.name, req.swapWith);
        }
        fail("ESTALE", "directory identity mismatch");
      }
      if (req.swapAt === "after-mkdir" && typeof req.swapWith === "string") {
        renameSync(`./${req.name}`, `./${req.name}.aside`);
        renameSync(req.swapWith, `./${req.name}`);
        const swapped = lstatSync(`./${req.name}`);
        const mismatch = swapped.dev !== opened.dev || swapped.ino !== opened.ino || swapped.isSymbolicLink();
        restoreSwappedLeaf(req.name, req.swapWith);
        if (mismatch) {
          closeSync(fd);
          fail("ESTALE", "directory identity mismatch");
        }
      }
      const pathSt = lstatSync(`./${req.name}`);
      if (
        pathSt.isSymbolicLink() ||
        !pathSt.isDirectory() ||
        pathSt.dev !== opened.dev ||
        pathSt.ino !== opened.ino
      ) {
        closeSync(fd);
        fail("ESTALE", "directory identity mismatch");
      }
      fchmodSync(fd, 0o700);
      const st = fstatSync(fd);
      closeSync(fd);
      reply({ dev: st.dev, ino: st.ino });
    } finally {
      try {
        closeSync(parentFd);
      } catch {
        // already closed on the failure path
      }
    }
  } else if (op === "assertIdentity") {
    enter(expectPair(req.expect, "dir"));
    reply({});
  } else if (op === "writeFile") {
    enter(expectPair(req.expect, "dir"));
    assertLeaf(req.name);
    const buf = Buffer.from(typeof req.content_b64 === "string" ? req.content_b64 : "", "base64");
    const fd = openSync(`./${req.name}`, OPEN_FLAGS, typeof req.mode === "number" ? req.mode : 0o644);
    try {
      let off = 0;
      while (off < buf.length) {
        const n = writeSync(fd, buf, off, buf.length - off);
        if (n <= 0) fail("EIO", "short write");
        off += n;
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    reply({});
  } else if (op === "rename") {
    enter(expectPair(req.expect, "dir"));
    assertLeaf(req.fromName);
    assertLeaf(req.toName);
    const src = lstatSync(`./${req.fromName}`);
    if (src.isSymbolicLink()) fail("ELOOP", "refusing to rename a symlink");
    try {
      const dest = lstatSync(`./${req.toName}`);
      if (dest.isSymbolicLink()) fail("ELOOP", "refusing to rename onto a symlink");
    } catch (err) {
      if (!err || err.code !== "ENOENT") throw err;
    }
    renameSync(`./${req.fromName}`, `./${req.toName}`);
    reply({});
  } else if (op === "renameToParent") {
    const stage = expectPair(req.expect, "stage");
    const parent = expectPair(req.parent, "parent");
    enter(stage);
    assertLeaf(req.name);
    assertLeaf(req.destName);
    // R33-04: pin BOTH ends. The Node helper verifies stage "." and ".." identities,
    // then execs a fresh Python process (no nested child) that performs renameat via
    // src_dir_fd/dst_dir_fd. A caller timeout therefore kills and reaps the process
    // that actually renames, before the caller inspects disk state.
    const stageFd = openSync(".", DIR_FLAGS);
    const parentFd = openSync("..", DIR_FLAGS);
    let execFailed = false;
    try {
      const heldStage = fstatSync(stageFd);
      const heldParent = fstatSync(parentFd);
      if (
        heldStage.isSymbolicLink() ||
        !heldStage.isDirectory() ||
        heldStage.dev !== stage.dev ||
        heldStage.ino !== stage.ino ||
        heldParent.isSymbolicLink() ||
        !heldParent.isDirectory() ||
        heldParent.dev !== parent.dev ||
        heldParent.ino !== parent.ino
      ) {
        fail("ESTALE", "directory identity mismatch");
      }
      if (req.swapAt === "after-parent-check" && typeof req.swapWith === "string") {
        const stageAbs = process.cwd();
        const parked = join(req.swapWith, `.parked-${basename(stageAbs)}`);
        renameSync(stageAbs, parked);
        let upDev = -1;
        let upIno = -1;
        try {
          const movedParent = lstatSync(dirname(parked));
          upDev = movedParent.dev;
          upIno = movedParent.ino;
        } catch {
          upDev = -1;
        }
        renameSync(parked, stageAbs);
        if (upDev !== heldParent.dev || upIno !== heldParent.ino) {
          fail("ESTALE", "parent directory identity mismatch");
        }
      }
      const src = lstatSync(`./${req.name}`);
      if (src.isSymbolicLink()) {
        fail("ELOOP", "refusing to rename a symlink");
      }
      const swap = req.replaceDest === true && typeof req.swapWith === "string" ? req.swapWith : "";
      // Node opens descriptors O_CLOEXEC by default; the exec'd Python rename process
      // needs both directory descriptors, so clear and verify FD_CLOEXEC first.
      clearCloexecOrFail(stageFd);
      clearCloexecOrFail(parentFd);
      const py = [
        "import errno, json, os, stat, sys, time",
        "src, dest, swap = sys.argv[1], sys.argv[2], sys.argv[3]",
        "stage_fd, parent_fd = int(sys.argv[4]), int(sys.argv[5])",
        "stall_ms = int(sys.argv[6])",
        "drop_reply = sys.argv[7] == '1'",
        "try:",
        "    sst = os.lstat(src, dir_fd=stage_fd)",
        "    if stat.S_ISLNK(sst.st_mode):",
        "        raise OSError(errno.ELOOP, 'symlink')",
        "    try:",
        "        dst = os.lstat(dest, dir_fd=parent_fd)",
        "    except FileNotFoundError:",
        "        dst = None",
        "    if dst is not None and stat.S_ISLNK(dst.st_mode):",
        "        raise OSError(errno.ELOOP, 'symlink')",
        "    os.rename(src, dest, src_dir_fd=stage_fd, dst_dir_fd=parent_fd)",
        "    if swap:",
        "        os.rename(dest, dest + '.displaced', src_dir_fd=parent_fd, dst_dir_fd=parent_fd)",
        "        os.rename(swap, dest, dst_dir_fd=parent_fd)",
        "    marker = sys.argv[8]",
        "    if marker:",
        "        with open(marker, 'w') as _mf:",
        "            _mf.write('RENAMED')",
        "    if stall_ms > 0:",
        "        time.sleep(stall_ms / 1000.0)",
        "    if drop_reply:",
        "        sys.exit(0)",
        "except OSError as e:",
        "    code = 'ELOOP' if e.errno == errno.ELOOP else 'EIO'",
        "    sys.stdout.write(json.dumps({'ok': False, 'code': code, 'error': str(e)}))",
        "    sys.stdout.flush()",
        "    sys.exit(1)",
        "sys.stdout.write('{\"ok\":true}')",
        "sys.stdout.flush()",
      ].join("\n");
      try {
        process.execve(
          "/usr/bin/python3",
          [
            "python3",
            "-I",
            "-S",
            "-c",
            py,
            req.name,
            req.destName,
            swap,
            String(stageFd),
            String(parentFd),
            String(typeof req.stallAfterRenameMs === "number" ? req.stallAfterRenameMs : 0),
            req.dropReply === true ? "1" : "0",
            typeof req.renameDoneMarker === "string" ? req.renameDoneMarker : "",
          ],
          { PATH: "/usr/bin:/bin", LANG: "C", NODE_ENV: process.env.NODE_ENV ?? "test" },
        );
      } catch (err) {
        execFailed = true;
        fail(err && err.code ? String(err.code) : "EIO", err instanceof Error ? err.message : "rename helper exec failed");
      }
    } finally {
      if (execFailed) {
        try {
          closeSync(stageFd);
        } catch {
          // ignore
        }
        try {
          closeSync(parentFd);
        } catch {
          // ignore
        }
      }
    }
    reply({});
  } else if (op === "linkToParent") {
    const stage = expectPair(req.expect, "stage");
    const parent = expectPair(req.parent, "parent");
    enter(stage);
    assertLeaf(req.name);
    assertLeaf(req.destName);
    assertParentIdentity(parent);
    const src = lstatSync(`./${req.name}`);
    if (src.isSymbolicLink() || !src.isFile()) fail("ELOOP", "refusing to link a non-regular source");
    if (req.expected && (src.dev !== req.expected.dev || src.ino !== req.expected.ino)) {
      fail("ESTALE", "staged source inode changed");
    }
    if (req.swapAt === "before-link" && typeof req.swapWith === "string") {
      // A concurrent writer lands a foreign file at the destination AFTER the caller's check.
      renameSync(req.swapWith, `../${req.destName}`);
    }
    try {
      // link(2) is the atomic non-overwriting create: EEXIST instead of clobbering a target.
      linkSync(`./${req.name}`, `../${req.destName}`);
    } catch (err) {
      const code = err && err.code ? String(err.code) : "EIO";
      fail(code, `non-overwriting install failed (${code})`);
    }
    const linked = lstatSync(`../${req.destName}`);
    if (linked.isSymbolicLink() || !linked.isFile() || linked.dev !== src.dev || linked.ino !== src.ino) {
      fail("ESTALE", "installed inode does not match the staged source");
    }
    if (typeof req.renameDoneMarker === "string" && req.renameDoneMarker.length > 0) {
      try {
        writeFileSync(req.renameDoneMarker, "RENAMED", { mode: 0o600 });
      } catch {
        fail("EIO", "install completion marker write failed");
      }
    }
    if (req.swapAt === "after-link" && typeof req.swapWith === "string") {
      renameSync(`../${req.destName}`, `../${req.destName}.displaced`);
      renameSync(req.swapWith, `../${req.destName}`);
    }
    if (typeof req.stallAfterRenameMs === "number" && req.stallAfterRenameMs > 0) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, req.stallAfterRenameMs);
    }
    if (req.dropReply === true) process.exit(0);
    reply({});
  } else if (op === "moveToBackup") {
    enter(expectPair(req.expect, "dir"));
    assertLeaf(req.name);
    assertLeaf(req.bak);
    const expected = expectPair(req.expected, "expected");
    const cur = lstatSync(`./${req.name}`);
    if (cur.isSymbolicLink() || !cur.isFile() || cur.dev !== expected.dev || cur.ino !== expected.ino) {
      fail("ESTALE", "backup source inode changed");
    }
    try {
      linkSync(`./${req.name}`, `./${req.bak}`);
    } catch (err) {
      fail(err && err.code ? String(err.code) : "EIO", "refusing to overwrite an existing backup");
    }
    const bakStat = lstatSync(`./${req.bak}`);
    if (bakStat.isSymbolicLink() || !bakStat.isFile() || bakStat.dev !== expected.dev || bakStat.ino !== expected.ino) {
      // The link captured a foreign inode; keep that hardlink (never delete it) and fail closed.
      fail("ESTALE", "backup link does not match the recorded inode");
    }
    const moved = quarantineName();
    try {
      renameSync(`./${req.name}`, `./${moved}`);
    } catch (err) {
      if (err && err.code === "ENOENT") fail("ESTALE", "backup source disappeared");
      throw err;
    }
    const movedStat = lstatSync(`./${moved}`);
    if (movedStat.isSymbolicLink() || !movedStat.isFile() || movedStat.dev !== expected.dev || movedStat.ino !== expected.ino) {
      // A foreign inode was swapped into the leaf. Restore it and keep the recorded old inode in
      // the backup hardlink so neither file is lost; the caller keeps the journal for recovery.
      try {
        linkSync(`./${moved}`, `./${req.name}`);
        unlinkSync(`./${moved}`);
      } catch {
        // The name is occupied; the foreign inode survives at `moved`.
      }
      fail("ESTALE", "backup move refused a foreign inode");
    }
    unlinkSync(`./${moved}`);
    reply({});
  } else if (op === "restoreBackup") {
    enter(expectPair(req.expect, "dir"));
    assertLeaf(req.bak);
    assertLeaf(req.name);
    const expected = expectPair(req.expected, "expected");
    const bakStat = lstatSync(`./${req.bak}`);
    if (bakStat.isSymbolicLink() || !bakStat.isFile() || bakStat.dev !== expected.dev || bakStat.ino !== expected.ino) {
      fail("ESTALE", "backup inode does not match the recorded source");
    }
    if (req.swapAt === "before-link" && typeof req.swapWith === "string") {
      renameSync(req.swapWith, `./${req.name}`);
    }
    try {
      // link(2) is the atomic non-overwriting restore: never replace a concurrent target.
      linkSync(`./${req.bak}`, `./${req.name}`);
    } catch (err) {
      const code = err && err.code ? String(err.code) : "EIO";
      fail(code, `non-overwriting backup restore failed (${code})`);
    }
    const restored = lstatSync(`./${req.name}`);
    if (restored.isSymbolicLink() || !restored.isFile() || restored.dev !== expected.dev || restored.ino !== expected.ino) {
      fail("ESTALE", "restored inode does not match the backup");
    }
    quarantineUnlink(req.bak, expected);
    reply({});
  } else if (op === "unlinkIfInode") {
    enter(expectPair(req.expect, "dir"));
    assertLeaf(req.name);
    const expected = expectPair(req.expected, "expected");
    const st = lstatSync(`./${req.name}`);
    if (st.isSymbolicLink() || st.isFile() === false || st.dev !== expected.dev || st.ino !== expected.ino) {
      fail("ESTALE", "refusing to unlink a foreign inode");
    }
    if (req.swapAt === "after-check" && typeof req.swapWith === "string") {
      // A concurrent writer swaps a foreign file into the name after the caller's inode check.
      renameSync(`./${req.name}`, `./${req.name}.aside`);
      renameSync(req.swapWith, `./${req.name}`);
    }
    quarantineUnlink(req.name, expected);
    reply({});
  } else if (op === "unlink") {
    enter(expectPair(req.expect, "dir"));
    assertLeaf(req.name);
    unlinkSync(`./${req.name}`);
    reply({});
  } else {
    fail("EINVAL", "unknown helper op");
  }
} catch (err) {
  fail(err && err.code ? String(err.code) : "EIO", err instanceof Error ? err.message : "dirfd helper failed");
}
