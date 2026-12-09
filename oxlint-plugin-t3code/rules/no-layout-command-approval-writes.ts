import { defineRule } from "@oxlint/plugins";

const WRITES_MODULE =
  /(?:^|\/)(?:LayoutCommandApprovalWrites|RuntimeStartApprovalWrites)(?:\.ts)?$/u;

const message =
  "Only the client RPCs a person's session calls (ws.ts) record a person's approval, of a project's worktree layout command or of a runtime definition T3 Code may start on its own (by starting it, sending a message or launching a thread). Nothing an agent can reach may import LayoutCommandApprovalWrites or RuntimeStartApprovalWrites: read approvals through LayoutCommandApprovals or RuntimeStartApprovals instead.";

const importsWrites = (source: unknown) =>
  typeof source === "object" &&
  source !== null &&
  "value" in source &&
  typeof source.value === "string" &&
  WRITES_MODULE.test(source.value);

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Keep the modules that record a person's approvals out of everything but the client RPC.",
    },
  },
  create(context) {
    return {
      ImportDeclaration(node) {
        if (importsWrites(node.source)) context.report({ node, message });
      },
      ExportNamedDeclaration(node) {
        if (importsWrites(node.source)) context.report({ node, message });
      },
      ExportAllDeclaration(node) {
        if (importsWrites(node.source)) context.report({ node, message });
      },
      ImportExpression(node) {
        if (importsWrites(node.source)) context.report({ node, message });
      },
    };
  },
});
