// Local lint rules (#620); test/eslint-rules.test.ts.

const isEmptyFunction = (node, sourceCode) =>
  (node?.type === "ArrowFunctionExpression" || node?.type === "FunctionExpression") &&
  node.body.type === "BlockStatement" && node.body.body.length === 0 &&
  sourceCode.getCommentsInside(node.body).length === 0;

// `.catch(() => {})` or `.then(f, () => {})`, with no comment saying why.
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
      CallExpression({ callee, arguments: args }) {
        if (callee.type !== "MemberExpression") return;
        const handler = { catch: args[0], then: args[1] }[callee.property.name];
        if (isEmptyFunction(handler, context.sourceCode)) context.report({ node: handler.body, messageId: "silent" });
      },
    };
  },
};

// ESLint's directives, and what it reads as their reason.
const DISABLE = /^eslint-disable(?:(?:-next)?-line)?(?:\s|$)/;
// `/* eslint <rule>: off */`, which only a block comment can be.
const CONFIGURE = /^eslint(?:\s|$)/;
const REASON = /\s-{2,}\s[^]*[\p{L}\p{N}]/u;

// `eslint-disable`, `-line`, `-next-line`, or an `eslint <rule>: ...` block
// comment, with no ` -- why`. A bare one can
// silence this report too: scripts/check-disables.mjs runs the rule again with
// inline comments ignored.
const disableNeedsReason = {
  meta: {
    type: "problem",
    schema: [],
    messages: { bare: "Add ` -- why` to the directive: a suppression nobody explained can't be checked later (#620)." },
  },
  create(context) {
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          const text = comment.value.trim();
          const directive = DISABLE.test(text) || (comment.type === "Block" && CONFIGURE.test(text));
          if (directive && !REASON.test(text)) context.report({ loc: comment.loc, messageId: "bare" });
        }
      },
    };
  },
};

// Wrappers that only change the type: `(fs as any)`, `fs!`.
const TYPE_ONLY = ["TSAsExpression", "TSNonNullExpression", "TSSatisfiesExpression", "TSTypeAssertion"];

const nameOf = (key, computed) => (key.type === "Literal" ? key.value : computed ? undefined : key.name);

/**
 * A rule that reports each use of some functions of a module, a call or
 * passing one on. It follows static imports, `await import()` and a function
 * written in `import().then()`, then member access (also through `promises`
 * and `default`), destructuring and `as` or `!` on the module. It reports
 * `export { name } from` the module too, but not `export *`, `require` or a
 * module object passed elsewhere. The import alone isn't reported:
 * suppressions count uses, so a new one in the same file fails.
 */
function restrictedUses({ modules, names, message }) {
  return {
    meta: { type: "problem", schema: [], messages: { use: message } },
    create(context) {
      const { sourceCode } = context;

      // The variables a declaration or import specifier declares.
      const declared = (node) => sourceCode.getDeclaredVariables(node);
      const uses = (variable) => variable.references.filter((ref) => !ref.init).map((ref) => ref.identifier);

      /** `node` evaluates to the restricted function itself. */
      function isFunction(node) {
        if (node.parent.type === "TSTypeQuery") return; // `typeof spawnSync`
        context.report({ node, messageId: "use" });
      }

      /** `pattern` is bound to the module object. */
      function bindsModule(pattern, declaration) {
        if (pattern.type === "Identifier") {
          const variable = declared(declaration).find((v) => v.name === pattern.name);
          if (variable) uses(variable).forEach(isModule);
          return;
        }
        if (pattern.type !== "ObjectPattern") return;
        for (const property of pattern.properties) {
          if (property.type !== "Property") continue;
          const name = nameOf(property.key, property.computed);
          const local = property.value.type === "AssignmentPattern" ? property.value.left : property.value;
          if (name === "promises" || name === "default") bindsModule(local, declaration);
          if (!names.includes(name)) continue;
          const variable = declared(declaration).find((v) => v.name === local.name);
          if (variable) uses(variable).forEach(isFunction);
        }
      }

      /** `node` evaluates to the module object. */
      function isModule(node) {
        const { parent } = node;
        if (parent.type === "MemberExpression" && parent.object === node) {
          const name = nameOf(parent.property, parent.computed);
          if (names.includes(name)) isFunction(parent);
          else if (name === "promises" || name === "default") isModule(parent);
        } else if (parent.type === "VariableDeclarator" && parent.init === node) {
          bindsModule(parent.id, parent);
        } else if (TYPE_ONLY.includes(parent.type)) {
          isModule(parent);
        }
      }

      return {
        ImportDeclaration(node) {
          if (!modules.includes(node.source.value) || node.importKind === "type") return;
          for (const specifier of node.specifiers) {
            const name = specifier.type === "ImportSpecifier" ? nameOf(specifier.imported, false) : "default";
            if (specifier.importKind === "type") continue;
            for (const variable of declared(specifier)) {
              if (names.includes(name)) uses(variable).forEach(isFunction);
              else if (name === "default" || name === "promises") uses(variable).forEach(isModule);
            }
          }
        },
        ImportExpression(node) {
          if (!modules.includes(node.source.value)) return;
          const { parent } = node;
          if (parent.type === "AwaitExpression") {
            isModule(parent);
          } else if (parent.type === "MemberExpression" && nameOf(parent.property, parent.computed) === "then") {
            const callback = parent.parent.type === "CallExpression" && parent.parent.callee === parent && parent.parent.arguments[0];
            if (callback && callback.params?.length > 0) bindsModule(callback.params[0], callback);
          }
        },
        ExportNamedDeclaration(node) {
          if (!modules.includes(node.source?.value) || node.exportKind === "type") return;
          for (const specifier of node.specifiers) {
            if (specifier.exportKind !== "type" && names.includes(nameOf(specifier.local, false))) {
              context.report({ node: specifier, messageId: "use" });
            }
          }
        },
      };
    },
  };
}

export default {
  rules: {
    "disable-needs-reason": disableNeedsReason,
    "no-silent-catch": noSilentCatch,
    "no-file-write": restrictedUses({
      modules: ["node:fs", "fs", "node:fs/promises", "fs/promises"],
      names: ["writeFile", "writeFileSync"],
      message: "Write a temporary file and renameSync it over the target, as writeLock in runtime/node-hooks.mjs does: a file written in place can be read half-written (#144).",
    }),
    "no-sync-child-process": restrictedUses({
      modules: ["node:child_process", "child_process"],
      names: ["execFileSync", "execSync", "spawnSync"],
      message: "Use spawn or execFile and await it: a synchronous child process stops the kernel answering heartbeats and interrupts (#149).",
    }),
  },
};
