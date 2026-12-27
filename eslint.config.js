// Checks for the classes of bug this repo has had (#620). No style rules.
import js from "@eslint/js";
import tseslint from "typescript-eslint";

// `.catch(() => {})` with nothing in it, not even a comment saying why.
const noSilentCatch = {
  meta: {
    type: "problem",
    schema: [],
    messages: {
      silent: "Handle or log the failure, or say in the body why it can be ignored: a swallowed rejection is an error nobody sees (#125).",
    },
  },
  create(context) {
    return {
      "CallExpression[callee.property.name='catch'] > :function > BlockStatement[body.length=0]"(body) {
        if (context.sourceCode.getCommentsInside(body).length === 0) context.report({ node: body, messageId: "silent" });
      },
    };
  },
};

const ATOMIC = "Write a temporary file and renameSync it over the target, as writeLock in runtime/node-hooks.mjs does: a file written in place can be read half-written (#144).";
const BLOCKING = "Use spawn or execFile and await it: a synchronous child process stops the kernel answering heartbeats and interrupts (#149).";

// One rule id per concern: suppressions count per file and rule id.
const restrictions = {
  "no-restricted-properties": ["error", {
    object: "JSON",
    property: "parse",
    message: "In src/ use parseJson (src/target-api.ts), elsewhere catch the error; then check the shape: input from outside may not be what you expect (#122).",
  }],
  "no-restricted-imports": ["error", {
    paths: ["node:fs", "fs", "node:fs/promises", "fs/promises"].map((name) => (
      { name, importNames: ["writeFile", "writeFileSync"], message: ATOMIC }
    )),
  }],
  // The same check as no-restricted-imports, under a second rule id.
  "@typescript-eslint/no-restricted-imports": ["error", {
    paths: ["node:child_process", "child_process"].map((name) => (
      { name, importNames: ["execFileSync", "execSync", "spawnSync"], message: BLOCKING }
    )),
  }],
};

export default tseslint.config(
  { ignores: [".claude/", "dist/", "binder/", "container/", "docs/", "examples/", "probes/", "site/", "test/fixtures/", "**/*.d.mts"] },
  {
    files: ["**/*.{ts,mts,js,mjs}"],
    plugins: { "@typescript-eslint": tseslint.plugin, local: { rules: { "no-silent-catch": noSilentCatch } } },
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
    rules: {
      "@typescript-eslint/await-thenable": "error",
      "@typescript-eslint/no-floating-promises": ["error", { ignoreVoid: false }],
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/only-throw-error": "error",
      "@typescript-eslint/prefer-promise-reject-errors": "error",
    },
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
    // Not in tsconfig.json, so only untyped rules here.
    files: ["runtime/**/*.mjs"],
    rules: {
      "no-throw-literal": "error",
      "prefer-promise-reject-errors": "error",
    },
  },
  {
    files: ["src/**/*.ts", "runtime/**/*.mjs"],
    rules: restrictions,
  },
);
