export class NumberText {
  constructor(readonly source: string) {}
}

export type Node = string | boolean | null | NumberText | ReadonlyArray<Node> | { readonly [key: string]: Node };

export const parsed = (text: string): Node | undefined => {
  if (!/^\s*[[{"]/u.test(text)) return undefined;
  try {
    return JSON.parse(text, (_, value, context?: { readonly source?: string }) => (typeof value === "number" ? new NumberText(context?.source ?? JSON.stringify(value)) : value));
  } catch {
    return undefined;
  }
};

export const isList = (node: Node): node is ReadonlyArray<Node> => Array.isArray(node);

export const textOf = (node: Node): string => {
  if (node instanceof NumberText) return node.source;
  if (isList(node)) return `[${node.map(textOf).join(",")}]`;
  if (typeof node === "object" && node !== null) return `{${Object.entries(node).map(([key, inner]) => `${JSON.stringify(key)}:${textOf(inner)}`).join(",")}}`;
  return JSON.stringify(node);
};
