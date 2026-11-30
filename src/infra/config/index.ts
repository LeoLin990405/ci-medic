// C1-CFG-01: the frozen, read-only configuration surface.
//
// `src/infra/config.ts` is the implementation and remains the direct import for
// runtime callers. This barrel is the path the spec (`config-and-flags.md:41`)
// names for the key table and the flag table, so a consumer such as C8's
// `docs:check` can compare documentation against the same frozen export.
//
// A module namespace is already immutable; this file adds no state and no
// mutation helpers. Only the declared exports are public.
export {
  ConfigError,
  FLAG_NAMES,
  configKeyTable,
  flagTable,
  loadConfig,
  refuseHost,
  startupConfigLine,
} from "../config.js";
export type { Config, ConfigKeyRow, FlagName, LoadResult } from "../config.js";
