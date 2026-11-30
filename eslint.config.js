import tseslint from "typescript-eslint";

const local = {
  rules: {
    "no-tests-in-src": {
      meta: { type: "problem", docs: { description: "tests do not live under src" } },
      create(context) {
        const filename = context.filename ?? "";
        if (/(^|\/)src\/.*\.test\.ts$/.test(filename)) {
          context.report({ loc: { line: 1, column: 0 }, message: "no-tests-in-src" });
        }
        return {};
      },
    },
  },
};

const domainSyntax = [
  { selector: "CallExpression[callee.object.name='Date'][callee.property.name='now']", message: "no-restricted-syntax" },
  { selector: "CallExpression[callee.object.name='Math'][callee.property.name='random']", message: "no-restricted-syntax" },
  { selector: "CallExpression[callee.name='fetch']", message: "no-restricted-syntax" },
  { selector: "MemberExpression[object.name='process'][property.name='env']", message: "no-restricted-syntax" },
  { selector: "CallExpression[callee.name='setTimeout']", message: "no-restricted-syntax" },
  { selector: "ImportExpression", message: "no-restricted-syntax" },
];

export default [
  { ignores: ["node_modules/**", "dist/**", "docs/**", "coverage/**"] },
  {
    files: ["**/*.{js,mjs,cjs}"],
    languageOptions: { sourceType: "module", ecmaVersion: "latest" },
  },
  {
    files: ["**/*.ts"],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { sourceType: "module", ecmaVersion: "latest" },
    },
    plugins: { local, "@typescript-eslint": tseslint.plugin },
    rules: {
      "local/no-tests-in-src": "error",
      // Acceptance files already disable this rule on the lines that use
      // `any`. Leaving it off makes those directives unused, and
      // --max-warnings 0 then fails the whole tree.
      "@typescript-eslint/no-explicit-any": "error",
    },
  },
  {
    files: ["src/**/domain/**/*.ts"],
    rules: {
      "no-restricted-globals": ["error", { name: "fetch", message: "no-restricted-globals" }],
      "no-restricted-syntax": ["error", ...domainSyntax],
    },
  },
  {
    files: ["src/**/*.ts"],
    ignores: ["src/main.ts", "src/cli-main.ts", "src/shared-kernel/**"],
    rules: {
      "no-restricted-properties": ["error", { object: "process", property: "env", message: "no-restricted-properties" }],
    },
  },
  {
    files: ["src/**/*.ts"],
    ignores: ["src/reasoning/adapters/pi/**"],
    rules: {
      "no-restricted-imports": ["error", {
        paths: [{ name: "@earendil-works/pi-agent-core", message: "pi-only-in-reasoning-adapter" }],
      }],
    },
  },
];
