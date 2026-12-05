import type { Linter } from "eslint";

const script = /(<script\b[^>]*>)([\s\S]*?)<\/script>/g;

const blank = (text: string) => text.replace(/[^\n]/g, " ");

export const svelteScripts: Linter.Processor = {
  meta: { name: "svelte-scripts" },
  preprocess: (text) =>
    Array.from(text.matchAll(script), ({ index, 1: open = "", 2: body = "" }, number) => ({
      text: blank(text.slice(0, index + open.length)) + body,
      filename: `${number}.ts`,
    })),
  postprocess: (messages) => messages.flat(),
};
