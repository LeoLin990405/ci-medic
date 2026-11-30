// D2 (C3-SCOPE-01..03, C3-VO-01): Re-export the single pure scope implementation via shared-kernel root entry.
import {
  PROTECTED_GLOBS,
  Scope,
  ScopeGlob,
  isCanonicalRelativePath,
  isGlobContainedInAllowed,
  matches,
} from "../../shared-kernel/index.js";

export {
  PROTECTED_GLOBS,
  Scope,
  ScopeGlob,
  isCanonicalRelativePath,
  isGlobContainedInAllowed,
  matches,
};

export type ScopeGlobConstructor = typeof ScopeGlob;
export type ScopeGlobValue = ReturnType<typeof ScopeGlob>;
export type ScopeConstructor = typeof Scope;
export type ScopeValue = ReturnType<typeof Scope>;
