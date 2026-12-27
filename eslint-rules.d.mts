import type { Rule } from "eslint";

declare const plugin: { rules: Record<"no-silent-catch" | "no-file-write" | "no-sync-child-process", Rule.RuleModule> };
export default plugin;
