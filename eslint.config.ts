import { builtinModules } from "node:module";
import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";
import { noComments } from "./scripts/no-comments.ts";
import { svelteScripts } from "./scripts/svelte-scripts.ts";

const portable = "This package runs in a Worker too. Use effect or a web standard API.";
const bundled = "The engine runs only the modules its bundle holds. Import a module by a literal path.";
const builtins = [...new Set(builtinModules.filter((name) => !name.includes(":")).map((name) => name.replace(/\/.*/, "")))];
const hostGlobals = ["Bun", "process", "Buffer", "require", "module", "__dirname", "__filename", "global", "globalThis"];

const shellOnly = "Reach the engine through the generated client of apps/desktop/src/lib/shell.ts.";

const shellSyntax = [
  { selector: "ImportExpression[source.type!='Literal']", message: shellOnly },
  { selector: "ImportExpression[source.value=/^@tauri-apps\\//]", message: shellOnly },
];

const imageOnly = "Draw an image with Image of apps/desktop/src/effect/ui/image.ts, which requires its alt text.";

const registryOutput = ["apps/desktop/src/lib/components/ui/**", "apps/desktop/src/effect/ui/**", "apps/desktop/src/lib/hooks/**", "apps/desktop/src/lib/utils.ts"];

export default defineConfig(
  { ignores: [...registryOutput, "apps/desktop/dist/**", "apps/desktop/dist-effect/**", "apps/desktop/target/**", "apps/desktop/src-tauri/gen/**"] },
  {
    files: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
    languageOptions: { parser: tseslint.parser },
    linterOptions: { noInlineConfig: true },
    plugins: {
      "@typescript-eslint": tseslint.plugin,
      ownmcp: { rules: { "no-comments": noComments } },
    },
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "ownmcp/no-comments": "error",
    },
  },
  {
    files: ["apps/engine/src/**", "packages/**"],
    ignores: ["**/*.test.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        { selector: "ImportExpression[source.type!='Literal']", message: bundled },
        { selector: "CallExpression[callee.name='require']", message: bundled },
      ],
    },
  },
  {
    files: ["packages/core/**", "packages/front/**", "packages/protocol/interface.ts"],
    ignores: ["**/*.test.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: builtins.map((name) => ({ name, message: portable })),
          patterns: [{ group: ["bun:*", "node:*", ...builtins.map((name) => `${name}/*`)], message: portable }],
        },
      ],
      "no-restricted-globals": ["error", ...hostGlobals.map((name) => ({ name, message: portable }))],
      "no-restricted-syntax": [
        "error",
        { selector: "ImportExpression", message: portable },
        { selector: "MetaProperty", message: portable },
      ],
    },
  },
  { files: ["apps/desktop/src/**/*.svelte"], processor: svelteScripts },
  {
    files: ["apps/desktop/src/**"],
    ignores: ["apps/desktop/src/lib/shell.ts"],
    rules: {
      "no-restricted-imports": ["error", { patterns: [{ group: ["@tauri-apps/*"], message: shellOnly }] }],
      "no-restricted-syntax": ["error", ...shellSyntax],
    },
  },
  {
    files: ["apps/desktop/src/effect/**"],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...shellSyntax,
        { selector: "MemberExpression[property.name='img']", message: imageOnly },
        { selector: "MemberExpression[property.value='img']", message: imageOnly },
        { selector: "CallExpression[callee.property.name='el'][arguments.0.value='img']", message: imageOnly },
      ],
    },
  },
);
