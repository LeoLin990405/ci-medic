/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "domain-no-io",
      severity: "error",
      from: { path: "(^|/)src/[^/]+/domain/" },
      to: { dependencyTypes: ["npm", "npm-dev", "npm-optional", "npm-peer", "npm-unknown", "npm-no-pkg"] },
    },
    {
      name: "domain-no-io",
      severity: "error",
      from: { path: "(^|/)src/[^/]+/domain/" },
      to: { dependencyTypes: ["core"] },
    },
    {
      name: "app-no-adapters",
      severity: "error",
      from: { path: "(^|/)src/[^/]+/application/" },
      to: { path: "/adapters/" },
    },
    {
      name: "context-public-entry-only",
      severity: "error",
      from: { path: "(^|/)src/([^/]+)/" },
      to: { path: "(^|/)src/[^/]+/", pathNot: "(^|/)src/$2/|(^|/)src/[^/]+/index\\.ts$" },
    },
    {
      name: "no-infra-from-contexts",
      severity: "error",
      from: { path: "(^|/)src/(orchestration|reasoning|execution|review|audit|intake|control)/" },
      to: { path: "(^|/)src/infra/" },
    },
    {
      name: "composition-roots-only",
      severity: "error",
      from: { path: "(^|/)src/.+-main\\.ts$", pathNot: "(^|/)src/cli-main\\.ts$" },
      to: { path: "(^|/)src/[^/]+/adapters/" },
    },
    {
      name: "shared-kernel-leaf",
      severity: "error",
      from: { path: "(^|/)src/shared-kernel/" },
      to: { path: "(^|/)src/(orchestration|reasoning|execution|review|audit|intake|control|infra)/" },
    },
    {
      name: "no-circular",
      severity: "error",
      from: {},
      to: { circular: true },
    },
    {
      name: "pi-only-in-reasoning-adapter",
      severity: "error",
      from: { pathNot: "(^|/)src/reasoning/adapters/pi/" },
      to: { path: "@earendil-works/pi-agent-core" },
    },
    {
      name: "adapter-only-via-factory",
      severity: "error",
      from: { path: "(^|/)src/[^/]+/(application|domain|ports)/" },
      to: { path: "/adapters/" },
    },
    {
      name: "testing-only-from-tests",
      severity: "error",
      from: { pathNot: "(^|/)tests/" },
      to: { path: "(^|/)src/[^/]+/testing\\.ts$" },
    },
    {
      name: "ports-leaf",
      severity: "error",
      from: { path: "(^|/)src/[^/]+/ports/" },
      to: { path: "(^|/)src/[^/]+/(adapters|application)/" },
    },
    {
      name: "shared-kernel-no-io",
      severity: "error",
      from: { path: "(^|/)src/shared-kernel/", pathNot: "(^|/)src/shared-kernel/workcopy/" },
      to: { path: "^(node:)?(fs|child_process|net)(/|$)" },
    },
    {
      name: "no-tests-in-src",
      severity: "error",
      from: { path: "(^|/)src/.+\\.test\\.ts$" },
      to: {},
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: "tsconfig.json" },
    enhancedResolveOptions: {
      extensions: [".ts", ".js", ".mjs", ".cjs", ".json"],
      conditionNames: ["import", "node", "default"],
    },
  },
};
