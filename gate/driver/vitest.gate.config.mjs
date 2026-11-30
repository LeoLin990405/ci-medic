// Runner-owned Vitest config. Candidate vitest.config.* is not loaded.
// The plugin swaps a test file's vitest import for the exclusion wrapper
// before Vite collects the suite, so an excluded factory never runs.
import { fileURLToPath } from "node:url";
import { workerExecArgv } from "./permission-args.mjs";

export { workerExecArgv };

const wrap = process.env.GATE_TUPLE_WRAP
  ?? fileURLToPath(new URL("../tools/tuple-vitest-wrap.mjs", import.meta.url));

function tupleExcludePlugin() {
  return {
    name: "c1-tuple-exclude",
    enforce: "pre",
    resolveId(source, importer) {
      if (source !== "vitest") return null;
      if (typeof importer === "string" && importer.includes("tuple-vitest-wrap")) {
        return process.env.GATE_VITEST_RESOLVE || null;
      }
      return wrap;
    },
  };
}

export default {
  plugins: [tupleExcludePlugin()],
  test: {
    pool: "forks",
    maxWorkers: 1,
    fileParallelism: false,
    cache: false,
    passWithNoTests: true,
    execArgv: workerExecArgv(process.execArgv),
  },
};
