import path from "node:path";
import type { StyleKey } from "../packages/views/style-keys.ts";

const root = path.join(import.meta.dir, "..");

export const tokensFile = path.join(root, "apps", "desktop", "src", "effect", "tokens.css");

export const viewTokensFile = path.join(root, "packages", "views", "tokens.ts");

export const tokenOf = {
  "--color-background-primary": "--background",
  "--color-background-secondary": "--secondary",
  "--color-background-tertiary": "--muted",
  "--color-background-inverse": "--primary",
  "--color-text-primary": "--foreground",
  "--color-text-secondary": "--muted-foreground",
  "--color-text-inverse": "--primary-foreground",
  "--color-text-info": "--info",
  "--color-text-danger": "--destructive",
  "--color-text-success": "--success",
  "--color-text-warning": "--warning",
  "--color-border-primary": "--border",
  "--color-border-info": "--info",
  "--color-border-danger": "--destructive",
  "--color-border-success": "--success",
  "--color-border-warning": "--warning",
  "--color-ring-primary": "--ring",
  "--font-sans": "--font-sans",
  "--border-radius-sm": "--radius-sm",
  "--border-radius-md": "--radius-md",
  "--border-radius-lg": "--radius-lg",
  "--border-radius-xl": "--radius-xl",
} as const satisfies { readonly [K in StyleKey]?: string };

type Declarations = ReadonlyMap<string, string>;

const blocks = (css: string) => {
  const found: Array<{ readonly selector: string; readonly body: string }> = [];
  let depth = 0;
  let start = 0;
  let selector = "";
  for (let index = 0; index < css.length; index += 1) {
    if (css[index] === ";" && depth === 0) start = index + 1;
    if (css[index] === "{" && depth++ === 0) {
      selector = css.slice(start, index).trim();
      start = index + 1;
    }
    if (css[index] === "}" && --depth === 0) {
      found.push({ selector, body: css.slice(start, index) });
      start = index + 1;
    }
  }
  return found;
};

const declarationsIn = (css: string, ...selectors: ReadonlyArray<string>): Declarations =>
  new Map(
    blocks(css)
      .filter(({ selector }) => selectors.includes(selector))
      .flatMap(({ body }) => [...body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;{}]+);/g)].map(([, name = "", value = ""]) => [name, value.replace(/\s+/g, " ").trim()] as const)),
  );

const resolved = (declarations: Declarations, name: string, seen: ReadonlyArray<string> = []): string => {
  const value = declarations.get(name);
  if (value === undefined || seen.includes(name)) throw new Error(`${path.relative(root, tokensFile)} gives ${name} no value.`);
  return value.replace(/var\((--[a-z0-9-]+)\)/g, (_, inner: string) => resolved(declarations, inner, [...seen, name]));
};

export const viewTokensSource = (tokens: string) => {
  const css = tokens.replace(/\/\*[\s\S]*?\*\//g, "");
  const light = declarationsIn(css, ":root", "@theme inline");
  const dark = new Map([...light, ...declarationsIn(css, ".dark")]);
  const defaults = Object.entries(tokenOf).map(([key, token]) => {
    const [day, night] = [resolved(light, token), resolved(dark, token)];
    return `  ${JSON.stringify(key)}: ${JSON.stringify(day === night ? day : `light-dark(${day}, ${night})`)},`;
  });
  const foreground = { light: resolved(light, "--foreground"), dark: resolved(dark, "--foreground") };
  return ["export const defaults = {", ...defaults, "} as const;", "", `export const foreground = { light: ${JSON.stringify(foreground.light)}, dark: ${JSON.stringify(foreground.dark)} } as const;`, ""].join("\n");
};

if (import.meta.main) {
  const generated = viewTokensSource(await Bun.file(tokensFile).text());
  if (!process.argv.includes("--check")) await Bun.write(viewTokensFile, generated);
  else if ((await Bun.file(viewTokensFile).text()).replaceAll("\r\n", "\n") !== generated) {
    console.error(`${path.relative(process.cwd(), viewTokensFile)} differs from the values of ${path.relative(process.cwd(), tokensFile)}. Run bun run generate:view-tokens.`);
    process.exitCode = 1;
  }
}
