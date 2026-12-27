import type { Rule } from "eslint";

declare const plugin: { rules: Record<"disable-needs-reason" | "no-silent-catch" | "no-file-write" | "no-sync-child-process", Rule.RuleModule> };
export default plugin;
