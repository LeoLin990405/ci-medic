// macOS Seatbelt write-confinement helper (design D-10, C6-TR-09c).
// Defense in depth: on non-macOS or nested sandbox environments, degrades gracefully to "none".
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { WriteConfinement } from "../../ports/sandbox.js";

export interface SeatbeltPaths {
  readonly treeDir: string;
  readonly tempDir: string;
  readonly probeLockPath: string;
  readonly readOnlyTree?: boolean;
  readonly custodyKeyDir?: string;
  readonly hostRunStateDir?: string;
  readonly readAllowPaths?: readonly string[];
}

function escapeSeatbeltString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function buildPrivateDenyRules(dirs: ReadonlyArray<string | undefined>): string[] {
  const targets = new Set<string>();
  for (const dir of dirs) {
    if (!dir) continue;
    const resolved = path.resolve(dir);
    targets.add(resolved);
    try {
      targets.add(fs.realpathSync(resolved));
    } catch {
      try {
        const parentReal = fs.realpathSync(path.dirname(resolved));
        targets.add(path.join(parentReal, path.basename(resolved)));
      } catch {
        // ignore when ancestor does not exist yet
      }
    }
  }
  const rules: string[] = [];
  for (const target of targets) {
    rules.push(`(deny file-read* file-write* (subpath "${escapeSeatbeltString(target)}"))`);
  }
  return rules;
}

function buildReadAllowRules(paths: ReadonlyArray<string | undefined> | undefined): string[] {
  if (!paths || paths.length === 0) return [];
  const rules: string[] = [];
  const seen = new Set<string>();
  const addTarget = (target: string, isDir: boolean): void => {
    const key = `${isDir ? "subpath" : "literal"}:${target}`;
    if (seen.has(key)) return;
    seen.add(key);
    rules.push(`(allow file-read* (${isDir ? "subpath" : "literal"} "${escapeSeatbeltString(target)}"))`);
  };
  for (const raw of paths) {
    if (!raw) continue;
    const resolved = path.resolve(raw);
    let isDir = !resolved.endsWith(".json");
    try {
      const st = fs.statSync(resolved);
      isDir = st.isDirectory();
    } catch {
      // keep heuristic when path does not exist yet
    }
    addTarget(resolved, isDir);
    try {
      const real = fs.realpathSync(resolved);
      if (real !== resolved) {
        addTarget(real, isDir);
      }
    } catch {
      // ignore when path cannot be realpath'd
    }
  }
  return rules;
}

export function buildSeatbeltPolicy(paths: SeatbeltPaths): string {
  const tree = escapeSeatbeltString(paths.treeDir);
  const tmp = escapeSeatbeltString(paths.tempDir);
  const lock = escapeSeatbeltString(paths.probeLockPath);
  const readAllowRules = buildReadAllowRules(paths.readAllowPaths);
  const custodyDenyRules = buildPrivateDenyRules([paths.custodyKeyDir, paths.hostRunStateDir]);
  if (paths.readOnlyTree === true) {
    // R9-04 / R17-06 (A1 #4, A1 C7): Dedicated read-only review/trusted snapshot policy — denies all
    // file-write* inside snapshot tree, explicitly covers repo src/contracts/node_modules/package.json
    // for synchronous exec-shim verifyWorkCopy, and strictly denies custody/host-state dirs!
    return [
      "(version 1)",
      "(allow default)",
      ...readAllowRules,
      "(deny file-write*)",
      `(allow file-write* (subpath "${tmp}") (literal "${lock}") (literal "/dev/null") (literal "/dev/tty") (literal "/dev/dtracehelper"))`,
      `(deny file-write* (subpath "${tree}"))`,
      ...custodyDenyRules,
    ].join("\n");
  }
  return [
    "(version 1)",
    "(allow default)",
    ...readAllowRules,
    "(deny file-write*)",
    `(allow file-write* (subpath "${tree}") (subpath "${tmp}") (literal "${lock}") (literal "/dev/null") (literal "/dev/tty") (literal "/dev/dtracehelper"))`,
    ...custodyDenyRules,
  ].join("\n");
}

export function probeSeatbelt(): WriteConfinement {
  if (process.platform !== "darwin") {
    return "none";
  }
  const res = spawnSync("sandbox-exec", ["-p", "(version 1)\n(allow default)", "/usr/bin/true"], {
    encoding: "utf8",
    timeout: 3000,
  });
  return res.status === 0 ? "seatbelt" : "none";
}
