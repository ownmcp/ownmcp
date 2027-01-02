import type { Rule } from "eslint";

type Node = ReturnType<Rule.RuleContext["sourceCode"]["getAncestors"]>[number];

type Made = Extract<Node, { type: "NewExpression" | "CallExpression" }>;

const nameOf = (node: Node): string | undefined => (node.type === "Identifier" ? node.name : node.type === "MemberExpression" ? nameOf(node.property) : undefined);

const isIntl = ({ callee }: Made) => callee.type === "MemberExpression" && nameOf(callee.object) === "Intl";

const runsLater = (node: Node) => node.type.includes("Function") || (node.type === "PropertyDefinition" && !node.static);

export const noIntlAtLoad: Rule.RuleModule = {
  meta: {
    type: "problem",
    schema: [],
    messages: {
      load: "On a Mac the engine cannot start when ICU_DATA names damaged data and a module makes an Intl object while it loads. Make the object inside the function that uses it.",
    },
  },
  create: (context) => {
    const check = (node: Made) => {
      if (isIntl(node) && !context.sourceCode.getAncestors(node).some(runsLater)) context.report({ node, messageId: "load" });
    };
    return { NewExpression: check, CallExpression: check };
  },
};
