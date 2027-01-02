import { builtinModules } from "node:module";
import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";
import { noComments } from "./scripts/no-comments.ts";
import { noIntlAtLoad } from "./scripts/no-intl-at-load.ts";

const portable = "This package runs in a Worker too. Use effect or a web standard API.";
const providerNeutral = "The kernel runs any provider through Operation. Put what a recipe needs into packages/core/recipe-provider.ts.";
const bundled = "The engine runs only the modules its bundle holds. Import a module by a literal path.";
const inTurns = "The conformance check counts its limits and its wait for a second send in turns, so that a slow computer changes no verdict. Use turnsOf or withinTurns from bridge-conformance-time.ts.";

const ownEndpoint = "Start the engine with testEngine of apps/engine/test/platform-engine.ts, which gives it an endpoint of its own.";
const builtins = [...new Set(builtinModules.filter((name) => !name.includes(":")).map((name) => name.replace(/\/.*/, "")))];
const portableImports = {
  paths: builtins.map((name) => ({ name, message: portable })),
  patterns: [{ group: ["bun:*", "node:*", ...builtins.map((name) => `${name}/*`)], message: portable }],
};
const hostGlobals = ["Bun", "process", "Buffer", "require", "module", "__dirname", "__filename", "global", "globalThis"];

const shellOnly = "Reach the engine through the generated client of apps/desktop/src/lib/shell.ts.";

const shellSyntax = [
  { selector: "ImportExpression[source.type!='Literal']", message: shellOnly },
  { selector: "ImportExpression[source.value=/^@tauri-apps\\//]", message: shellOnly },
];

const imageOnly = "Draw an image with Image of apps/desktop/src/effect/ui/image.ts, which requires its alt text.";

export default defineConfig(
  { ignores: ["scratch/**", "apps/desktop/src/effect/ui/**", "apps/desktop/dist/**", "apps/desktop/target/**", "apps/desktop/src-tauri/gen/**"] },
  {
    files: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
    languageOptions: { parser: tseslint.parser },
    linterOptions: { noInlineConfig: true },
    plugins: {
      "@typescript-eslint": tseslint.plugin,
      ownmcp: { rules: { "no-comments": noComments, "no-intl-at-load": noIntlAtLoad } },
    },
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "ownmcp/no-comments": "error",
    },
  },
  {
    files: ["apps/engine/src/**", "packages/**"],
    ignores: ["**/*.test.ts", "apps/engine/src/bridge/folder-bridge.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        { selector: "ImportExpression[source.type!='Literal']", message: bundled },
        { selector: "CallExpression[callee.name='require']", message: bundled },
      ],
    },
  },
  {
    files: ["apps/engine/src/**", "packages/**"],
    ignores: ["**/*.test.ts"],
    rules: { "ownmcp/no-intl-at-load": "error" },
  },
  {
    files: ["apps/engine/**/*.test.ts"],
    ignores: ["apps/engine/src/endpoint.test.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        { selector: "Literal[value=/(^|\\/)main\\.ts$/]", message: ownEndpoint },
        { selector: "TemplateElement[value.raw=/(^|\\/)main\\.ts$/]", message: ownEndpoint },
      ],
    },
  },
  {
    files: ["scripts/bridge-conformance*.ts"],
    ignores: ["**/*.test.ts", "scripts/bridge-conformance-time.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        { selector: "MemberExpression[object.name='Effect'][property.name=/^timeout/]", message: inTurns },
        { selector: "CallExpression[callee.object.name='Effect'][callee.property.name='sleep'] Identifier[name='resendWatch']", message: inTurns },
      ],
    },
  },
  {
    files: ["packages/core/**", "packages/front/**", "packages/protocol/interface.ts"],
    ignores: ["**/*.test.ts"],
    rules: {
      "no-restricted-imports": ["error", portableImports],
      "no-restricted-globals": ["error", ...hostGlobals.map((name) => ({ name, message: portable }))],
      "no-restricted-syntax": [
        "error",
        { selector: "ImportExpression", message: portable },
        { selector: "MetaProperty", message: portable },
      ],
    },
  },
  {
    files: ["packages/core/kernel.ts", "packages/core/journal.ts", "packages/core/executor.ts"],
    rules: {
      "no-restricted-imports": ["error", { ...portableImports, patterns: [...portableImports.patterns, { regex: "(^|/)(dispatcher|recipe|recipe-provider)(\\.ts)?$|^@ownmcp\\.dev/format(/|$)", message: providerNeutral }] }],
    },
  },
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
        { selector: "CallExpression[arguments.0.value='img']", message: imageOnly },
      ],
    },
  },
);
