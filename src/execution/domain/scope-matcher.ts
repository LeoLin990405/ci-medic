// Pure glob and protected-path matcher matching C3-SCOPE-02 semantics.
// Used as injectable default until C3 merges its shared-kernel/scope implementation.

export const PROTECTED_GLOBS: readonly string[] = [
  ".github/**",
  ".gitlab-ci.yml",
  ".circleci/**",
  ".agentware.toml",
  "**/.git",
  "**/.git/**",
  "**/.gitmodules",
  "**/package-lock.json",
  "**/npm-shrinkwrap.json",
  "**/yarn.lock",
  "**/pnpm-lock.yaml",
  "**/package.json",
  "**/node_modules/**",
  "**/.env",
  "**/.env.*",
];

function matchSegment(segment: string, pattern: string): boolean {
  let s = 0;
  let p = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (s < segment.length) {
    if (p < pattern.length && (pattern[p] === "?" || pattern[p] === segment[s])) {
      s += 1;
      p += 1;
    } else if (p < pattern.length && pattern[p] === "*") {
      starIdx = p;
      matchIdx = s;
      p += 1;
    } else if (starIdx !== -1) {
      p = starIdx + 1;
      matchIdx += 1;
      s = matchIdx;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === "*") p += 1;
  return p === pattern.length;
}

export function matchGlob(path: string, glob: string): boolean {
  const pathSegs = path.split("/");
  const globSegs = glob.split("/");
  const memo = new Map<number, boolean>();

  function dp(pi: number, gi: number): boolean {
    const key = pi * (globSegs.length + 1) + gi;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    let res = false;
    if (gi === globSegs.length) {
      res = pi === pathSegs.length;
    } else {
      const g = globSegs[gi] ?? "";
      if (g === "**") {
        // `P/**` requires at least one segment after P if ** is the final segment;
        // `**/X` allows zero or more segments.
        if (gi === globSegs.length - 1) {
          res = pi < pathSegs.length;
        } else {
          res = dp(pi, gi + 1) || (pi < pathSegs.length && dp(pi + 1, gi));
        }
      } else if (pi < pathSegs.length && matchSegment(pathSegs[pi] ?? "", g)) {
        res = dp(pi + 1, gi + 1);
      }
    }
    memo.set(key, res);
    return res;
  }

  return dp(0, 0);
}

export function isCanonicalRelativePath(path: string): boolean {
  if (path.length === 0) return false;
  if (path.startsWith("/") || path.endsWith("/") || path.includes("\\")) return false;
  if (/^[A-Za-z]:/.test(path)) return false;
  const segs = path.split("/");
  for (const seg of segs) {
    if (seg === "" || seg === "." || seg === "..") return false;
  }
  return true;
}

export function defaultScopePermits(
  path: string,
  taskGlobs: readonly string[],
  allowedGlobs: readonly string[],
): boolean {
  if (!isCanonicalRelativePath(path)) return false;
  for (const prot of PROTECTED_GLOBS) {
    if (matchGlob(path, prot)) return false;
  }
  const inTask = taskGlobs.some((g) => matchGlob(path, g));
  if (!inTask) return false;
  return allowedGlobs.some((g) => matchGlob(path, g));
}
