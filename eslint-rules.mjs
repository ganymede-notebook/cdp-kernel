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

const nameOf = (key, computed) => (key.type === "Literal" ? key.value : computed ? undefined : key.name);

/**
 * A rule that reports each use of some functions of a module, a call or
 * passing one on, however the module was imported. The import alone isn't
 * reported: suppressions count uses, so a new one in the same file fails.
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
        if (node.parent.type.startsWith("TS")) return; // `typeof spawnSync`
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
        }
      }

      return {
        ImportDeclaration(node) {
          if (!modules.includes(node.source.value) || node.importKind === "type") return;
          for (const specifier of node.specifiers) {
            const name = specifier.type === "ImportSpecifier" ? nameOf(specifier.imported, false) : "default";
            for (const variable of declared(specifier)) {
              if (names.includes(name)) uses(variable).forEach(isFunction);
              else if (name === "default" || name === "promises") uses(variable).forEach(isModule);
            }
          }
        },
        ImportExpression(node) {
          if (!modules.includes(node.source.value)) return;
          if (node.parent.type === "AwaitExpression") isModule(node.parent);
        },
      };
    },
  };
}

export default {
  rules: {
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
