// Single authoritative strict execution-snapshot verifier shared by exec-shim.js and trusted-command-held.ts
// (R12-04 / Auditor 1 C5 / C6-SBX-02, C6-SBX-02a[g,i], C1-CON-15, R44b, R44c①).
// Strictly rejects ANY `.git` metadata (root or nested, file or directory, case-insensitive), symlinks,
// hardlinks (nlink !== 1), non-regular files, and empty unregistered subdirectories.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

function gitBlobSha1Raw(bytes) {
  const hash = createHash("sha1");
  hash.update(Buffer.from(`blob ${bytes.byteLength}\0`, "utf8"));
  hash.update(bytes);
  return Buffer.from(hash.digest("hex"), "hex");
}

function compareTreeItems(a, b) {
  const aKey = Buffer.from(a.isDir ? `${a.name}/` : a.name, "utf8");
  const bKey = Buffer.from(b.isDir ? `${b.name}/` : b.name, "utf8");
  const minLen = Math.min(aKey.length, bKey.length);
  for (let i = 0; i < minLen; i += 1) {
    if (aKey[i] !== bKey[i]) return aKey[i] - bKey[i];
  }
  return aKey.length - bKey.length;
}

function computeStrictDirTreeRaw(dirPath, isRoot) {
  const names = fs.readdirSync(dirPath);
  const items = [];
  const openFlags =
    (fs.constants.O_RDONLY || 0) |
    (fs.constants.O_NOFOLLOW || 0) |
    (fs.constants.O_NONBLOCK || 0);

  for (const name of names) {
    // R12-04 (A1 C5): NEVER skip or accept `.git` (file, dir, or case variant) at root or ANY subdirectory!
    if (name.toLowerCase() === ".git") {
      return null;
    }
    const full = path.join(dirPath, name);
    const st = fs.lstatSync(full);
    if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile())) {
      return null;
    }
    if (st.isDirectory()) {
      const sub = computeStrictDirTreeRaw(full, false);
      if (sub === null || sub.length === 0) {
        return null; // disallow tampered or empty unregistered subdirectories in execution snapshots
      }
      items.push({ mode: "40000", name, isDir: true, sha1Raw: sub });
    } else if (st.isFile()) {
      const fd = fs.openSync(full, openFlags);
      let bytes;
      let fst;
      try {
        fst = fs.fstatSync(fd);
        if (!fst.isFile() || fst.nlink !== 1) {
          return null;
        }
        bytes = fs.readFileSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      const mode = (fst.mode & 0o111) !== 0 ? "100755" : "100644";
      items.push({ mode, name, isDir: false, sha1Raw: gitBlobSha1Raw(bytes) });
    }
  }

  if (items.length === 0) {
    return isRoot ? Buffer.from("4b825dc642cb6eb9a060e54bf8d69288fbee4904", "hex") : null;
  }
  items.sort(compareTreeItems);
  const chunks = [];
  let bodyLen = 0;
  for (const item of items) {
    const prefix = Buffer.from(`${item.mode} ${item.name}\0`, "utf8");
    chunks.push(prefix, item.sha1Raw);
    bodyLen += prefix.length + item.sha1Raw.length;
  }
  const hash = createHash("sha1");
  hash.update(Buffer.from(`tree ${bodyLen}\0`, "utf8"));
  for (const c of chunks) hash.update(c);
  return Buffer.from(hash.digest("hex"), "hex");
}

export function computeStrictSnapshotTreeHexSync(dirPath) {
  try {
    const raw = computeStrictDirTreeRaw(dirPath, true);
    if (!raw || raw.length === 0) return null;
    return raw.toString("hex");
  } catch {
    return null;
  }
}

export function verifyStrictExecutionSnapshotSync(dirPath, expectedTrees) {
  if (!Array.isArray(expectedTrees) || expectedTrees.length === 0) {
    return false;
  }
  const hex = computeStrictSnapshotTreeHexSync(dirPath);
  return hex !== null && expectedTrees.includes(hex);
}
