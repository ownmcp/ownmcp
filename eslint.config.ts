import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";
import { noComments } from "./scripts/no-comments.ts";

export default defineConfig({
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
});
