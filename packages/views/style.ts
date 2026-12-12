import { styleKeys, type StyleKey } from "./style-keys.ts";

export type StyleTable = Partial<Record<StyleKey, string>>;

const known: ReadonlySet<string> = new Set(styleKeys);

export const isStyleKey = (name: string): name is StyleKey => known.has(name);

export const styleTable = (tokens: Readonly<Record<string, string | undefined>>): StyleTable => {
  const table: StyleTable = {};
  const unknown: string[] = [];
  for (const [name, value] of Object.entries(tokens)) {
    if (!isStyleKey(name)) unknown.push(name);
    else if (value !== undefined) table[name] = value;
  }
  if (unknown.length > 0) throw new Error(`${unknown.join(", ")} names no McpUiStyleVariableKey of @modelcontextprotocol/ext-apps 2.1.0.`);
  return table;
};
