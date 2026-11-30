// C3-SCOPE-01..03, C3-VO-01, C1-SKL-03: Pure leaf implementation of ScopeGlob, Scope, matches.
import { InvalidValue } from "../invalid-value.js";

export interface ScopeGlobValue {
  readonly value: string;
  readonly segments: readonly string[];
  readonly hasWildcard: boolean;
  toString(): string;
  toJSON(): string;
}

export interface ScopeGlobConstructor {
  new (raw: unknown): ScopeGlobValue;
  (raw: unknown): ScopeGlobValue;
}

export interface ScopeValue {
  readonly taskGlobs: readonly ScopeGlobValue[];
  readonly allowedGlobs: readonly ScopeGlobValue[];
  permits(path: string): boolean;
}

export interface ScopeConstructor {
  new (taskGlobs: unknown, allowedGlobs: unknown): ScopeValue;
  (taskGlobs: unknown, allowedGlobs: unknown): ScopeValue;
}

export const PROTECTED_GLOBS: readonly string[] = Object.freeze([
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
]);

const PROTECTED_SEGMENTS: readonly (readonly string[])[] = Object.freeze(
  PROTECTED_GLOBS.map((g) => Object.freeze(g.split("/"))),
);

const UNSUPPORTED_CHARS = /[{}\[\]!()]/;
const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:/;

function segmentHasWildcard(seg: string): boolean {
  return seg.includes("*") || seg.includes("?");
}

function matchSegment(text: string, pattern: string): boolean {
  const tLen = text.length;
  const pLen = pattern.length;
  let ti = 0;
  let pi = 0;
  let starPi = -1;
  let starTi = 0;

  while (ti < tLen) {
    const pCh = pi < pLen ? pattern.charCodeAt(pi) : -1;
    if (pCh === 42 /* '*' */) {
      starPi = pi;
      starTi = ti;
      pi += 1;
    } else if (pCh === 63 /* '?' */ || pCh === text.charCodeAt(ti)) {
      ti += 1;
      pi += 1;
    } else if (starPi !== -1) {
      pi = starPi + 1;
      starTi += 1;
      ti = starTi;
    } else {
      return false;
    }
  }

  while (pi < pLen && pattern.charCodeAt(pi) === 42 /* '*' */) {
    pi += 1;
  }
  return pi === pLen;
}

function matchSegments(
  pathSegs: readonly string[],
  globSegs: readonly string[],
): boolean {
  const pLen = pathSegs.length;
  const gLen = globSegs.length;
  const stride = gLen + 1;
  const memo = new Uint8Array((pLen + 1) * stride);

  function dfs(pi: number, gi: number): boolean {
    if (gi === gLen) return pi === pLen;
    const gSeg = globSegs[gi];
    if (gSeg === undefined) return false;

    if (gSeg === "**") {
      // Trailing "**" requires at least one path segment ("src/**" does not match "src").
      if (gi === gLen - 1) {
        return pi < pLen;
      }
      const key = pi * stride + gi;
      const cached = memo[key];
      if (cached !== 0) return cached === 1;
      // Non-trailing "**" matches 0 or more segments.
      for (let nextPi = pi; nextPi <= pLen; nextPi += 1) {
        if (dfs(nextPi, gi + 1)) {
          memo[key] = 1;
          return true;
        }
      }
      memo[key] = 2;
      return false;
    }

    if (pi === pLen) return false;
    const pSeg = pathSegs[pi];
    if (pSeg === undefined) return false;

    const key = pi * stride + gi;
    const cached = memo[key];
    if (cached !== 0) return cached === 1;

    const ok = matchSegment(pSeg, gSeg) && dfs(pi + 1, gi + 1);
    memo[key] = ok ? 1 : 2;
    return ok;
  }

  return dfs(0, 0);
}

export function isCanonicalRelativePath(path: unknown): path is string {
  if (typeof path !== "string" || path.length === 0) return false;
  if (path.startsWith("/") || WINDOWS_DRIVE_PREFIX.test(path) || path.startsWith("~")) {
    return false;
  }
  if (path.includes("\\") || path.endsWith("/")) return false;
  const segs = path.split("/");
  for (const seg of segs) {
    if (seg.length === 0 || seg === "." || seg === "..") return false;
  }
  return true;
}

function matchesAnyProtected(pathSegs: readonly string[]): boolean {
  for (const protSegs of PROTECTED_SEGMENTS) {
    if (matchSegments(pathSegs, protSegs)) return true;
  }
  return false;
}

function validateScopeGlob(raw: unknown): {
  value: string;
  segments: readonly string[];
  hasWildcard: boolean;
} {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new InvalidValue("empty");
  }
  if (raw.startsWith("/") || WINDOWS_DRIVE_PREFIX.test(raw) || raw.startsWith("~")) {
    throw new InvalidValue("absolute");
  }
  if (raw.includes("\\")) {
    throw new InvalidValue("backslash");
  }

  const segments = raw.split("/");
  for (const seg of segments) {
    if (seg === "..") {
      throw new InvalidValue("parent_segment");
    }
  }
  if (raw.endsWith("/")) {
    throw new InvalidValue("non_canonical");
  }
  for (const seg of segments) {
    if (seg.length === 0 || seg === ".") {
      throw new InvalidValue("non_canonical");
    }
  }
  if (UNSUPPORTED_CHARS.test(raw)) {
    throw new InvalidValue("unsupported_syntax");
  }
  for (const seg of segments) {
    if (seg.includes("**") && seg !== "**") {
      throw new InvalidValue("unsupported_syntax");
    }
  }

  const first = segments[0];
  const last = segments[segments.length - 1];
  if (
    raw === "*" ||
    raw === "**" ||
    raw === "**/*" ||
    raw === "**/**" ||
    (first === "**" && last === "*")
  ) {
    throw new InvalidValue("too_broad");
  }

  const hasWildcard = raw.includes("*") || raw.includes("?");
  if (!hasWildcard && matchesAnyProtected(segments)) {
    throw new InvalidValue("protected_path");
  }
  if (first === ".github" || first === ".circleci") {
    throw new InvalidValue("protected_path");
  }
  for (const seg of segments) {
    if (seg === ".git" || seg === "node_modules") {
      throw new InvalidValue("protected_path");
    }
  }

  return {
    value: raw,
    segments: Object.freeze(segments),
    hasWildcard,
  };
}

class ScopeGlobImpl implements ScopeGlobValue {
  readonly value: string;
  readonly segments: readonly string[];
  readonly hasWildcard: boolean;

  constructor(raw: unknown) {
    const validated = validateScopeGlob(raw);
    this.value = validated.value;
    this.segments = validated.segments;
    this.hasWildcard = validated.hasWildcard;
    Object.freeze(this);
  }

  toString(): string {
    return this.value;
  }

  toJSON(): string {
    return this.value;
  }
}

function createScopeGlob(raw: unknown): ScopeGlobValue {
  if (raw instanceof ScopeGlobImpl) return raw;
  return new ScopeGlobImpl(raw);
}
createScopeGlob.prototype = ScopeGlobImpl.prototype;

export const ScopeGlob: ScopeGlobConstructor =
  createScopeGlob as unknown as ScopeGlobConstructor;

export function matches(path: string, glob: string | ScopeGlobValue): boolean {
  if (typeof path !== "string" || path.length === 0) return false;
  const pathSegs = path.split("/");
  const globSegs =
    typeof glob === "string"
      ? glob.split("/")
      : glob.segments;
  if (globSegs.length === 0) return false;
  return matchSegments(pathSegs, globSegs);
}

export function isGlobContainedInAllowed(
  taskGlob: ScopeGlobValue,
  allowedGlobs: readonly ScopeGlobValue[],
): boolean {
  for (const allowed of allowedGlobs) {
    if (taskGlob.value === allowed.value) {
      return true;
    }
    if (!taskGlob.hasWildcard && matches(taskGlob.value, allowed)) {
      return true;
    }
    const aSegs = allowed.segments;
    if (aSegs.length >= 2 && aSegs[aSegs.length - 1] === "**") {
      const prefixLen = aSegs.length - 1;
      let prefixLiteral = true;
      for (let i = 0; i < prefixLen; i += 1) {
        const seg = aSegs[i];
        if (seg === undefined || segmentHasWildcard(seg)) {
          prefixLiteral = false;
          break;
        }
      }
      if (prefixLiteral && taskGlob.segments.length > prefixLen) {
        let samePrefix = true;
        for (let i = 0; i < prefixLen; i += 1) {
          if (taskGlob.segments[i] !== aSegs[i]) {
            samePrefix = false;
            break;
          }
        }
        if (samePrefix) return true;
      }
    }
  }
  return false;
}

function parseGlobList(raw: unknown): readonly ScopeGlobValue[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new InvalidValue("scope_empty");
  }
  if (raw.length > 10) {
    throw new InvalidValue("scope_too_many");
  }
  const parsed: ScopeGlobValue[] = [];
  for (const entry of raw) {
    parsed.push(ScopeGlob(entry));
  }
  return Object.freeze(parsed);
}

class ScopeImpl implements ScopeValue {
  readonly taskGlobs: readonly ScopeGlobValue[];
  readonly allowedGlobs: readonly ScopeGlobValue[];

  constructor(taskGlobs: unknown, allowedGlobs: unknown) {
    this.taskGlobs = parseGlobList(taskGlobs);
    this.allowedGlobs = parseGlobList(allowedGlobs);
    Object.freeze(this);
  }

  permits(path: string): boolean {
    if (!isCanonicalRelativePath(path)) return false;
    const pathSegs = path.split("/");
    if (matchesAnyProtected(pathSegs)) return false;
    let inTask = false;
    for (const tg of this.taskGlobs) {
      if (matchSegments(pathSegs, tg.segments)) {
        inTask = true;
        break;
      }
    }
    if (!inTask) return false;
    for (const ag of this.allowedGlobs) {
      if (matchSegments(pathSegs, ag.segments)) {
        return true;
      }
    }
    return false;
  }
}

function createScope(taskGlobs: unknown, allowedGlobs: unknown): ScopeValue {
  return new ScopeImpl(taskGlobs, allowedGlobs);
}
createScope.prototype = ScopeImpl.prototype;

export const Scope: ScopeConstructor =
  createScope as unknown as ScopeConstructor;
