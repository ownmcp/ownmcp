import type { Rule } from "eslint";

const isShebang = (type: string) => type === "Shebang";

export const noComments: Rule.RuleModule = {
  meta: {
    type: "problem",
    schema: [],
    messages: {
      comment: "Comments are not allowed. Carry the contract in a name, a type, a test or a lint rule.",
    },
  },
  create: (context) => ({
    Program: () => {
      for (const comment of context.sourceCode.getAllComments()) {
        if (isShebang(comment.type) || !comment.loc) continue;
        context.report({ loc: comment.loc, messageId: "comment" });
      }
    },
  }),
};
