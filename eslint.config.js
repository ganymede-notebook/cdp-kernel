// Checks for the classes of bug this repo has had (#620). No style rules.
import js from "@eslint/js";
import tseslint from "typescript-eslint";
import local from "./eslint-rules.mjs";

// One rule id per concern: suppressions count per file and rule id.
const restrictions = {
  "no-restricted-properties": ["error", {
    object: "JSON",
    property: "parse",
    message: "In src/ use parseJson (src/target-api.ts), elsewhere catch the error; then check the shape: input from outside may not be what you expect (#122).",
  }],
  "local/no-file-write": "error",
  "local/no-sync-child-process": "error",
};

const promiseRules = {
  "@typescript-eslint/await-thenable": "error",
  "@typescript-eslint/no-floating-promises": ["error", { ignoreVoid: false }],
  "@typescript-eslint/no-misused-promises": "error",
  "@typescript-eslint/only-throw-error": "error",
  "@typescript-eslint/prefer-promise-reject-errors": "error",
};

export default tseslint.config(
  { ignores: [".claude/", "dist/", "binder/", "container/", "docs/", "examples/", "probes/", "site/", "test/fixtures/", "**/*.d.mts"] },
  {
    files: ["**/*.{ts,mts,js,mjs}"],
    plugins: { "@typescript-eslint": tseslint.plugin, local },
    linterOptions: { reportUnusedDisableDirectives: "error" },
    rules: {
      // The recommended set, less what is style or what tsc already checks.
      ...js.configs.recommended.rules,
      "no-control-regex": "off",
      "no-regex-spaces": "off",
      "no-undef": "off",
      "no-unused-vars": "off",
      "no-useless-assignment": "off",
      "preserve-caught-error": "off",
      "no-empty": ["error", { allowEmptyCatch: false }],
      "local/disable-needs-reason": "error",
      "local/no-silent-catch": "error",
    },
  },
  {
    files: ["**/*.{ts,mts}"],
    languageOptions: { parser: tseslint.parser },
  },
  {
    files: ["src/**/*.ts", "test/**/*.ts", "scripts/**/*.{ts,mjs}"],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        // The .mjs scripts aren't in tsconfig.json.
        projectService: { allowDefaultProject: ["scripts/*.mjs"] },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: promiseRules,
  },
  {
    files: ["test/**/*.ts"],
    rules: {
      // node:test reports a failing test itself.
      "@typescript-eslint/no-floating-promises": ["error", {
        ignoreVoid: false,
        allowForKnownSafeCalls: [
          { from: "package", package: "node:test", name: ["test", "describe", "it"] },
        ],
      }],
    },
  },
  {
    files: ["runtime/**/*.mjs"],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { project: "./tsconfig.lint.json", tsconfigRootDir: import.meta.dirname },
    },
    rules: promiseRules,
  },
  {
    files: ["src/**/*.ts", "runtime/**/*.mjs"],
    rules: restrictions,
  },
);
