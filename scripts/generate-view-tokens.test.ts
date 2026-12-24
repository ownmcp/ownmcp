import { describe, expect, test } from "bun:test";
import { tokensFile, viewTokensFile, viewTokensSource } from "./generate-view-tokens.ts";

const tokens = await Bun.file(tokensFile).text();

const changed = (from: RegExp, to: string) => {
  const css = tokens.replace(from, to);
  if (css === tokens) throw new Error(`tokens.css has no ${from}.`);
  return viewTokensSource(css);
};

const valueOf = (source: string, key: string) => source.split("\n").find((line) => line.startsWith(`  "${key}"`));

describe("the default values of a view", () => {
  test("are those of tokens.css", async () => {
    expect((await Bun.file(viewTokensFile).text()).replaceAll("\r\n", "\n")).toBe(viewTokensSource(tokens));
  });

  test("follow a changed token, also through a token that names another", () => {
    expect(valueOf(changed(/--foreground: [^;]+;/, "--foreground: red;"), "--color-text-primary")).toBe('  "--color-text-primary": "light-dark(red, oklch(0.985 0 0))",');
    expect(valueOf(changed(/--radius: [^;]+;/, "--radius: 1px;"), "--border-radius-lg")).toBe('  "--border-radius-lg": "1px",');
  });

  test("refuse a token without a value", () => {
    expect(() => changed(/--ring: [^;]+;/g, "")).toThrow("gives --ring no value");
  });
});
