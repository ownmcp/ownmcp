import { describe, expect, test } from "bun:test";
import { styleKeysSource } from "./generate-style-keys.ts";
import { styleTable } from "./style.ts";
import { styleKeys } from "./style-keys.ts";

describe("the style table", () => {
  test("generates the key list from the string members of McpUiStyleVariableKey", () => {
    const spec = 'export type Other = "--x";\nexport type McpUiStyleVariableKey =\n  // Background colors\n  | "--color-background-primary"\n  | "--font-sans";\n';
    expect(styleKeysSource(spec)).toBe('export const styleKeys = [\n  "--color-background-primary",\n  "--font-sans",\n] as const;\n\nexport type StyleKey = (typeof styleKeys)[number];\n');
  });

  test("holds the 76 distinct keys of @modelcontextprotocol/ext-apps 2.1.0", () => {
    expect(new Set(styleKeys).size).toBe(76);
  });

  test("serializes only defined values", () => {
    expect(styleTable({ "--color-text-primary": "#111", "--font-sans": undefined })).toEqual({ "--color-text-primary": "#111" });
  });

  test("refuses a token name outside the 76 keys", () => {
    expect(() => styleTable({ "--color-text-primary": "#111", "--colour-text": "#222" })).toThrow("--colour-text names no McpUiStyleVariableKey");
  });
});
